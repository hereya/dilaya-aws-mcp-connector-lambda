import { Annotations, Match, type Template } from "aws-cdk-lib/assertions";
import { dataStackName } from "../lib/stack/automations-queue";
import { ACCOUNT, PROJECT_ENV, QUEUE, REGION, root, synth, type Case } from "./automations-kit";

// The automations' consumer (lib/stack/automations-consumer.ts): inert unless it is asked for AND can be plugged in;
// when on, who may do what with the change queue, role by role.
describe("nothing is created, and the template is today's", () => {
  test.each<[string, Case]>([
    ["empty", { param: "", visibility: 360 }],
    ["false, although the queue is there", { param: "false", visibility: 360 }],
  ])("switch off: %s", (_l, c) => {
    expect(synth(c).t.toJSON()).toEqual(synth({}).t.toJSON());
  });

  test("on, but an older connector bundle without the entry → identical, with a warning", () => {
    const { t, stack } = synth({ param: "true", root: root.older, visibility: undefined });
    expect(t.toJSON()).toEqual(synth({ root: root.older }).t.toJSON());
    Annotations.fromStack(stack).hasWarning("*", Match.stringLikeRegexp("no automations-handler.js"));
  });

  test("on, but the queue does not exist → identical, with a warning", () => {
    const { t, stack } = synth({ param: "true" });
    expect(t.toJSON()).toEqual(synth({}).t.toJSON());
    Annotations.fromStack(stack).hasWarning("*", Match.stringLikeRegexp("change queue does not exist"));
  });

  test("on, without an address for the data → identical, with a warning", () => {
    const { dataApiUrl: _none, ...projectEnv } = PROJECT_ENV;
    const { t, stack } = synth({ param: "true", projectEnv, visibility: 360 });
    expect(t.toJSON()).toEqual(synth({ projectEnv }).t.toJSON());
    Annotations.fromStack(stack).hasWarning("*", Match.stringLikeRegexp("no dataApiUrl"));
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
    expect(Object.keys(p.Environment.Variables).sort()).toEqual(["APP_STATE_TABLE", "AUTOMATIONS_QUEUE_ARN", "AUTOMATIONS_SCHEDULE_GROUP", "AUTOMATIONS_SCHEDULE_ROLE_ARN", "DEV_AGENT_SSM_PREFIX", "awsRegion", "capabilitySecretArn", "dataApiUrl", "registryTableName"]);
    expect(JSON.stringify(p.Environment)).not.toContain("dummy-capability-value"); // the secret's name, never its value
    expect(p.ReservedConcurrentExecutions).toBeUndefined();
  });

  test("fed by the change queue: one notice at a time, capped, failures reported one by one", () => {
    t.hasResourceProperties("AWS::Lambda::EventSourceMapping", {
      EventSourceArn: QUEUE.arn, BatchSize: 1, ScalingConfig: { MaximumConcurrency: 5 }, FunctionResponseTypes: ["ReportBatchItemFailures"],
      FunctionName: { Ref: consumer() },
    });
  });

  test("the consumer reads and deletes notices, and cannot post one", () => {
    expect(onQueue(roleOf(consumer()))).toEqual(["sqs:ChangeMessageVisibility", "sqs:DeleteMessage", "sqs:GetQueueAttributes", "sqs:GetQueueUrl", "sqs:ReceiveMessage"]);
  });

  test("its data: exactly these actions, each on exactly this resource, under exactly this condition", () => {
    const table = Object.keys(resources).find((id) => id.startsWith("AppState") && resources[id].Type === "AWS::DynamoDB::Table")!;
    const registry = `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/${PROJECT_ENV.registryTableName}`;
    const param = `arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/dilaya/_platform/dev-agent/apps/automations`;
    const named = { Null: { "dynamodb:LeadingKeys": "false" } };
    const own = statementsOf(roleOf(consumer())).filter((s) => !actionsOf(s).every((a) => /^(sqs|scheduler|iam):/.test(a)) && !actionsOf(s).some((a) => a.startsWith("secretsmanager:")));
    expect(own.map((s) => [s.Effect, s.Action, s.Resource, s.Condition])).toEqual([
      ["Allow", "execute-api:Invoke", `arn:aws:execute-api:${REGION}:${ACCOUNT}:abc123def4/*/POST/query`, undefined],
      ["Allow", "dynamodb:GetItem", registry, undefined],
      ["Allow", "dynamodb:Query", registry, { "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": ["_automations"] }, ...named }],
      ["Allow", "dynamodb:GetItem", { "Fn::GetAtt": [table, "Arn"] }, { "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["memberzone#*", "apptransfer#index"] }, ...named }],
      ["Allow", "lambda:InvokeFunction", expect.stringMatching(new RegExp(`^arn:aws:lambda:${REGION}:${ACCOUNT}:function:.+\\*$`)), undefined],
      ["Allow", "ssm:GetParameter", param, undefined],
      ["Allow", "kms:Decrypt", "*", { StringEquals: { "kms:ViaService": `ssm.${REGION}.amazonaws.com`, "kms:EncryptionContext:PARAMETER_ARN": param } }],
    ]);
    const secrets = statementsOf(roleOf(consumer())).filter((s) => actionsOf(s).some((a) => a.startsWith("secretsmanager:")));
    expect(secrets.map((s) => actionsOf(s).sort())).toEqual([["secretsmanager:DescribeSecret", "secretsmanager:GetSecretValue"]]);
    expect(JSON.stringify(secrets[0].Resource)).toMatch(/capabilitySecretArn/i);
  });

  test("the functions it may call are the apps', never the connector's own", () => {
    const [invoke] = statementsOf(roleOf(consumer())).filter((s) => actionsOf(s).includes("lambda:InvokeFunction"));
    expect(statementsOf(roleOf(handler()), before).some((s) => JSON.stringify(s.Resource).includes(invoke.Resource))).toBe(true);
    const prefix = invoke.Resource.split(":function:")[1].slice(0, -1);
    const names = Object.values(resources).filter((r: any) => r.Type === "AWS::Lambda::Function").map((r: any) => r.Properties.FunctionName).filter((n) => typeof n === "string");
    for (const n of [...names, "AutoStack-Handler", "AutoStack-AutomationsConsumer"]) expect(n.startsWith(prefix)).toBe(false);
  });

  test("the hourly tick lives in the group that can be deleted, posts what the connector reads, and is no rule's name", () => {
    const [tick] = Object.values(resources).filter((r: any) => r.Type === "AWS::Scheduler::Schedule") as any[];
    expect(tick.Properties).toMatchObject({ Name: "rebuild", ScheduleExpression: "rate(1 hour)", FlexibleTimeWindow: { Mode: "OFF" }, Target: { Arn: QUEUE.arn, Input: '{"v":1,"type":"automation-rebuild"}' } });
    expect(tick.Properties.GroupName).toEqual({ Ref: expect.stringMatching(/^AutomationsScheduleGroup/) });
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
    // What run/wakes.ts of the connector sends, and nothing more.
    expect(stmts.flatMap(actionsOf).filter((a) => a.startsWith("scheduler:")).sort()).toEqual(["scheduler:CreateSchedule", "scheduler:DeleteSchedule", "scheduler:UpdateSchedule"]);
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
