import * as cdk from "aws-cdk-lib/core";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as scheduler from "aws-cdk-lib/aws-scheduler";
import * as sqs from "aws-cdk-lib/aws-sqs";
import { SqsEventSource } from "aws-cdk-lib/aws-lambda-event-sources";
import * as path from "path";
import { findChangeQueue, type ChangeQueue } from "./automations-queue";
import { grantAutomationsData } from "./automations-rights";
import type { StackContext } from "./context";
import { createRepliesWriter } from "./replies-writer";

/**
 * The automations' CONSUMER: a Lambda of its own that reads the database package's change queue (« in this app, these
 * tables changed », ./automations-queue.ts) and one-shot dated wake-ups, which arrive in the same queue.
 *
 *   automationsConsumer absent, "" or "false" → nothing: the template is byte-identical.
 *   "true" → the consumer, IF the connector's bundle has the entry AND the queue exists; otherwise nothing either,
 *            and the synth says why (a warning, no failed deploy).
 *   anything else → the synth fails.
 *
 * WHY ITS OWN LAMBDA: a flood of notices takes at most CONSUMER_CONCURRENCY slots and never a slot of the Handler's
 * reservation, the one customers' requests run on. No reserved concurrency: the event source's cap is enough, and it
 * holds messages in the queue where a reservation would throttle (each throttle uses up one of the 5 receives).
 *
 * WHO MAY DO WHAT with the queue, all of it written here:
 *   - this Lambda: receive and delete; no send. It also manages its one-shot schedules (one group, one passed role);
 *   - the main Lambda: sqs:SendMessage, nothing else (a person's answer asks for a new pass). It derives the URL;
 *   - the Scheduler role: sqs:SendMessage, nothing else;
 *   - the auth Lambda, the site authorizer: nothing.
 * What it may read and call to do its work: ./automations-rights.ts, on this role only.
 */
export const PARAM = "automationsConsumer";
export const CONSUMER_HANDLER = "automations-handler.handler";
/** Under the queue's 6 minutes: a pass that runs to the end is over a minute before its notice is given again. */
export const CONSUMER_TIMEOUT = cdk.Duration.minutes(5);
export const CONSUMER_MEMORY_MB = 512;
export const CONSUMER_CONCURRENCY = 5;
/** One notice = one app. Alone in its invocation, an app that hangs cannot take others' notices down with it. */
export const CONSUMER_BATCH = 1;
export const SLOW_FRACTION = 0.8;
/** The hourly tick that puts missing dated wake-ups back (connector src/automations/notice.ts REBUILD_BODY, byte for byte). */
export const REBUILD_RATE = "rate(1 hour)";
export const REBUILD_BODY = '{"v":1,"type":"automation-rebuild"}';

export function automationsConsumerEnabled(): boolean {
  const value = process.env[PARAM];
  if (value === undefined || value === "" || value === "false") return false;
  if (value !== "true") throw new Error(`${PARAM}: "${value.slice(0, 40)}" — expected "true" or "false" (absent = false)`);
  return true;
}

export function createAutomationsConsumer(stack: cdk.Stack, ctx: StackContext): void {
  if (!automationsConsumerEnabled()) return;
  const queue = ctx.plainEnv["dataApiUrl"] ? findChangeQueue(stack, ctx, CONSUMER_TIMEOUT) : "no dataApiUrl, so no data to read";
  if (typeof queue === "string") {
    cdk.Annotations.of(stack).addWarningV2("dilaya:automationsConsumer", `${PARAM}=true, but nothing is created: ${queue}.`);
    return;
  }

  const logGroup = new logs.LogGroup(stack, "AutomationsConsumerLogs", {
    retention: logs.RetentionDays.TWO_YEARS, // like every group this stack declares
  });
  const consumer = new lambda.Function(stack, "AutomationsConsumer", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: CONSUMER_HANDLER,
    code: lambda.Code.fromAsset(path.join(ctx.hereyaProjectRootDir, "dist")), // the connector's asset
    memorySize: CONSUMER_MEMORY_MB,
    timeout: CONSUMER_TIMEOUT,
    logGroup,
    description: "Dilaya automations: reads the change queue (one app per notice)",
    environment: { awsRegion: stack.region }, // its OWN environment, never the connector's
  });
  consumer.addEventSource(
    new SqsEventSource(sqs.Queue.fromQueueArn(stack, "AutomationsChangeQueue", queue.arn), {
      batchSize: CONSUMER_BATCH,
      maxConcurrency: CONSUMER_CONCURRENCY,
      reportBatchItemFailures: true,
    })
  );
  ctx.fn.addToRolePolicy(new iam.PolicyStatement({ actions: ["sqs:SendMessage"], resources: [queue.arn] }));
  grantAutomationsData(stack, ctx, consumer);

  const group = createWakeUps(stack, consumer, queue);
  createConsumerAlarms(stack, ctx, consumer, group);
  new cdk.CfnOutput(stack, "AutomationsConsumerName", { value: consumer.functionName });
  createRepliesWriter(stack, ctx, queue); // last: the mail replies' own Lambda, inert when the bundle has no such entry
}

/**
 * Dated wake-ups (« send this mail on the 12th at 10:00 »): one one-shot EventBridge schedule each, whose target is
 * the change queue. Same shape as ./notify-scheduler.ts, but the names travel in the consumer's own environment.
 * ⚠️ Removing the consumer removes the group, and the pending schedules with it. Created again, it comes back with the
 * hourly tick below, which has the connector put them back from its register.
 */
function createWakeUps(stack: cdk.Stack, consumer: lambda.Function, queue: ChangeQueue): string {
  const name = `${stack.stackName}-automations`;
  const group = new scheduler.CfnScheduleGroup(stack, "AutomationsScheduleGroup", { name });
  const role = new iam.Role(stack, "AutomationsWakeRole", {
    assumedBy: new iam.ServicePrincipal("scheduler.amazonaws.com", {
      conditions: { StringEquals: { "aws:SourceAccount": stack.account } },
    }),
    description: "Assumed by EventBridge Scheduler to put a dated automation wake-up in the change queue.",
  });
  role.addToPolicy(new iam.PolicyStatement({ actions: ["sqs:SendMessage"], resources: [queue.arn] }));
  consumer.addToRolePolicy(
    new iam.PolicyStatement({
      actions: ["scheduler:CreateSchedule", "scheduler:UpdateSchedule", "scheduler:DeleteSchedule"],
      resources: [`arn:aws:scheduler:${stack.region}:${stack.account}:schedule/${name}/*`],
    })
  );
  consumer.addToRolePolicy(
    new iam.PolicyStatement({
      actions: ["iam:PassRole"],
      resources: [role.roleArn],
      conditions: { StringEquals: { "iam:PassedToService": "scheduler.amazonaws.com" } },
    })
  );
  consumer.addEnvironment("AUTOMATIONS_QUEUE_ARN", queue.arn); // a schedule's target
  consumer.addEnvironment("AUTOMATIONS_SCHEDULE_GROUP", group.ref);
  consumer.addEnvironment("AUTOMATIONS_SCHEDULE_ROLE_ARN", role.roleArn);
  new scheduler.CfnSchedule(stack, "AutomationsRebuildTick", {
    name: "rebuild", // a rule's own schedule is named auto_…: never the same
    groupName: group.ref,
    scheduleExpression: REBUILD_RATE,
    flexibleTimeWindow: { mode: "OFF" },
    target: { arn: queue.arn, roleArn: role.roleArn, input: REBUILD_BODY },
  });
  return name;
}

/**
 * Only what nobody else says. The database package already alarms on a notice a machine cannot queue, on a queue
 * nobody empties (15 min) and on a notice set aside after 5 failures: no alarm on the queues here.
 */
function createConsumerAlarms(stack: cdk.Stack, ctx: StackContext, consumer: lambda.Function, group: string): void {
  const period = cdk.Duration.minutes(5);
  const common = {
    evaluationPeriods: 1,
    comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
  };
  const slowMs = CONSUMER_TIMEOUT.toMilliseconds() * SLOW_FRACTION;
  ctx.alertOn(
    new cloudwatch.Alarm(stack, "AutomationsConsumerErrorsAlarm", {
      ...common,
      threshold: 1,
      metric: consumer.metricErrors({ period, statistic: "Sum" }),
      alarmDescription: "Dilaya automations: the consumer crashed or timed out in the last 5 min (a notice it reports as failed is not an error: the database package's set-aside alarm says that one).",
    })
  );
  ctx.alertOn(
    new cloudwatch.Alarm(stack, "AutomationsConsumerSlowAlarm", {
      ...common,
      threshold: slowMs,
      metric: consumer.metricDuration({ period, statistic: "Maximum" }),
      alarmDescription: `Dilaya automations: one pass took >= ${slowMs / 1000} s, close to the ${CONSUMER_TIMEOUT.toSeconds()} s timeout.`,
    })
  );
  ctx.alertOn(
    new cloudwatch.Alarm(stack, "AutomationsWakeDroppedAlarm", {
      ...common,
      threshold: 1,
      metric: new cloudwatch.Metric({
        namespace: "AWS/Scheduler",
        metricName: "InvocationDroppedCount",
        dimensionsMap: { ScheduleGroup: group },
        period,
        statistic: "Sum",
      }),
      alarmDescription: "Dilaya automations: EventBridge Scheduler gave up on a dated wake-up; it never reached the change queue, so no other alarm sees it.",
    })
  );
}
