import * as cdk from "aws-cdk-lib/core";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as sqs from "aws-cdk-lib/aws-sqs";
import { SqsEventSource } from "aws-cdk-lib/aws-lambda-event-sources";
import * as fs from "fs";
import * as path from "path";
import type { ChangeQueue } from "./automations-queue";
import type { StackContext } from "./context";
import { grantRepliesWriter } from "./replies-writer-rights";

/**
 * The WRITER of the mail replies an automation prepares: a Lambda of its own that asks the model, opens the mailbox and
 * leaves a DRAFT of its author. It sends nothing. Before it, the connector's five-minute tick did that work, among
 * twenty other sweeps and within one request's time.
 *
 * WHY NOT THE AUTOMATIONS' CONSUMER (./automations-consumer.ts, which calls this file last): that one calls the
 * customers' own functions, and must not hold a mailbox, a model or files as well. Two functions, two roles, two bundles.
 *
 * Created with the consumer (`automationsConsumer=true`), never without it, and only when it can work:
 *   - the connector's bundle has the entry (an older release has not);
 *   - the stack is in an EU region: the model is asked through its EU profile alone (./app-llm-bedrock.ts), so elsewhere
 *     every reply would be refused;
 *   - there is a file storage, where a reply's attachments are.
 * Otherwise nothing, and a synth warning. The connector then finds no queue and writes in its tick, as before.
 *
 * THE QUEUE carries « look at this organization », an id and nothing else: what there is to write is in the database,
 * and one row is held by one writer at a time. It is FIFO for two reasons. One group per organization: however many
 * replies one has, it takes one of the slots and the others get their turn. One message per organization and per tick
 * (deduplication id): the tick may ask again each time without piling anything up. A lost or expired message costs five
 * minutes: the next tick asks again, hence the short retention.
 *
 * Its name is DERIVED by the connector (stack name, region, account): the connector's environment is at its 4 KB budget.
 */
export const REPLIES_ENTRY_FILE = "replies-handler.js";
export const REPLIES_HANDLER = "replies-handler.handler";
/** Under the 5 minutes for which a writer holds a row (connector src/mail/replies/model.ts WRITING_MS). */
export const REPLIES_TIMEOUT = cdk.Duration.minutes(4);
export const REPLIES_VISIBILITY = cdk.Duration.minutes(6);
export const REPLIES_MAX_RECEIVES = 2;
/** Over REPLIES_MAX_RECEIVES x REPLIES_VISIBILITY, so that what keeps failing is set aside rather than forgotten. */
export const REPLIES_RETENTION = cdk.Duration.minutes(20);
export const REPLIES_MEMORY_MB = 512;
/** The least SQS accepts. */
export const REPLIES_CONCURRENCY = 2;
export const REPLIES_AGE_ALARM = cdk.Duration.minutes(10);
const SLOW_FRACTION = 0.8;

/** Always within SQS's 80 characters: the mail Lambda's name (./mail-lambda.ts) already refuses a stack name over 56. */
export const repliesQueueName = (stackName: string): string => `${stackName}-mail-replies.fifo`;
export const repliesDlqName = (stackName: string): string => `${stackName}-mail-replies-dlq.fifo`;

/** Why there is nothing to create, or null. */
function missing(stack: cdk.Stack, ctx: StackContext): string | null {
  if (!fs.existsSync(path.join(ctx.hereyaProjectRootDir, "dist", REPLIES_ENTRY_FILE))) return `the connector's bundle has no ${REPLIES_ENTRY_FILE}`;
  if (cdk.Token.isUnresolved(stack.region) || !/^eu-/.test(stack.region)) return "the model is asked in an EU region only";
  if (!ctx.plainEnv["bucketName"] || !ctx.plainEnv["s3Prefix"]) return "no file storage";
  return null;
}

/** `changes` = the change queue: the rule of a reply is woken there once it is written. */
export function createRepliesWriter(stack: cdk.Stack, ctx: StackContext, changes: ChangeQueue): void {
  const why = missing(stack, ctx);
  if (why) {
    cdk.Annotations.of(stack).addWarningV2("dilaya:repliesWriter", `The mail replies stay with the connector's tick: ${why}.`);
    return;
  }
  const common: sqs.QueueProps = { fifo: true, contentBasedDeduplication: false, encryption: sqs.QueueEncryption.SQS_MANAGED, enforceSSL: true };
  const dlq = new sqs.Queue(stack, "RepliesDlq", { ...common, queueName: repliesDlqName(stack.stackName), retentionPeriod: cdk.Duration.days(14) });
  const queue = new sqs.Queue(stack, "RepliesQueue", {
    ...common,
    queueName: repliesQueueName(stack.stackName), // fixed: the connector derives it
    visibilityTimeout: REPLIES_VISIBILITY,
    retentionPeriod: REPLIES_RETENTION,
    deadLetterQueue: { queue: dlq, maxReceiveCount: REPLIES_MAX_RECEIVES },
  });

  const logGroup = new logs.LogGroup(stack, "RepliesWriterLogs", {
    retention: logs.RetentionDays.TWO_YEARS, // like every group this stack declares
  });
  const writer = new lambda.Function(stack, "RepliesWriter", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: REPLIES_HANDLER,
    code: lambda.Code.fromAsset(path.join(ctx.hereyaProjectRootDir, "dist")), // the connector's asset
    memorySize: REPLIES_MEMORY_MB,
    timeout: REPLIES_TIMEOUT,
    logGroup,
    description: "Dilaya mails: writes the replies automations prepare, as drafts (one organization per message)",
    environment: { awsRegion: stack.region, AWS_ACCOUNT_ID: stack.account }, // its OWN environment, never the connector's
  });
  writer.addEventSource(new SqsEventSource(queue, { batchSize: 1, maxConcurrency: REPLIES_CONCURRENCY, reportBatchItemFailures: true }));
  ctx.fn.addToRolePolicy(new iam.PolicyStatement({ actions: ["sqs:SendMessage"], resources: [queue.queueArn] }));
  grantRepliesWriter(stack, ctx, writer, changes);
  createAlarms(stack, ctx, writer, queue, dlq);
  new cdk.CfnOutput(stack, "RepliesWriterName", { value: writer.functionName });
}

function createAlarms(stack: cdk.Stack, ctx: StackContext, writer: lambda.Function, queue: sqs.Queue, dlq: sqs.Queue): void {
  const period = cdk.Duration.minutes(5);
  const alarm = (id: string, metric: cloudwatch.Metric, threshold: number, alarmDescription: string) =>
    ctx.alertOn(
      new cloudwatch.Alarm(stack, id, {
        metric,
        threshold,
        alarmDescription,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      })
    );
  const slowMs = REPLIES_TIMEOUT.toMilliseconds() * SLOW_FRACTION;
  alarm("RepliesDlqAlarm", dlq.metricApproximateNumberOfMessagesVisible({ period, statistic: "Maximum" }), 1,
    `Dilaya mail replies: an organization's turn failed ${REPLIES_MAX_RECEIVES} times and was set aside. The tick asks again every 5 min, so its replies wait, they are not lost.`);
  alarm("RepliesWriterErrorsAlarm", writer.metricErrors({ period, statistic: "Sum" }), 1,
    "Dilaya mail replies: the writer crashed or timed out in the last 5 min (a turn it reports as failed is not an error: the set-aside alarm says that one).");
  alarm("RepliesWriterSlowAlarm", writer.metricDuration({ period, statistic: "Maximum" }), slowMs,
    `Dilaya mail replies: one turn took >= ${slowMs / 1000} s, close to the ${REPLIES_TIMEOUT.toSeconds()} s timeout.`);
  alarm("RepliesQueueAgeAlarm", queue.metricApproximateAgeOfOldestMessage({ period, statistic: "Maximum" }), REPLIES_AGE_ALARM.toSeconds(),
    `Dilaya mail replies: an organization has waited ${REPLIES_AGE_ALARM.toMinutes()} min for its turn: nobody reads the queue, or there is more to write than the writer can.`);
}
