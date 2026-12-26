import * as cdk from "aws-cdk-lib/core";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as iam from "aws-cdk-lib/aws-iam";
import * as kms from "aws-cdk-lib/aws-kms";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as path from "path";
import type { StackContext } from "./context";
import { createMailPoller } from "./mail-poller";

/**
 * Personal mailboxes ("Mails"): the MAIL Lambda and the KMS key that protects the mailbox secrets (app passwords).
 *
 * The connector runs every IMAP call in a SEPARATE function — `mailbox-handler.handler`, from the SAME `dist` asset
 * as the connector (its own esbuild entry, so the IMAP client stays out of the main handler's bundle). The main
 * Lambda invokes it synchronously (RequestResponse) for « test », « connect » and the folder refresh.
 *
 * WHO CAN DO WHAT with the key (envelope encryption: a KMS data key per secret, AES-256-GCM locally):
 *   - main Lambda: kms:GenerateDataKey ONLY — it encrypts at connect time (where it holds the typed password anyway)
 *     and can NEVER decrypt a stored secret;
 *   - mail Lambda: kms:Decrypt — the one place a stored password is in clear, for the duration of one login — and
 *     kms:GenerateDataKey for ONE case: re-sealing a Microsoft mailbox's ROTATED refresh token (it holds it in clear
 *     right after the refresh anyway; it could already decrypt, so nothing new becomes readable).
 * Both conditioned on the encryption context being exactly { org, owner_sub, mailbox_id } (all three present, no
 * other key). Only the main Lambda may invoke the mail Lambda.
 *
 * The key: symmetric, yearly rotation ON, RETAINED on stack deletion / replacement (losing it = every stored
 * mailbox must be reconnected). One per pod (each pod's `_mail` data is in its own region).
 *
 * NO connector env var (its environment is at its 4 KB budget, test/connector-env-size.test.ts — two vars here would
 * have cost ~135 bytes and broken it): the names are DERIVED, as for the notification scheduler (./notify-scheduler.ts).
 * The connector takes the stack name from APP_CRON_GROUP_NAME minus "-app-crons", then
 *   function = "<stack>-mailbox"            (mailFunctionName below)
 *   key      = "alias/<stack>-mail-secrets" (mailKeyAlias below; KMS authorizes an alias call against the key's ARN)
 * MAIL_FUNCTION_NAME / MAIL_KMS_KEY_ID still override both when set. The mail Lambda gets its OWN environment:
 * MAIL_KMS_KEY_ID (the key id) only.
 *
 * ⚠️ The function exists before the connector bundle ships `mailbox-handler.handler`? It deploys fine and stays idle
 * (nothing invokes it until a connector with the mail module calls it). Both arrive in the same release when the
 * connector pins this package version; a connector on an older package finds no function (→ 503 MAIL_NOT_CONFIGURED).
 *
 * The POLLER (mail PR 3) runs in this same function: ./mail-poller.ts adds its schedule, its queue and the read /
 * write grants on `_mail` it needs (to this function only — the connector role gains nothing there).
 */
export const MAIL_HANDLER = "mailbox-handler.handler";
/** 60 s: a poll run spends at most ~45 s on IMAP (connector src/mail/poll/live.ts); a probe still answers within 20 s. */
export const MAIL_TIMEOUT = cdk.Duration.seconds(60);
export const MAIL_MEMORY_MB = 512;
export const MAIL_CONTEXT_KEYS = ["org", "owner_sub", "mailbox_id"] as const;

/** The mail Lambda's name — the connector derives the same (src/mail/names.ts). Lambda caps names at 64. */
export function mailFunctionName(stackName: string): string {
  const name = `${stackName}-mailbox`;
  if (!cdk.Token.isUnresolved(name) && name.length > 64) throw new Error(`mail function name too long: ${name}`);
  return name;
}
export const mailKeyAlias = (stackName: string): string => `alias/${stackName}-mail-secrets`;

/** ForAllValues on an EMPTY key set is TRUE: the Null checks make every key required (and so the set non-empty). */
export function mailContextConditions(): Record<string, Record<string, unknown>> {
  return {
    "ForAllValues:StringEquals": { "kms:EncryptionContextKeys": [...MAIL_CONTEXT_KEYS] },
    Null: Object.fromEntries(MAIL_CONTEXT_KEYS.map((k) => [`kms:EncryptionContext:${k}`, "false"])),
  };
}

/** The Microsoft sign-in app's SecureString (client id + secret), read by the connector and the mail Lambda; absent =
 *  Microsoft mailboxes stay off (connector src/mail/oauth/ms-config.ts — same default name). */
export const MAIL_MS_OAUTH_PARAM = "/dilaya/mail/microsoft-oauth";

export function createMailLambda(stack: cdk.Stack, ctx: StackContext): void {
  const key = new kms.Key(stack, "MailSecretsKey", {
    description: "Dilaya personal mailboxes: envelope key of the stored mailbox secrets",
    enableKeyRotation: true,
    removalPolicy: cdk.RemovalPolicy.RETAIN,
    // The account root administers; IAM policies grant the rest (as the WIF key, ./wif-signing.ts).
    policy: new iam.PolicyDocument({
      statements: [new iam.PolicyStatement({ actions: ["kms:*"], resources: ["*"], principals: [new iam.AccountRootPrincipal()] })],
    }),
  });
  key.addAlias(mailKeyAlias(stack.stackName));

  const logGroup = new logs.LogGroup(stack, "MailFunctionLogs", {
    retention: logs.RetentionDays.TWO_YEARS, // like every group this stack declares
  });
  const mailFn = new lambda.Function(stack, "MailFunction", {
    functionName: mailFunctionName(stack.stackName), // fixed: the connector derives it
    runtime: lambda.Runtime.NODEJS_24_X, // as the connector's Handler
    handler: MAIL_HANDLER,
    code: lambda.Code.fromAsset(path.join(ctx.hereyaProjectRootDir, "dist")), // the connector's asset
    memorySize: MAIL_MEMORY_MB,
    timeout: MAIL_TIMEOUT, // the probe's own deadline is 10 s (the connector stops waiting at 20 s); a poll run ~45 s
    logGroup,
    description: "Dilaya personal mailboxes: IMAP (test / connect / folders, invoked by the connector) + the poller",
    // Its OWN environment — never the connector's. No VPC: the connector's Handler has none (outbound internet).
    environment: { MAIL_KMS_KEY_ID: key.keyId },
  });

  mailFn.addToRolePolicy(
    new iam.PolicyStatement({ actions: ["kms:Decrypt"], resources: [key.keyArn], conditions: mailContextConditions() })
  );
  mailFn.addToRolePolicy(
    new iam.PolicyStatement({ actions: ["kms:GenerateDataKey"], resources: [key.keyArn], conditions: mailContextConditions() })
  );
  // The Microsoft app's parameter: GetParameter on that ONE name (both functions), its SecureString opened through SSM only.
  const msParam = `arn:aws:ssm:${stack.region}:${stack.account}:parameter${MAIL_MS_OAUTH_PARAM}`;
  for (const f of [mailFn, ctx.fn]) f.addToRolePolicy(new iam.PolicyStatement({ actions: ["ssm:GetParameter"], resources: [msParam] }));
  mailFn.addToRolePolicy(
    new iam.PolicyStatement({ actions: ["kms:Decrypt"], resources: ["*"], conditions: { StringEquals: { "kms:ViaService": `ssm.${stack.region}.amazonaws.com` } } })
  );

  // The connector: encrypt (GenerateDataKey, through the alias) and invoke the mail Lambda — nothing else, no env var.
  ctx.fn.addToRolePolicy(
    new iam.PolicyStatement({ actions: ["kms:GenerateDataKey"], resources: [key.keyArn], conditions: mailContextConditions() })
  );
  ctx.fn.addToRolePolicy(new iam.PolicyStatement({ actions: ["lambda:InvokeFunction"], resources: [mailFn.functionArn] }));

  ctx.alertOn(
    new cloudwatch.Alarm(stack, "MailFunctionErrorsAlarm", {
      metric: mailFn.metricErrors({ period: cdk.Duration.minutes(5), statistic: "Sum" }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      alarmDescription: "Dilaya mails: MailFunction Lambda Errors >= 1 in 5 min (baseline is 0; an IMAP refusal is an answer, not an error).",
    })
  );

  createMailPoller(stack, ctx, mailFn, MAIL_TIMEOUT, logGroup); // last: new resources + the mail Lambda's own grants and env
}
