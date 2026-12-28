import * as cdk from "aws-cdk-lib/core";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import type * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import type * as sqs from "aws-cdk-lib/aws-sqs";
import type { StackContext } from "./context";

/**
 * The alarms of the writer of the mail replies (./replies-writer.ts).
 *
 * THE ONE ON THE LOG LINES is there because a turn catches the failure of each reply and ends well: neither an error of the
 * function, nor a turn set aside. A right missing from its role would otherwise ring nowhere, while the replies wait.
 * The connector writes `outcome: "error_<name>"` for a failure on OUR side only; a mailbox that does not answer, a file that is
 * gone or a reply refused have other words, and do not ring. The other lines are a model's answer paid but not counted, and
 * credits that could not be read (the reply is then written all the same).
 */
export const REPLIES_FAILED_PATTERN =
  '{ ($.type = "automation_reply" && $.outcome = "error*") || ' +
  ["automation_reply_charge_failed", "ai_spend_failed", "ai_dayspend_failed", "mail_ai_spend_failed", "credits_gate_unreadable"].map((t) => `$.type = "${t}"`).join(" || ") +
  " }";
export const REPLIES_AGE_ALARM = cdk.Duration.minutes(10);
/**
 * A turn starts replies as long as a minute is left, so one with much to write ends normally past three quarters of its time:
 * what tells something is coming so close to the timeout, several times in a row. A single timeout is an error, which rings by itself.
 */
export const REPLIES_SLOW_FRACTION = 0.9;
export const REPLIES_SLOW_PERIODS = 3;

export interface RepliesAlarmsOf {
  writer: lambda.Function;
  queue: sqs.Queue;
  dlq: sqs.Queue;
  logGroup: logs.ILogGroup;
  timeout: cdk.Duration;
  maxReceives: number;
}

export function createRepliesAlarms(stack: cdk.Stack, ctx: StackContext, of: RepliesAlarmsOf): void {
  const { writer, queue, dlq, logGroup, timeout } = of;
  const period = cdk.Duration.minutes(5);
  const alarm = (id: string, metric: cloudwatch.Metric, threshold: number, alarmDescription: string, evaluationPeriods = 1) =>
    ctx.alertOn(
      new cloudwatch.Alarm(stack, id, {
        metric,
        threshold,
        alarmDescription,
        evaluationPeriods,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      })
    );
  const failed = new logs.MetricFilter(stack, "RepliesFailedFilter", {
    logGroup,
    metricNamespace: "Dilaya/Mail",
    metricName: "RepliesFailed",
    filterPattern: logs.FilterPattern.literal(REPLIES_FAILED_PATTERN),
    metricValue: "1",
    defaultValue: 0,
  });
  const slowMs = timeout.toMilliseconds() * REPLIES_SLOW_FRACTION;

  alarm("RepliesFailedAlarm", failed.metric({ period, statistic: "Sum" }), 1,
    "Dilaya mail replies: a failure on our side while writing a reply (a right missing, a service refusing, a cost not counted). Which one: the RepliesWriter log group, lines automation_reply with outcome error_*, *spend_failed, *charge_failed, credits_gate_unreadable.");
  alarm("RepliesDlqAlarm", dlq.metricApproximateNumberOfMessagesVisible({ period, statistic: "Maximum" }), 1,
    `Dilaya mail replies: an organization's turn failed ${of.maxReceives} times and was set aside. The tick asks again every 5 min, so its replies wait, they are not lost. This alarm stays lit until that queue is purged (nothing in it is needed), one day at most.`);
  alarm("RepliesWriterErrorsAlarm", writer.metricErrors({ period, statistic: "Sum" }), 1,
    "Dilaya mail replies: the writer crashed or timed out in the last 5 min (a turn it reports as failed is not an error: the set-aside alarm says that one).");
  alarm("RepliesWriterSlowAlarm", writer.metricDuration({ period, statistic: "Maximum" }), slowMs,
    `Dilaya mail replies: turns of >= ${slowMs / 1000} s, close to the ${timeout.toSeconds()} s timeout, ${REPLIES_SLOW_PERIODS} times 5 min in a row.`, REPLIES_SLOW_PERIODS);
  alarm("RepliesQueueAgeAlarm", queue.metricApproximateAgeOfOldestMessage({ period, statistic: "Maximum" }), REPLIES_AGE_ALARM.toSeconds(),
    `Dilaya mail replies: an organization has waited ${REPLIES_AGE_ALARM.toMinutes()} min for its turn: nobody reads the queue, or there is more to write than the writer can.`);
}
