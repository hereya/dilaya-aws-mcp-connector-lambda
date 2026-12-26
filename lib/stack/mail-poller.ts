import * as cdk from "aws-cdk-lib/core";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as sqs from "aws-cdk-lib/aws-sqs";
import { SqsEventSource } from "aws-cdk-lib/aws-lambda-event-sources";
import type { StackContext } from "./context";

/**
 * Personal mailboxes — the POLLER (mail PR 3), in the mail Lambda itself (./mail-lambda.ts calls this last).
 *
 *   EventBridge rule, every MAIL_POLL_RATE ──{ __dilaya: "mail-poll" }──▶ mail Lambda (dispatch)
 *        reads the org list (ONE app-state row), each org's flag + `_mail` app (registry) and its due mailboxes
 *        (Data API), then SendMessageBatch { org, mailbox_id } per mailbox ──▶ MailPollQueue
 *   MailPollQueue ──(event source, batch 1, maxConcurrency MAIL_POLL_MAX_CONCURRENCY)──▶ mail Lambda (one poll)
 *
 * WHY A QUEUE, not one async Invoke per mailbox: the event source's maxConcurrency caps the POLL path alone, so a big
 * tick can neither flood the data VM / the mail servers nor starve the console's synchronous probes, which run on
 * the same function (a reserved concurrency would cap both). A crashed poll is redelivered; the connector's per-
 * mailbox lease keeps two runs apart, and a message older than the retention is dropped (the next tick re-sends).
 * The worker never reports a record failed (a missed poll is the next tick's), so there is no DLQ; the alarm below
 * watches the queue falling behind instead.
 *
 * WHAT THE MAIL LAMBDA GAINS (nothing else; the connector role is untouched — no statement, no env var):
 *   - the Data API's data routes POST /query and POST /batch-execute (never /admin/*), and the capability secret,
 *     to read and write `_mail` (the store of personal mailboxes);
 *   - registry GetItem (the org row's flag, the `_mail` app row) — read-only, no Query / Scan;
 *   - app-state GetItem on ONE row, `mailpoll#orgs` (dynamodb:LeadingKeys);
 *   - sqs:SendMessage on its own queue (the dispatcher); the event source adds receive / delete on it.
 * Its own environment carries the names (the connector's is at its 4 KB budget, untouched).
 *
 * The tick's envelope carries nothing a caller could steer: no org, no mailbox. The rule's grant is a resource
 * policy for events.amazonaws.com restricted to this rule.
 */
export const MAIL_POLL_RATE = cdk.Duration.minutes(5);
/** The marker the connector branches on (src/mail/poll/events.ts MAIL_POLL_ENVELOPE). */
export const MAIL_POLL_ENVELOPE = { __dilaya: "mail-poll" } as const;
export const MAIL_POLL_MAX_CONCURRENCY = 5;
/** A poll nobody ran within this is stale: the next tick sends a fresh one. */
export const MAIL_POLL_RETENTION = cdk.Duration.minutes(15);
/** The one app-state row the mail Lambda may read (the connector's src/mail/poll/orgs.ts POLL_ORGS_PK). */
export const MAIL_POLL_ORGS_PK = "mailpoll#orgs";
/** The Data API routes the poller uses — data routes only. */
export const MAIL_DATA_ROUTES = ["POST/query", "POST/batch-execute"] as const;

/**
 * A mailbox whose mail server does not answer once is that server's hiccup (5 polls in ten days of December): the connector answers the person 424,
 * which rings nothing. The same thing again and again is told: a mailbox is polled every 5 minutes, so one that stays silent for 20 minutes, or
 * several at once (then it may well be our own way out), reaches the threshold.
 */
export const MAIL_SERVER_SILENT_THRESHOLD = 4;
export const MAIL_SERVER_SILENT_WINDOW_MINUTES = 30;
/** The connector's `mail_poll` line (src/mail/poll/run.ts): a poll that failed because the mail server did. */
export const MAIL_SERVER_SILENT_PATTERN =
  '{ $.type = "mail_poll" && ($.code = "MAIL_TIMEOUT" || $.code = "MAIL_HOST_UNREACHABLE" || $.code = "MAIL_TLS") }';

function alarmOnSilentServers(stack: cdk.Stack, ctx: StackContext, logGroup: logs.ILogGroup): void {
  const silent = new logs.MetricFilter(stack, "MailServerSilentFilter", {
    logGroup,
    metricNamespace: "Dilaya/Mail",
    metricName: "MailServerSilent",
    filterPattern: logs.FilterPattern.literal(MAIL_SERVER_SILENT_PATTERN),
    metricValue: "1",
    defaultValue: 0,
  });
  ctx.alertOn(
    new cloudwatch.Alarm(stack, "MailServerSilentAlarm", {
      metric: silent.metric({ period: cdk.Duration.minutes(MAIL_SERVER_SILENT_WINDOW_MINUTES), statistic: "Sum" }),
      threshold: MAIL_SERVER_SILENT_THRESHOLD,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      alarmDescription:
        `Dilaya mails: >= ${MAIL_SERVER_SILENT_THRESHOLD} polls in ${MAIL_SERVER_SILENT_WINDOW_MINUTES} min got no answer from a mail server. ` +
        "One mailbox_id in the mail_poll lines = its provider (Gmail, iCloud, OVH...) is down, nothing to repair here; several providers at once = our own way out.",
    })
  );
}

export function createMailPoller(stack: cdk.Stack, ctx: StackContext, mailFn: lambda.Function, timeout: cdk.Duration, logGroup: logs.ILogGroup): void {
  const queue = new sqs.Queue(stack, "MailPollQueue", {
    encryption: sqs.QueueEncryption.SQS_MANAGED,
    enforceSSL: true,
    // AWS guidance for a Lambda event source: at least 6× the function timeout.
    visibilityTimeout: cdk.Duration.seconds(timeout.toSeconds() * 6),
    retentionPeriod: MAIL_POLL_RETENTION,
  });
  mailFn.addEventSource(new SqsEventSource(queue, { batchSize: 1, maxConcurrency: MAIL_POLL_MAX_CONCURRENCY }));
  mailFn.addToRolePolicy(new iam.PolicyStatement({ actions: ["sqs:SendMessage"], resources: [queue.queueArn] }));

  const dataApiUrl = ctx.plainEnv["dataApiUrl"] ?? "";
  const registryTableName = ctx.plainEnv["registryTableName"] ?? "";
  mailFn.addEnvironment("awsRegion", stack.region);
  mailFn.addEnvironment("dataApiUrl", dataApiUrl);
  mailFn.addEnvironment("registryTableName", registryTableName);
  mailFn.addEnvironment("capabilitySecretArn", ctx.capSecretName); // a secret NAME: the connector fetches it
  mailFn.addEnvironment("APP_STATE_TABLE", ctx.appStateTable.tableName);
  mailFn.addEnvironment("MAIL_POLL_QUEUE_URL", queue.queueUrl);

  if (dataApiUrl) {
    const apiId = new URL(dataApiUrl).host.split(".")[0];
    mailFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["execute-api:Invoke"],
        resources: MAIL_DATA_ROUTES.map((r) => `arn:aws:execute-api:${stack.region}:${stack.account}:${apiId}/*/${r}`),
      })
    );
  }
  if (ctx.capSecretEntry) ctx.capSecretEntry.secret.grantRead(mailFn);
  if (registryTableName) {
    mailFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["dynamodb:GetItem"],
        resources: [`arn:aws:dynamodb:${stack.region}:${stack.account}:table/${registryTableName}`],
      })
    );
  }
  mailFn.addToRolePolicy(
    new iam.PolicyStatement({
      actions: ["dynamodb:GetItem"],
      resources: [ctx.appStateTable.tableArn],
      conditions: { "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": [MAIL_POLL_ORGS_PK] } },
    })
  );

  new events.Rule(stack, "MailPollTick", {
    description: "Dilaya personal mailboxes: poll tick (fan-out to the poll queue), every 5 minutes",
    schedule: events.Schedule.rate(MAIL_POLL_RATE),
    targets: [
      new targets.LambdaFunction(mailFn, {
        event: events.RuleTargetInput.fromObject(MAIL_POLL_ENVELOPE),
        maxEventAge: cdk.Duration.minutes(4), // a stale tick is worthless once the next one is due
        retryAttempts: 1,
      }),
    ],
  });

  ctx.alertOn(
    new cloudwatch.Alarm(stack, "MailPollQueueAgeAlarm", {
      metric: queue.metricApproximateAgeOfOldestMessage({ period: cdk.Duration.minutes(5), statistic: "Maximum" }),
      threshold: 600,
      evaluationPeriods: 2,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      alarmDescription: "Dilaya mails: the poll queue's oldest message is >= 10 min old twice in a row (the pollers fall behind).",
    })
  );

  alarmOnSilentServers(stack, ctx, logGroup);
}
