import * as cdk from "aws-cdk-lib/core";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import type { StackContext } from "./context";
import { DEV_AGENT_SSM_PREFIX } from "./dev-agent-worker";

/**
 * WHAT THE AUTOMATIONS' CONSUMER MAY READ AND CALL (./automations-consumer.ts), on its own role and no other. It is the
 * exact list of what the connector's src/automations/run/live.ts asks for, and the connector's live test checks it:
 *
 *   - the Data API: POST /query alone (never /batch-execute, /tx/* nor /admin/*), with the capability secret that says
 *     which app a request is for: the watched tables, the automations' register, what is really there in the other app;
 *   - the registry: GetItem (the organization, an app by its id or its name), and Query on ONE partition, the list of
 *     the organizations that have automations. No write, no Scan: the main Lambda alone writes `watchedTables`;
 *   - app-state: GetItem on the time zone of a rule's author and on the list of apps being transferred;
 *   - lambda:InvokeFunction on the apps' own functions (never the connector's): the action that places a thing;
 *   - SSM: the one parameter that switches automations on, organization by organization.
 */
export const DATA_ROUTE = "POST/query";
/** The registry partition listing the organizations that have automations (connector src/automations/run/watch.ts). */
export const ORGS_PARTITION = "_automations";
export const STATE_KEYS = ["memberzone#*", "apptransfer#index"];
export const SWITCH_PARAM = `${DEV_AGENT_SSM_PREFIX}/apps/automations`;

/** ForAllValues alone is true of a request that names no key at all: such a request must not pass. */
export const KEY_NAMED = { Null: { "dynamodb:LeadingKeys": "false" } };

export function grantAutomationsData(stack: cdk.Stack, ctx: StackContext, consumer: lambda.Function): void {
  const dataApiUrl = ctx.plainEnv["dataApiUrl"]!;
  const registryTableName = ctx.plainEnv["registryTableName"]!;
  consumer.addEnvironment("dataApiUrl", dataApiUrl);
  consumer.addEnvironment("registryTableName", registryTableName);
  consumer.addEnvironment("capabilitySecretArn", ctx.capSecretName); // a secret NAME: the connector fetches it
  consumer.addEnvironment("APP_STATE_TABLE", ctx.appStateTable.tableName);
  consumer.addEnvironment("DEV_AGENT_SSM_PREFIX", `${DEV_AGENT_SSM_PREFIX}/`);
  const allow = (p: iam.PolicyStatementProps) => consumer.addToRolePolicy(new iam.PolicyStatement(p));

  const apiId = new URL(dataApiUrl).host.split(".")[0];
  allow({ actions: ["execute-api:Invoke"], resources: [`arn:aws:execute-api:${stack.region}:${stack.account}:${apiId}/*/${DATA_ROUTE}`] });
  if (ctx.capSecretEntry) ctx.capSecretEntry.secret.grantRead(consumer);

  const registry = `arn:aws:dynamodb:${stack.region}:${stack.account}:table/${registryTableName}`;
  allow({ actions: ["dynamodb:GetItem"], resources: [registry] });
  allow({
    actions: ["dynamodb:Query"],
    resources: [registry],
    conditions: { "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": [ORGS_PARTITION] }, ...KEY_NAMED },
  });
  allow({
    actions: ["dynamodb:GetItem"],
    resources: [ctx.appStateTable.tableArn],
    conditions: { "ForAllValues:StringLike": { "dynamodb:LeadingKeys": STATE_KEYS }, ...KEY_NAMED },
  });
  allow({ actions: ["lambda:InvokeFunction"], resources: [ctx.appLambdaArnPattern] });

  const param = `arn:aws:ssm:${stack.region}:${stack.account}:parameter${SWITCH_PARAM}`;
  allow({ actions: ["ssm:GetParameter"], resources: [param] });
  allow({
    actions: ["kms:Decrypt"],
    resources: ["*"], // the AWS-managed SSM key, only through SSM, only for this parameter
    conditions: {
      StringEquals: { "kms:ViaService": `ssm.${stack.region}.amazonaws.com`, "kms:EncryptionContext:PARAMETER_ARN": param },
    },
  });
}
