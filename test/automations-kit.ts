// The automations' consumer (and the replies' writer that comes with it), synthesized with and without its switch and its queue. Imported by a test file, it brings its set-up.
import * as cdk from "aws-cdk-lib/core";
import { Template } from "aws-cdk-lib/assertions";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { DilayaConnectorLambdaStack } from "../lib/dilaya-aws-mcp-connector-lambda-stack";
import { changeQueueLookup, changeQueueOf } from "../lib/stack/automations-queue";

export const ACCOUNT = "123456789012";
export const REGION = "eu-west-1";
const DATA_STACK = "p-data-0001";
export const QUEUE = changeQueueOf(DATA_STACK, REGION, ACCOUNT);
const policy = (action: string, resource: string) => JSON.stringify({ Version: "2012-10-17", Statement: [{ Effect: "Allow", Action: [action], Resource: [resource] }] });
export const PROJECT_ENV: Record<string, string> = {
  dataApiUrl: "https://abc123def4.execute-api.eu-west-1.amazonaws.com",
  registryTableName: `${DATA_STACK}-RegistryTable0A1B2C3D-1ABCDEFGHIJKL`,
  capabilitySecretArn: "secret://dummy-capability-value",
  iamPolicySqliteRegistry: policy("dynamodb:GetItem", `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/registry`),
  userPoolId: "eu-west-1_ABCDEFGHI", userPoolClientId: "client", awsCognitoRegion: REGION, // the site authorizer exists
};

const saved = { ...process.env };
const roots: string[] = [];
function makeRoot(...entries: string[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "connector-automations-"));
  fs.mkdirSync(path.join(root, "dist"));
  fs.writeFileSync(path.join(root, "dist", "handler.js"), "exports.handler=async()=>({});");
  for (const e of entries) fs.writeFileSync(path.join(root, "dist", `${e}.js`), "exports.handler=async()=>({batchItemFailures:[]});");
  roots.push(root);
  return root;
}
/** `replies` = a bundle that also has the entry of the replies' writer. */
export const root = { current: "", older: "", replies: "" };
beforeAll(() => {
  root.current = makeRoot("automations-handler");
  root.older = makeRoot();
  root.replies = makeRoot("automations-handler", "replies-handler");
});
afterAll(() => {
  process.env = saved;
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

export interface Case { param?: string; root?: string; visibility?: number; lookupError?: string; projectEnv?: Record<string, string>; region?: string; env?: Record<string, string> }
/** `visibility` = what the CDK CLI's lookup found (absent = no such queue, or not looked up yet). */
export function synth({ param, root: from = root.current, visibility, lookupError, projectEnv = PROJECT_ENV, region = REGION, env: more = {} }: Case): { t: Template; stack: cdk.Stack } {
  process.env = {
    ...saved, hereyaProjectRootDir: from, oauthServerUrl: "https://example.eu/oauth/connect", hereyaProjectEnv: JSON.stringify(projectEnv),
    customDomain: "app.example.eu", customDomainZone: "example.eu", wildcardCertificateArn: `arn:aws:acm:${REGION}:${ACCOUNT}:certificate/x`,
    telegramBotTokenParam: "/dummy/token", telegramChatId: "1", // the alarm relay exists, so an alarm carries actions
    ...more,
  };
  delete process.env.automationsConsumer;
  if (param !== undefined) process.env.automationsConsumer = param;
  const env = { account: ACCOUNT, region };
  const app = new cdk.App();
  if (visibility !== undefined || lookupError) {
    const probe = new cdk.Stack(new cdk.App(), "Probe", { env });
    app.node.setContext(cdk.ContextProvider.getKey(probe, changeQueueLookup(changeQueueOf(DATA_STACK, region, ACCOUNT), path.join(from, "dist", "automations-handler.js"))).key,
      lookupError ? { $providerError: lookupError, $dontSaveContext: true } : [{ VisibilityTimeout: visibility }]);
  }
  const stack = new DilayaConnectorLambdaStack(app, "AutoStack", { env });
  return { t: Template.fromStack(stack), stack };
}
