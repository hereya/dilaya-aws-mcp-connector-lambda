import * as cdk from "aws-cdk-lib/core";
import * as iam from "aws-cdk-lib/aws-iam";
import type { StackContext } from "./context";

/**
 * Text embeddings (vector indexes, semantic search) on Amazon Bedrock, in the stack's OWN region:
 * Amazon Titan Text Embeddings V2, called on demand by the CONNECTOR Lambda itself.
 *
 *   a region listed below → the connector role gains ONE statement, bedrock:InvokeModel on that one
 *     foundation model in that one region (no inference profile: nothing leaves the region), and the
 *     connector gets EMBEDDINGS_BEDROCK_REGION, which tells it the grant exists.
 *   any other region (or an unresolved one) → nothing: the connector keeps its previous provider.
 *
 * The two always go together: a connector that sees the variable creates its NEW indexes on this
 * model. An index is searchable only by the model it was built with, so do not withdraw them (or roll
 * back below 0.1.186) once such indexes exist.
 *
 * A region is listed once the model is checked there (ACTIVE, ON_DEMAND) AND the connector has its
 * price (src/vector-helpers/models.ts, over there).
 */
export const EMBEDDINGS_MODEL = "amazon.titan-embed-text-v2:0";
export const EMBEDDINGS_REGIONS: readonly string[] = ["eu-west-1", "ca-central-1"];
export const EMBEDDINGS_REGION_ENV = "EMBEDDINGS_BEDROCK_REGION";

export function grantConnectorEmbeddings(stack: cdk.Stack, ctx: StackContext): void {
  if (cdk.Token.isUnresolved(stack.region) || !EMBEDDINGS_REGIONS.includes(stack.region)) return;
  ctx.fn.addToRolePolicy(
    new iam.PolicyStatement({
      actions: ["bedrock:InvokeModel"],
      resources: [`arn:aws:bedrock:${stack.region}::foundation-model/${EMBEDDINGS_MODEL}`],
    })
  );
  ctx.fn.addEnvironment(EMBEDDINGS_REGION_ENV, stack.region);
}
