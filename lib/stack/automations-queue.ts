import * as cdk from "aws-cdk-lib/core";
import * as cxschema from "aws-cdk-lib/cloud-assembly-schema";
import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";
import type { StackContext } from "./context";

/**
 * WHERE THE CHANGE QUEUE IS, and whether it can be read yet (./automations-consumer.ts is what reads it).
 *
 * The queue belongs to `dilaya/aws-sqlite-data` (>= 0.1.73, its README « Watched tables »): `<data stack name>-changes`,
 * set aside after 5 failures in `<data stack name>-changes-dlq`. That package exports NOTHING for it, on purpose: its
 * outputs become env vars of the connector (4 KB, nearly spent) and its `iamPolicy*` outputs reach the auth Lambda and
 * the site authorizer as well. So the name is DERIVED, from an output it has always had: `registryTableName` is a name
 * CloudFormation made, `<data stack name>-RegistryTable<8 hex>-<random>`, and CloudFormation keeps the stack name whole
 * there (a table name may have 255 characters, a stack name 128). `sqliteReplicaBucketName` would not do: a bucket name
 * is lowercased and cut at 63. The connector derives the same name the same way, without a new env var.
 */
export const AUTOMATIONS_ENTRY_FILE = "automations-handler.js";
const TABLE_RE = /^(.+)-RegistryTable[0-9A-F]{8}-[A-Z0-9]+$/;

/** The data stack's name, or undefined when this deployment has no database package. An unreadable name fails the synth. */
export function dataStackName(registryTableName: string | undefined): string | undefined {
  if (!registryTableName) return undefined;
  const m = TABLE_RE.exec(registryTableName);
  if (!m) throw new Error(`automationsConsumer: no data stack name in registryTableName "${registryTableName}" (expected <stack>-RegistryTable<hash>-<random>)`);
  return m[1]!;
}

export interface ChangeQueue {
  name: string;
  arn: string;
  url: string;
}

export function changeQueueOf(stackName: string, region: string, account: string): ChangeQueue {
  const name = `${stackName}-changes`;
  return { name, arn: `arn:aws:sqs:${region}:${account}:${name}`, url: `https://sqs.${region}.amazonaws.com/${account}/${name}` };
}

/** The lookup, exported for the tests (they put its answer in the CDK context, as the CLI does). */
export function changeQueueLookup(queue: ChangeQueue, entry: string): cdk.GetContextKeyOptions {
  return {
    provider: cxschema.ContextProvider.CC_API_PROVIDER,
    props: { typeName: "AWS::SQS::Queue", exactIdentifier: queue.url, propertiesToReturn: ["VisibilityTimeout"] },
    // The CLI keeps an answer in cdk.context.json, « absent » included. Keyed by the entry's bytes (they carry the
    // connector's version), a kept answer holds for one connector release at most.
    additionalCacheKey: createHash("sha256").update(fs.readFileSync(entry)).digest("hex").slice(0, 16),
  };
}

/**
 * The queue, or the reason there is nothing to plug in. Neither reason fails the deploy:
 *   - the connector's bundle has no automations entry (an older release, a rollback): a function without its entry
 *     would fail every notice into the set-aside queue, whereas unread notices wait 14 days in the first one;
 *   - the queue does not exist (an older database package): an event source mapping on it would fail the stack update
 *     and roll the whole release back. The CDK CLI asks AWS at synth, a read. ONLY « not found » reads as absent: any
 *     other error of that lookup (a permission, the network) fails the deploy instead of removing a running consumer.
 */
export function findChangeQueue(stack: cdk.Stack, ctx: StackContext, timeout: cdk.Duration): ChangeQueue | string {
  const entry = path.join(ctx.hereyaProjectRootDir, "dist", AUTOMATIONS_ENTRY_FILE);
  if (!fs.existsSync(entry)) return `the connector's bundle has no ${AUTOMATIONS_ENTRY_FILE}`;
  const stackName = dataStackName(ctx.plainEnv["registryTableName"]);
  if (!stackName) return "no registryTableName, so no database stack";

  const queue = changeQueueOf(stackName, stack.region, stack.account);
  const { value } = cdk.ContextProvider.getValue(stack, { ...changeQueueLookup(queue, entry), dummyValue: [{}], mustExist: false });
  const visibility = Number((value as { VisibilityTimeout?: number }[])[0]?.VisibilityTimeout ?? 0);
  if (!visibility) return "the database package's change queue does not exist";
  if (visibility < timeout.toSeconds()) {
    throw new Error(`automationsConsumer: the change queue hides a notice for ${visibility} s, less than the consumer's timeout (${timeout.toSeconds()} s)`);
  }
  return queue;
}
