import * as cdk from "aws-cdk-lib/core";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { APP_LLM_PROVIDER_ENV, appLlmBedrockStatements, appLlmProvider } from "./app-llm-bedrock";
import type { ChangeQueue } from "./automations-queue";
import { DATA_ROUTE, KEY_NAMED, STATE_KEYS, SWITCH_PARAM } from "./automations-rights";
import type { StackContext } from "./context";
import { DEV_AGENT_SSM_PREFIX } from "./dev-agent-worker";
import { mailFunctionName } from "./mail-lambda";

/**
 * WHAT THE WRITER OF THE MAIL REPLIES MAY DO (./replies-writer.ts), on its own role and no other. The exact list of what
 * the connector's src/mail/replies/ asks for on that path, which its own live test records call by call:
 *
 *   - the Data API: POST /query alone, with the capability secret: the replies, the drafts, the automations' register;
 *   - the registry: GetItem (the organization, an app by its id or its name). No write, no Query;
 *   - app-state, read: the time zone of a rule's author, the apps being transferred, and what was spent;
 *     app-state, updated: the three counters of what was spent, for the call it makes to the model. No put, no delete;
 *   - lambda:InvokeFunction on the mail Lambda alone, which opens the mailbox. No key here can read a mailbox's secret;
 *   - Bedrock: one model, through the EU profile;
 *   - files: read what a screen joined to a row of an app; write and delete in the mails' own folder;
 *   - SSM: the two parameters that switch the automations and the validated mails on, organization by organization;
 *   - sqs:SendMessage on the change queue: once a draft is there, the rule that asked for it is looked at again.
 *
 * Not here, on purpose: any app's function, any schedule, any notification (the connector's tick tells the person).
 */
export const SPEND_READ_KEYS = ["devagentspend#*", "devagentspendday#*"];
export const SPEND_UPDATE_KEYS = ["llmspend#*", "devagentspend#*", "devagentspendday#*"];
export const MODELS_PARAM = `${DEV_AGENT_SSM_PREFIX}/apps/mail-models`;
/** Where a screen puts a file joined to a row, in an app's folder (connector src/app-ui/record-path.ts). */
export const JOINED_FILES = "*/fiches/*";
/** The mails' own copies (connector src/mail/outbox/compose-model.ts MAILOUT_PREFIX). */
export const MAIL_FILES = "_mailout/*";

export function grantRepliesWriter(stack: cdk.Stack, ctx: StackContext, writer: lambda.Function, changes: ChangeQueue): void {
  const registryTableName = ctx.plainEnv["registryTableName"]!;
  const dataApiUrl = ctx.plainEnv["dataApiUrl"]!;
  const mailFunction = mailFunctionName(stack.stackName);
  const env: Record<string, string> = {
    dataApiUrl,
    registryTableName, // the change queue's name is read in it too
    capabilitySecretArn: ctx.capSecretName, // a secret NAME: the connector fetches it
    APP_STATE_TABLE: ctx.appStateTable.tableName,
    DEV_AGENT_SSM_PREFIX: `${DEV_AGENT_SSM_PREFIX}/`,
    MAIL_FUNCTION_NAME: mailFunction,
    bucketName: ctx.plainEnv["bucketName"]!,
    s3Prefix: ctx.plainEnv["s3Prefix"]!,
    ...(appLlmProvider() === "openai" ? { [APP_LLM_PROVIDER_ENV]: "openai" } : {}), // the same provider as the connector's
  };
  for (const [name, value] of Object.entries(env)) writer.addEnvironment(name, value);
  const allow = (p: iam.PolicyStatementProps) => writer.addToRolePolicy(new iam.PolicyStatement(p));
  const at = (service: string, what: string) => `arn:aws:${service}:${stack.region}:${stack.account}:${what}`;

  allow({ actions: ["execute-api:Invoke"], resources: [at("execute-api", `${new URL(dataApiUrl).host.split(".")[0]}/*/${DATA_ROUTE}`)] });
  if (ctx.capSecretEntry) ctx.capSecretEntry.secret.grantRead(writer);

  allow({ actions: ["dynamodb:GetItem"], resources: [at("dynamodb", `table/${registryTableName}`)] });
  const onState = (action: string, keys: string[]) =>
    allow({
      actions: [action],
      resources: [ctx.appStateTable.tableArn],
      conditions: { "ForAllValues:StringLike": { "dynamodb:LeadingKeys": keys }, ...KEY_NAMED },
    });
  onState("dynamodb:GetItem", [...STATE_KEYS, ...SPEND_READ_KEYS]);
  onState("dynamodb:UpdateItem", SPEND_UPDATE_KEYS);

  allow({ actions: ["lambda:InvokeFunction"], resources: [at("lambda", `function:${mailFunction}`)] });
  for (const s of appLlmBedrockStatements(stack)) writer.addToRolePolicy(s);

  const files = `arn:aws:s3:::${env.bucketName}/${env.s3Prefix}`;
  allow({ actions: ["s3:GetObject"], resources: [`${files}/${JOINED_FILES}`] });
  allow({ actions: ["s3:PutObject", "s3:DeleteObject"], resources: [`${files}/${MAIL_FILES}`] });

  const params = [SWITCH_PARAM, MODELS_PARAM].map((p) => at("ssm", `parameter${p}`));
  allow({ actions: ["ssm:GetParameter"], resources: params });
  allow({
    actions: ["kms:Decrypt"],
    resources: ["*"], // the AWS-managed SSM key, only through SSM, only for these parameters
    conditions: { StringEquals: { "kms:ViaService": `ssm.${stack.region}.amazonaws.com`, "kms:EncryptionContext:PARAMETER_ARN": params } },
  });
  allow({ actions: ["sqs:SendMessage"], resources: [changes.arn] });
}
