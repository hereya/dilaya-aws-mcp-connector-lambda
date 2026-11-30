import * as cdk from "aws-cdk-lib/core";
import * as iam from "aws-cdk-lib/aws-iam";
import type { StackContext } from "./context";
import { EU_PROFILE_REGIONS } from "./dev-agent-bedrock";
import { parseOrgList } from "./org-list";

/**
 * The apps' LLM gateway (`llm.complete`, answered by the CONNECTOR Lambda itself, not the dev
 * agent's worker) on AWS Bedrock, EU cross-region inference profile `eu.anthropic.claude-haiku-5-5`,
 * for the organizations listed in `appLlmBedrockOrgs` — every other one keeps the previous provider
 * (the connector decides per org and falls back by itself while this is off).
 *
 *   appLlmBedrockOrgs absent or "" → NOTHING changes: no env var, no statement.
 *   a comma-separated list of org ids (UUIDs) and/or "*" (every org) → the connector gets it as
 *     APP_LLM_BEDROCK_ORGS and ONE role statement pair: bedrock:InvokeModel on the Haiku EU
 *     inference profile of the stack's account+region, and on the underlying foundation model in
 *     the EU regions that profile routes to — ONLY through the profile (condition).
 *   anything else, or a non-EU stack region → the synth FAILS (no silent "off").
 *
 * Independent of devAgentWorker / devAgentBedrockOrgs (another function, another role).
 */
export const APP_LLM_BEDROCK_PARAM = "appLlmBedrockOrgs";
export const APP_LLM_BEDROCK_ENV = "APP_LLM_BEDROCK_ORGS";
export const APP_LLM_BEDROCK_MODEL = "anthropic.claude-haiku-5-5";

export function appLlmBedrockOrgs(): string[] {
  return parseOrgList(APP_LLM_BEDROCK_PARAM);
}

export function grantConnectorAppLlmBedrock(stack: cdk.Stack, ctx: StackContext): void {
  const ids = appLlmBedrockOrgs();
  if (ids.length === 0) return;
  if (cdk.Token.isUnresolved(stack.region) || !/^eu-/.test(stack.region)) {
    throw new Error(`${APP_LLM_BEDROCK_PARAM} needs an EU stack region (the eu. inference profile)`);
  }
  const profile = `arn:aws:bedrock:${stack.region}:${stack.account}:inference-profile/eu.${APP_LLM_BEDROCK_MODEL}`;
  ctx.fn.addEnvironment(APP_LLM_BEDROCK_ENV, ids.join(","));
  ctx.fn.addToRolePolicy(new iam.PolicyStatement({ actions: ["bedrock:InvokeModel"], resources: [profile] }));
  ctx.fn.addToRolePolicy(
    new iam.PolicyStatement({
      actions: ["bedrock:InvokeModel"],
      resources: EU_PROFILE_REGIONS.map((r) => `arn:aws:bedrock:${r}::foundation-model/${APP_LLM_BEDROCK_MODEL}`),
      conditions: { StringLike: { "bedrock:InferenceProfileArn": [profile] } },
    })
  );
}
