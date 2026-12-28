import { Annotations, Match, type Template } from "aws-cdk-lib/assertions";
import { repliesQueueName } from "../lib/stack/replies-writer";
import { REPLIES_FAILED_PATTERN } from "../lib/stack/replies-writer-alarms";
import { ACCOUNT, PROJECT_ENV, QUEUE, REGION, root, synth, type Case } from "./automations-kit";

// The writer of the mail replies (lib/stack/replies-writer.ts): it comes with the automations' consumer, only when it can work;
// what it may do, statement by statement; and what the others gain from it, which is one right to post.
const ENV = { ...PROJECT_ENV, bucketName: "shared-bucket", s3Prefix: "p-files" };
const ON: Case = { param: "true", visibility: 360, projectEnv: ENV };
const queueArn = `arn:aws:sqs:${REGION}:${ACCOUNT}:AutoStack-mail-replies.fifo`;

describe("nothing of it is created", () => {
  test.each<[string, Case]>([["absent", {}], ["empty", { param: "" }], ["false", { param: "false" }]])("switch %s: the template is byte-identical", (_l, c) => {
    const { param: _on, ...off } = ON;
    expect(JSON.stringify(synth({ ...off, ...c, root: root.replies }).t.toJSON())).toBe(JSON.stringify(synth({ projectEnv: ENV, root: root.replies }).t.toJSON()));
    expect(JSON.stringify(synth({ ...off, ...c, root: root.replies }).t.toJSON())).not.toMatch(/RepliesWriter|mail-replies/);
  });

  test("a connector bundle without the entry → the consumer alone, with a warning", () => {
    const { t, stack } = synth({ ...ON, root: root.current });
    expect(JSON.stringify(t.toJSON())).not.toMatch(/RepliesWriter|mail-replies/);
    Annotations.fromStack(stack).hasWarning("*", Match.stringLikeRegexp("no replies-handler.js"));
  });

  test("no change queue, so no consumer → no writer either", () => {
    const { visibility: _none, ...c } = ON;
    expect(JSON.stringify(synth({ ...c, root: root.replies }).t.toJSON())).not.toMatch(/RepliesWriter|mail-replies/);
  });

  test("no file storage → the consumer alone, with a warning", () => {
    const { t, stack } = synth({ ...ON, projectEnv: PROJECT_ENV, root: root.replies });
    expect(JSON.stringify(t.toJSON())).not.toMatch(/RepliesWriter|mail-replies/);
    Annotations.fromStack(stack).hasWarning("*", Match.stringLikeRegexp("no file storage"));
  });

  test("outside the EU → the consumer alone, with a warning, and no right on a model for anybody", () => {
    const { t, stack } = synth({ ...ON, region: "ca-central-1", root: root.replies });
    const json = JSON.stringify(t.toJSON());
    expect(json).toMatch(/automations-handler\.handler/);
    expect(json).not.toMatch(/RepliesWriter|mail-replies|bedrock:InvokeModel"/);
    Annotations.fromStack(stack).hasWarning("*", Match.stringLikeRegexp("EU region only"));
  });

  test("the consumer itself does not change when the writer is there", () => {
    const own = (r: Record<string, any>) => Object.fromEntries(Object.entries(r).filter(([id]) => id.startsWith("Automations") && r[id].Type !== "AWS::Lambda::Function"));
    expect(own(synth({ ...ON, root: root.replies }).t.toJSON().Resources)).toEqual(own(synth({ ...ON, root: root.current }).t.toJSON().Resources));
  });
});

describe("on, with the entry", () => {
  let t: Template;
  let resources: Record<string, any>;
  let before: Record<string, any>;
  beforeAll(() => {
    t = synth({ ...ON, root: root.replies }).t;
    resources = t.toJSON().Resources;
    before = synth({ projectEnv: ENV, root: root.replies }).t.toJSON().Resources;
  });
  const fnBy = (match: (p: any) => boolean): string => {
    const ids = Object.keys(resources).filter((id) => resources[id].Type === "AWS::Lambda::Function" && match(resources[id].Properties));
    expect(ids).toHaveLength(1);
    return ids[0]!;
  };
  const writer = () => fnBy((p) => p.Handler === "replies-handler.handler");
  const consumer = () => fnBy((p) => p.Handler === "automations-handler.handler");
  const handler = () => fnBy((p) => !!p.Environment?.Variables?.COGNITO_TRIGGER_LAMBDA_ARNS);
  const roleOf = (fnId: string): string => resources[fnId].Properties.Role["Fn::GetAtt"][0];
  const statementsOf = (roleId: string, from = resources): any[] =>
    Object.values(from)
      .filter((r: any) => ["AWS::IAM::Policy", "AWS::IAM::ManagedPolicy"].includes(r.Type) && JSON.stringify(r.Properties.Roles ?? []).includes(`"${roleId}"`))
      .flatMap((r: any) => r.Properties.PolicyDocument.Statement);
  const actionsOf = (s: any): string[] => [].concat(s.Action);
  const idOf = (prefix: string, type: string): string => Object.keys(resources).find((id) => id.startsWith(prefix) && resources[id].Type === type)!;
  const queue = () => idOf("RepliesQueue", "AWS::SQS::Queue");
  const dlq = () => idOf("RepliesDlq", "AWS::SQS::Queue");
  const arnOf = (id: string) => ({ "Fn::GetAtt": [id, "Arn"] });

  test("a function of its own, from the connector's bundle, with nothing of the connector's environment", () => {
    const p = resources[writer()].Properties;
    expect([p.Timeout, p.MemorySize, p.ReservedConcurrentExecutions]).toEqual([240, 512, undefined]);
    expect(p.Code).toEqual(resources[handler()].Properties.Code);
    const table = idOf("AppState", "AWS::DynamoDB::Table");
    expect(p.Environment.Variables).toEqual({
      awsRegion: REGION, AWS_ACCOUNT_ID: ACCOUNT, dataApiUrl: PROJECT_ENV.dataApiUrl, registryTableName: PROJECT_ENV.registryTableName, APP_STATE_TABLE: { Ref: table },
      capabilitySecretArn: resources[consumer()].Properties.Environment.Variables.capabilitySecretArn, DEV_AGENT_SSM_PREFIX: "/dilaya/_platform/dev-agent/",
      MAIL_FUNCTION_NAME: "AutoStack-mailbox", bucketName: "shared-bucket", s3Prefix: "p-files",
    });
    expect(JSON.stringify(p.Environment)).not.toContain("dummy-capability-value"); // the secret's name, never its value
    expect(resources[idOf("MailFunction", "AWS::Lambda::Function")].Properties.FunctionName).toBe("AutoStack-mailbox");
  });

  test("the queue: one group per organization, encrypted, forgotten after 20 min, set aside after 2 failures for one day", () => {
    expect(resources[queue()].Properties).toEqual({
      QueueName: "AutoStack-mail-replies.fifo", FifoQueue: true, ContentBasedDeduplication: false, SqsManagedSseEnabled: true, VisibilityTimeout: 360, MessageRetentionPeriod: 1200,
      RedrivePolicy: { deadLetterTargetArn: arnOf(dlq()), maxReceiveCount: 2 },
    });
    expect(resources[dlq()].Properties).toEqual({ QueueName: "AutoStack-mail-replies-dlq.fifo", FifoQueue: true, ContentBasedDeduplication: false, SqsManagedSseEnabled: true, MessageRetentionPeriod: 86400 });
    const q = resources[queue()].Properties;
    expect(q.VisibilityTimeout).toBeGreaterThan(resources[writer()].Properties.Timeout);
    expect(q.MessageRetentionPeriod).toBeGreaterThan(q.VisibilityTimeout * q.RedrivePolicy.maxReceiveCount); // set aside, not forgotten
  });

  test("both queues refuse what is not sent over TLS, and their policies grant nothing", () => {
    for (const id of [queue(), dlq()]) {
      const [p] = Object.values(resources).filter((r: any) => r.Type === "AWS::SQS::QueuePolicy" && JSON.stringify(r.Properties.Queues) === JSON.stringify([{ Ref: id }])) as any[];
      expect(p.Properties.PolicyDocument.Statement).toEqual([{ Action: "sqs:*", Condition: { Bool: { "aws:SecureTransport": "false" } }, Effect: "Deny", Principal: { AWS: "*" }, Resource: arnOf(id) }]);
    }
  });

  test("one organization at a time, two at most, failures reported", () => {
    t.hasResourceProperties("AWS::Lambda::EventSourceMapping", {
      EventSourceArn: arnOf(queue()), BatchSize: 1, ScalingConfig: { MaximumConcurrency: 2 }, FunctionResponseTypes: ["ReportBatchItemFailures"], FunctionName: { Ref: writer() },
    });
  });

  test("its rights: exactly these actions, each on exactly this resource, under exactly this condition", () => {
    const table = arnOf(idOf("AppState", "AWS::DynamoDB::Table"));
    const at = (s: string, what: string) => `arn:aws:${s}:${REGION}:${ACCOUNT}:${what}`;
    const params = ["automations", "mail-models"].map((p) => at("ssm", `parameter/dilaya/_platform/dev-agent/apps/${p}`));
    const keys = (k: string[]) => ({ "ForAllValues:StringLike": { "dynamodb:LeadingKeys": k }, Null: { "dynamodb:LeadingKeys": "false" } });
    const profile = at("bedrock", "inference-profile/eu.anthropic.claude-haiku-5-5");
    const all = statementsOf(roleOf(writer()));
    const secrets = all.filter((s) => actionsOf(s).some((a) => a.startsWith("secretsmanager:")));
    expect(all.filter((s) => !secrets.includes(s)).map((s) => [s.Effect, s.Action, s.Resource, s.Condition])).toEqual([
      ["Allow", ["sqs:ReceiveMessage", "sqs:ChangeMessageVisibility", "sqs:GetQueueUrl", "sqs:DeleteMessage", "sqs:GetQueueAttributes"], arnOf(queue()), undefined],
      ["Allow", "execute-api:Invoke", at("execute-api", "abc123def4/*/POST/query"), undefined],
      ["Allow", "dynamodb:GetItem", at("dynamodb", `table/${PROJECT_ENV.registryTableName}`), undefined],
      ["Allow", "dynamodb:GetItem", table, keys(["memberzone#*", "apptransfer#index", "devagentspend#*", "devagentspendday#*"])],
      ["Allow", "dynamodb:UpdateItem", table, keys(["llmspend#*", "devagentspend#*", "devagentspendday#*"])],
      ["Allow", "lambda:InvokeFunction", at("lambda", "function:AutoStack-mailbox"), undefined],
      ["Allow", "bedrock:InvokeModel", profile, undefined],
      ["Allow", "bedrock:InvokeModel", expect.arrayContaining([`arn:aws:bedrock:${REGION}::foundation-model/anthropic.claude-haiku-5-5`]), { StringLike: { "bedrock:InferenceProfileArn": [profile] } }],
      ["Allow", "s3:GetObject", "arn:aws:s3:::shared-bucket/p-files/*/fiches/*", undefined],
      ["Allow", ["s3:PutObject", "s3:DeleteObject"], "arn:aws:s3:::shared-bucket/p-files/_mailout/*", undefined],
      ["Allow", "ssm:GetParameter", params, undefined],
      ["Allow", "kms:Decrypt", "*", { StringEquals: { "kms:ViaService": `ssm.${REGION}.amazonaws.com`, "kms:EncryptionContext:PARAMETER_ARN": params } }],
      ["Allow", "sqs:SendMessage", QUEUE.arn, undefined],
    ]);
    expect(secrets.map((s) => [actionsOf(s).sort(), JSON.stringify(s.Resource)])).toEqual([[["secretsmanager:DescribeSecret", "secretsmanager:GetSecretValue"], expect.stringMatching(/capabilitySecretArn/i)]]);
    const models = all.filter((s) => s.Action === "bedrock:InvokeModel").flatMap((s) => [].concat(s.Resource)) as string[];
    for (const m of models) expect(m).toMatch(/^arn:aws:bedrock:eu-/); // nothing outside the EU
    expect(resources[roleOf(writer())].Properties.ManagedPolicyArns).toEqual([{ "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, ":iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"]] }]);
  });

  test("the main Lambda may post in the queue, nothing else, and its environment does not move", () => {
    const main = roleOf(handler()), seen = JSON.stringify(statementsOf(main, before));
    const added = statementsOf(main).filter((s) => !seen.includes(JSON.stringify(s)));
    expect(added).toEqual([{ Action: "sqs:SendMessage", Effect: "Allow", Resource: QUEUE.arn }, { Action: "sqs:SendMessage", Effect: "Allow", Resource: arnOf(queue()) }]);
    expect(statementsOf(main)).toHaveLength(statementsOf(main, before).length + 2);
    expect(resources[handler()].Properties).toEqual(before[handler()].Properties);
  });

  test("nobody else gains anything: every other role has today's statements, and the consumer sees neither queue", () => {
    for (const id of Object.keys(before).filter((r) => before[r].Type === "AWS::IAM::Role" && r !== roleOf(handler()))) expect([id, statementsOf(id)]).toEqual([id, statementsOf(id, before)]);
    expect(JSON.stringify(statementsOf(roleOf(consumer())))).not.toMatch(/Replies|bedrock|s3:|mailbox/);
    // Its dependencies aside: past the size of an inline policy, CDK puts the main role's last statements in a managed one, which the function waits for.
    const bare = (r: any) => JSON.stringify({ ...r, DependsOn: undefined });
    const changed = Object.keys(before).filter((id) => bare(before[id]) !== bare(resources[id]));
    expect(changed.map((id) => before[id].Type)).toEqual(["AWS::IAM::Policy"]);
  });

  test("a failure caught within a turn is counted from the writer's own lines, and a mailbox that is silent is not", () => {
    const filters = Object.keys(resources).filter((id) => resources[id].Type === "AWS::Logs::MetricFilter" && !before[id]);
    expect(filters).toHaveLength(1);
    expect(resources[filters[0]!].Properties).toEqual({
      LogGroupName: { Ref: resources[writer()].Properties.LoggingConfig.LogGroup.Ref },
      FilterPattern: REPLIES_FAILED_PATTERN,
      MetricTransformations: [{ MetricNamespace: "Dilaya/Mail", MetricName: "RepliesFailed", MetricValue: "1", DefaultValue: 0 }],
    });
    expect(REPLIES_FAILED_PATTERN).toBe('{ ($.type = "automation_reply" && $.outcome = "error*") || $.type = "automation_reply_charge_failed" || $.type = "ai_spend_failed" || $.type = "ai_dayspend_failed" || $.type = "mail_ai_spend_failed" || $.type = "credits_gate_unreadable" }');
  });

  test("five alarms, all with an action: failed on our side, set aside, crashed, slow, not read in time", () => {
    const added = Object.keys(resources).filter((id) => id.startsWith("Replies") && resources[id].Type === "AWS::CloudWatch::Alarm").map((id) => resources[id].Properties);
    expect(added.map((a) => `${a.Namespace} ${a.MetricName} >= ${a.Threshold} x${a.EvaluationPeriods}`).sort()).toEqual([
      "AWS/Lambda Duration >= 216000 x3", "AWS/Lambda Errors >= 1 x1", "AWS/SQS ApproximateAgeOfOldestMessage >= 600 x1", "AWS/SQS ApproximateNumberOfMessagesVisible >= 1 x1", "Dilaya/Mail RepliesFailed >= 1 x1",
    ]);
    for (const a of added) expect([a.AlarmActions?.length, a.OKActions?.length, a.TreatMissingData, a.ComparisonOperator]).toEqual([1, 1, "notBreaching", "GreaterThanOrEqualToThreshold"]);
    const on = (metric: string) => added.find((a) => a.MetricName === metric)!.Dimensions[0].Value["Fn::GetAtt"];
    expect([on("ApproximateNumberOfMessagesVisible"), on("ApproximateAgeOfOldestMessage")]).toEqual([[dlq(), "QueueName"], [queue(), "QueueName"]]);
  });

  test("the model's rollback switch reaches it as it reaches the connector", () => {
    const r = synth({ ...ON, root: root.replies, env: { appLlmProvider: "openai" } }).t.toJSON().Resources as Record<string, any>;
    const providers = Object.values(r).filter((x) => x.Type === "AWS::Lambda::Function" && x.Properties.Environment?.Variables?.APP_LLM_PROVIDER === "openai").map((x) => x.Properties.Handler);
    expect(providers).toContain("replies-handler.handler");
    expect(providers).toHaveLength(2);
  });
});

test("the name the connector derives", () => expect(`arn:aws:sqs:${REGION}:${ACCOUNT}:${repliesQueueName("AutoStack")}`).toBe(queueArn));
