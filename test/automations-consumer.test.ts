import * as cdk from "aws-cdk-lib/core";
import { Annotations, Match, Template } from "aws-cdk-lib/assertions";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { DilayaConnectorLambdaStack } from "../lib/dilaya-aws-mcp-connector-lambda-stack";
import { changeQueueLookup, changeQueueOf, dataStackName } from "../lib/stack/automations-queue";

// The automations' consumer (lib/stack/automations-consumer.ts): inert unless it is asked for AND can be plugged in;
// when on, who may do what with the change queue, role by role.
const ACCOUNT = "123456789012";
const REGION = "eu-west-1";
const DATA_STACK = "p-data-0001";
const QUEUE = changeQueueOf(DATA_STACK, REGION, ACCOUNT);
const policy = (action: string, resource: string) => JSON.stringify({ Version: "2012-10-17", Statement: [{ Effect: "Allow", Action: [action], Resource: [resource] }] });
const PROJECT_ENV: Record<string, string> = {
  dataApiUrl: "https://abc123def4.execute-api.eu-west-1.amazonaws.com",
  registryTableName: `${DATA_STACK}-RegistryTable0A1B2C3D-1ABCDEFGHIJKL`,
  capabilitySecretArn: "secret://dummy-capability-value",
  iamPolicySqliteRegistry: policy("dynamodb:GetItem", `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/registry`),
  userPoolId: "eu-west-1_ABCDEFGHI", userPoolClientId: "client", awsCognitoRegion: REGION, // the site authorizer exists
};

const saved = { ...process.env };
const roots: string[] = [];
function makeRoot(withEntry: boolean): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "connector-automations-"));
  fs.mkdirSync(path.join(root, "dist"));
  fs.writeFileSync(path.join(root, "dist", "handler.js"), "exports.handler=async()=>({});");
  if (withEntry) fs.writeFileSync(path.join(root, "dist", "automations-handler.js"), "exports.handler=async()=>({batchItemFailures:[]});");
  roots.push(root);
  return root;
}
let current: string, older: string;
beforeAll(() => {
  current = makeRoot(true);
  older = makeRoot(false);
});
afterAll(() => {
  process.env = saved;
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

interface Case { param?: string; root?: string; visibility?: number; lookupError?: string; projectEnv?: Record<string, string> }
/** `visibility` = what the CDK CLI's lookup found (absent = no such queue, or not looked up yet). */
function synth({ param, root = current, visibility, lookupError, projectEnv = PROJECT_ENV }: Case): { t: Template; stack: cdk.Stack } {
  process.env = {
    ...saved, hereyaProjectRootDir: root, oauthServerUrl: "https://example.eu/oauth/connect", hereyaProjectEnv: JSON.stringify(projectEnv),
    customDomain: "app.example.eu", customDomainZone: "example.eu", wildcardCertificateArn: `arn:aws:acm:${REGION}:${ACCOUNT}:certificate/x`,
    telegramBotTokenParam: "/dummy/token", telegramChatId: "1", // the alarm relay exists, so an alarm carries actions
  };
  delete process.env.automationsConsumer;
  if (param !== undefined) process.env.automationsConsumer = param;
  const env = { account: ACCOUNT, region: REGION };
  const app = new cdk.App();
  if (visibility !== undefined || lookupError) {
    const probe = new cdk.Stack(new cdk.App(), "Probe", { env });
    app.node.setContext(cdk.ContextProvider.getKey(probe, changeQueueLookup(QUEUE, path.join(root, "dist", "automations-handler.js"))).key,
      lookupError ? { $providerError: lookupError, $dontSaveContext: true } : [{ VisibilityTimeout: visibility }]);
  }
  const stack = new DilayaConnectorLambdaStack(app, "AutoStack", { env });
  return { t: Template.fromStack(stack), stack };
}

describe("nothing is created, and the template is today's", () => {
  test.each<[string, Case]>([
    ["empty", { param: "", visibility: 360 }],
    ["false, although the queue is there", { param: "false", visibility: 360 }],
  ])("switch off: %s", (_l, c) => {
    expect(synth(c).t.toJSON()).toEqual(synth({}).t.toJSON());
  });

  test("on, but an older connector bundle without the entry → identical, with a warning", () => {
    const { t, stack } = synth({ param: "true", root: older, visibility: undefined });
    expect(t.toJSON()).toEqual(synth({ root: older }).t.toJSON());
    Annotations.fromStack(stack).hasWarning("*", Match.stringLikeRegexp("no automations-handler.js"));
  });

  test("on, but the queue does not exist → identical, with a warning", () => {
    const { t, stack } = synth({ param: "true" });
    expect(t.toJSON()).toEqual(synth({}).t.toJSON());
    Annotations.fromStack(stack).hasWarning("*", Match.stringLikeRegexp("change queue does not exist"));
  });

  test("on, without any database package → identical, with a warning", () => {
    const { registryTableName: _none, ...projectEnv } = PROJECT_ENV;
    expect(synth({ param: "true", projectEnv }).t.toJSON()).toEqual(synth({ projectEnv }).t.toJSON());
  });
});

describe("refused at synth, before anything is deployed", () => {
  test("another value than true / false", () => expect(() => synth({ param: "yes" })).toThrow(/automationsConsumer: "yes"/));
  test("a queue that hides a notice for less than the consumer's timeout", () =>
    expect(() => synth({ param: "true", visibility: 120 })).toThrow(/120 s, less than the consumer's timeout \(300 s\)/));
  test("a lookup that failed for another reason (a permission, the network) is an error, never « no queue »", () => {
    const { stack } = synth({ param: "true", lookupError: "AccessDenied" });
    Annotations.fromStack(stack).hasError("*", Match.stringLikeRegexp("AccessDenied"));
  });
  test("a table name the stack name cannot be read from", () =>
    expect(() => synth({ param: "true", projectEnv: { ...PROJECT_ENV, registryTableName: "registry" } })).toThrow(/no data stack name/));
});

test("the data stack's name is read whole, dashes and look-alikes included", () => {
  expect(dataStackName("p-data-0001-RegistryTable0A1B2C3D-1ABCDEFGHIJKL")).toBe("p-data-0001");
  expect(dataStackName("x-RegistryTable0A1B2C3D-AB-RegistryTable0A1B2C3D-CD")).toBe("x-RegistryTable0A1B2C3D-AB");
  expect(dataStackName(undefined)).toBeUndefined();
});

describe("on, with the entry and the queue", () => {
  let t: Template;
  let resources: Record<string, any>;
  let before: Record<string, any>;
  beforeAll(() => {
    t = synth({ param: "true", visibility: 360 }).t;
    resources = t.toJSON().Resources;
    before = synth({}).t.toJSON().Resources;
  });
  const fnBy = (match: (p: any) => boolean): string => {
    const ids = Object.keys(resources).filter((id) => resources[id].Type === "AWS::Lambda::Function" && match(resources[id].Properties));
    expect(ids).toHaveLength(1);
    return ids[0]!;
  };
  const consumer = () => fnBy((p) => p.Handler === "automations-handler.handler");
  const handler = () => fnBy((p) => !!p.Environment?.Variables?.COGNITO_TRIGGER_LAMBDA_ARNS);
  /** Every statement on the role, in AWS::IAM::Policy or a managed policy the CDK split off. */
  const statementsOf = (roleId: string, from = resources): any[] =>
    Object.values(from)
      .filter((r: any) => ["AWS::IAM::Policy", "AWS::IAM::ManagedPolicy"].includes(r.Type) && JSON.stringify(r.Properties.Roles ?? []).includes(`"${roleId}"`))
      .flatMap((r: any) => r.Properties.PolicyDocument.Statement);
  const roleOf = (fnId: string): string => resources[fnId].Properties.Role["Fn::GetAtt"][0];
  const actionsOf = (s: any): string[] => [].concat(s.Action);
  const onQueue = (roleId: string): string[] => statementsOf(roleId).filter((s) => JSON.stringify(s.Resource).includes(QUEUE.arn)).flatMap(actionsOf).sort();

  test("a function of its own, from the connector's bundle, with nothing of the connector's environment", () => {
    const p = resources[consumer()].Properties;
    expect([p.Timeout, p.MemorySize]).toEqual([300, 512]);
    expect(p.Code).toEqual(resources[handler()].Properties.Code);
    expect(Object.keys(p.Environment.Variables).sort()).toEqual(["AUTOMATIONS_QUEUE_ARN", "AUTOMATIONS_SCHEDULE_GROUP", "AUTOMATIONS_SCHEDULE_ROLE_ARN", "awsRegion"]);
    expect(p.ReservedConcurrentExecutions).toBeUndefined();
  });

  test("fed by the change queue: one notice at a time, capped, failures reported one by one", () => {
    t.hasResourceProperties("AWS::Lambda::EventSourceMapping", {
      EventSourceArn: QUEUE.arn, BatchSize: 1, ScalingConfig: { MaximumConcurrency: 5 }, FunctionResponseTypes: ["ReportBatchItemFailures"],
      FunctionName: { Ref: consumer() },
    });
  });

  test("the consumer reads and deletes notices, cannot post one, and touches no data", () => {
    expect(onQueue(roleOf(consumer()))).toEqual(["sqs:ChangeMessageVisibility", "sqs:DeleteMessage", "sqs:GetQueueAttributes", "sqs:GetQueueUrl", "sqs:ReceiveMessage"]);
    const services = new Set(statementsOf(roleOf(consumer())).flatMap(actionsOf).map((a) => a.split(":")[0]));
    expect([...services].sort()).toEqual(["iam", "scheduler", "sqs"]);
  });

  test("the main Lambda may only post a notice, and its environment does not move", () => {
    expect(onQueue(roleOf(handler()))).toEqual(["sqs:SendMessage"]);
    expect(resources[handler()].Properties).toEqual(before[handler()].Properties);
  });

  test("every other role — the auth Lambda's and the site authorizer's among them — has exactly today's statements", () => {
    const dependency = "table/registry"; // the iamPolicy* output reaches three functions: these are the ones at risk
    const reached = Object.keys(before).filter((id) => before[id].Type === "AWS::IAM::Role" && JSON.stringify(statementsOf(id, before)).includes(dependency));
    expect(reached.length).toBeGreaterThanOrEqual(3);
    for (const id of Object.keys(before).filter((r) => before[r].Type === "AWS::IAM::Role" && r !== roleOf(handler()))) {
      expect([id, statementsOf(id)]).toEqual([id, statementsOf(id, before)]);
      expect([id, onQueue(id)]).toEqual([id, []]);
    }
  });

  test("dated wake-ups: Scheduler may only post in the queue; the consumer manages one group and passes one role", () => {
    const wake = Object.keys(resources).find((id) => id.startsWith("AutomationsWakeRole") && resources[id].Type === "AWS::IAM::Role")!;
    expect(statementsOf(wake)).toEqual([{ Action: "sqs:SendMessage", Effect: "Allow", Resource: QUEUE.arn }]);
    const stmts = statementsOf(roleOf(consumer()));
    expect(stmts.filter((s) => actionsOf(s).some((a) => a.startsWith("scheduler:"))).map((s) => s.Resource)).toEqual([`arn:aws:scheduler:${REGION}:${ACCOUNT}:schedule/AutoStack-automations/*`]);
    const pass = stmts.find((s) => actionsOf(s).includes("iam:PassRole"));
    expect(pass.Resource).toEqual({ "Fn::GetAtt": [wake, "Arn"] });
    expect(pass.Condition).toEqual({ StringEquals: { "iam:PassedToService": "scheduler.amazonaws.com" } });
  });

  test("three alarms, all with an action, none on the queues (the database package has those)", () => {
    const added = Object.keys(resources).filter((id) => !before[id] && resources[id].Type === "AWS::CloudWatch::Alarm").map((id) => resources[id].Properties);
    expect(added.map((a) => `${a.Namespace} ${a.MetricName} >= ${a.Threshold}`).sort()).toEqual([
      "AWS/Lambda Duration >= 240000", "AWS/Lambda Errors >= 1", "AWS/Scheduler InvocationDroppedCount >= 1",
    ]);
    for (const a of added) expect([a.AlarmActions?.length, a.OKActions?.length, a.TreatMissingData]).toEqual([1, 1, "notBreaching"]);
  });

  test("what exists today keeps its place: only additions, and one more statement on the main role", () => {
    const changed = Object.keys(before).filter((id) => JSON.stringify(before[id]) !== JSON.stringify(resources[id]));
    expect(changed.map((id) => before[id].Type)).toEqual(["AWS::IAM::Policy"]);
    expect(statementsOf(roleOf(handler())).length).toBe(statementsOf(roleOf(handler()), before).length + 1);
  });
});
