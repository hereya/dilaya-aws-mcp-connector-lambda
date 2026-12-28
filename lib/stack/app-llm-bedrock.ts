import * as cdk from "aws-cdk-lib/core";
import * as iam from "aws-cdk-lib/aws-iam";
import type { StackContext } from "./context";
import { EU_PROFILE_REGIONS } from "./dev-agent-bedrock";

/**
 * The apps' LLM gateway (`llm.complete`, answered by the CONNECTOR Lambda itself, not the dev
 * agent's worker) on AWS Bedrock, EU cross-region inference profile `eu.anthropic.claude-haiku-5-5`
 * — the DEFAULT for every organization of a pod in an EU region.
 *
 *   EU stack region → the connector role gains ONE statement pair: bedrock:InvokeModel on the Haiku
 *     EU inference profile of the stack's account+region, and on the underlying foundation model in
 *     the EU regions that profile routes to — ONLY through the profile (condition).
 *   any other region (or an unresolved one) → nothing: the connector keeps its previous provider there.
 *   appLlmProvider = "openai" → also APP_LLM_PROVIDER=openai on the connector: the rollback switch
 *     (the connector answers on its previous provider). Absent / "" / "bedrock" → no env var.
 *     Anything else fails the synth.
 *
 * Independent of devAgentWorker / devAgentBedrockOrgs (another function, another role).
 */
export const APP_LLM_PROVIDER_PARAM = "appLlmProvider";
export const APP_LLM_PROVIDER_ENV = "APP_LLM_PROVIDER";
export const APP_LLM_BEDROCK_MODEL = "anthropic.claude-haiku-5-5";

/** "openai" (the rollback) or null (the default, Bedrock). Throws on anything else. */
export function appLlmProvider(): "openai" | null {
  const raw = (process.env[APP_LLM_PROVIDER_PARAM] ?? "").trim();
  if (raw === "" || raw === "bedrock") return null;
  if (raw === "openai") return "openai";
  throw new Error(`${APP_LLM_PROVIDER_PARAM}: expected "openai", "bedrock" or nothing`);
}

export function grantConnectorAppLlmBedrock(stack: cdk.Stack, ctx: StackContext): void {
  if (appLlmProvider() === "openai") ctx.fn.addEnvironment(APP_LLM_PROVIDER_ENV, "openai");
  for (const s of appLlmBedrockStatements(stack)) ctx.fn.addToRolePolicy(s);
}

/** The statement pair above, for the one role that gets it; none outside an EU region. */
export function appLlmBedrockStatements(stack: cdk.Stack): iam.PolicyStatement[] {
  if (cdk.Token.isUnresolved(stack.region) || !/^eu-/.test(stack.region)) return [];
  const profile = `arn:aws:bedrock:${stack.region}:${stack.account}:inference-profile/eu.${APP_LLM_BEDROCK_MODEL}`;
  return [
    new iam.PolicyStatement({ actions: ["bedrock:InvokeModel"], resources: [profile] }),
    new iam.PolicyStatement({
      actions: ["bedrock:InvokeModel"],
      resources: EU_PROFILE_REGIONS.map((r) => `arn:aws:bedrock:${r}::foundation-model/${APP_LLM_BEDROCK_MODEL}`),
      conditions: { StringLike: { "bedrock:InferenceProfileArn": [profile] } },
    }),
  ];
}
