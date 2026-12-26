import * as cdk from "aws-cdk-lib/core";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as logs from "aws-cdk-lib/aws-logs";
import type { StackContext } from "./context";
import { parseOrgList } from "./org-list";

/** Failed integrated-agent tool calls, summed over all tools and codes, that ring the alarm in one hour. */
export const TOOL_FAILURES_THRESHOLD = 20;
export const TOOL_FAILURES_WINDOW_MINUTES = 60;
export const TOOL_FAILURES_NAMESPACE = "Dilaya/DevAgent";
/** Organizations whose failures do not ring (the platform's own test ones). Empty = everyone counts. */
export const QUIET_ORGS_PARAM = "devAgentAlarmQuietOrgs";
/** A filter pattern holds 1024 characters; each organization takes about sixty. */
export const MAX_QUIET_ORGS = 10;

/** What the ALARM counts: every failed call, but for the quiet organizations. "*" is refused: it would silence everyone. */
export function countedPattern(): string {
  const orgs = parseOrgList(QUIET_ORGS_PARAM);
  if (orgs.includes("*")) throw new Error(`${QUIET_ORGS_PARAM} does not take "*": the alarm would never ring`);
  if (orgs.length > MAX_QUIET_ORGS) throw new Error(`${QUIET_ORGS_PARAM} takes at most ${MAX_QUIET_ORGS} organizations`);
  if (orgs.length === 0) return '{ $.type = "devagent_tool" }';
  return `{ ($.type = "devagent_tool") ${orgs.map((o) => `&& ($.org != "${o}")`).join(" ")} }`;
}

/**
 * Platform problems seen through the integrated agent's failed tool calls.
 *
 * The worker writes ONE `devagent_tool` line per failed sandbox call — `{ type, tool, code, reason, org }`
 * (never a path, a content or a message) — and ONE `devagent_repeat_failure` line when a run hits the SAME
 * (tool, code) again (`n` ≥ 2; at 4 the run stops itself). A burst of either across organizations is
 * rarely the model's fault: a broken sandbox image, a permission regression, a size limit too tight.
 *
 *   DevAgentToolFailures{Tool, Code}  — per tool and code, to read WHICH one (no alarm: an alarm needs
 *                                        a fixed dimension set);
 *   DevAgentToolFailuresTotal         — the same lines, no dimension, without the organizations of
 *                                        devAgentAlarmQuietOrgs: the alarm, ≥ 20 in 1 h;
 *   DevAgentRepeatFailures{Tool, Code} — repeated identical failures inside one run (no alarm).
 *
 * The alarm reaches the alert topic the worker's other alarms use (`ctx.alertOn`).
 */
export function createDevAgentToolAlarms(stack: cdk.Stack, ctx: StackContext, logGroup: logs.ILogGroup): void {
  const pattern = logs.FilterPattern.literal('{ $.type = "devagent_tool" }');
  new logs.MetricFilter(stack, "DevAgentToolFailuresFilter", {
    logGroup,
    metricNamespace: TOOL_FAILURES_NAMESPACE,
    metricName: "DevAgentToolFailures",
    filterPattern: pattern,
    metricValue: "1",
    dimensions: { Tool: "$.tool", Code: "$.code" }, // no defaultValue: CloudWatch refuses it with dimensions
  });
  const total = new logs.MetricFilter(stack, "DevAgentToolFailuresTotalFilter", {
    logGroup,
    metricNamespace: TOOL_FAILURES_NAMESPACE,
    metricName: "DevAgentToolFailuresTotal",
    filterPattern: logs.FilterPattern.literal(countedPattern()),
    metricValue: "1",
    defaultValue: 0,
  });
  new logs.MetricFilter(stack, "DevAgentRepeatFailuresFilter", {
    logGroup,
    metricNamespace: TOOL_FAILURES_NAMESPACE,
    metricName: "DevAgentRepeatFailures",
    filterPattern: logs.FilterPattern.literal('{ $.type = "devagent_repeat_failure" }'),
    metricValue: "1",
    dimensions: { Tool: "$.tool", Code: "$.code" },
  });

  ctx.alertOn(
    new cloudwatch.Alarm(stack, "DevAgentToolFailuresAlarm", {
      metric: total.metric({ period: cdk.Duration.minutes(TOOL_FAILURES_WINDOW_MINUTES), statistic: "Sum" }),
      threshold: TOOL_FAILURES_THRESHOLD,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      alarmDescription:
        `Dilaya dev agent: ${TOOL_FAILURES_THRESHOLD}+ failed tool calls in ${TOOL_FAILURES_WINDOW_MINUTES} min ` +
        "across the organizations counted (all but devAgentAlarmQuietOrgs) — suspect the platform (sandbox image, permissions, a size limit) before the " +
        "model. WHICH tool and code: metric DevAgentToolFailures (dimensions Tool, Code), or the DevAgentWorker " +
        "log group, lines `devagent_tool` (`reason` = allow-listed phrases). Runs stuck on one error: " +
        "`devagent_repeat_failure` lines / metric DevAgentRepeatFailures.",
    })
  );
}
