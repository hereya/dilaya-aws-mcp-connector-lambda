import * as cdk from "aws-cdk-lib/core";
import { Template } from "aws-cdk-lib/assertions";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { DilayaConnectorLambdaStack } from "../lib/dilaya-aws-mcp-connector-lambda-stack";

// Failed tool calls of the integrated agent (lib/stack/dev-agent-tool-alarms.ts): metric filters on the
// worker's log group and ONE alarm on the total — only with the worker on.
const PROJECT_ENV = { registryTableName: "registry", dataApiUrl: "https://data.example" };

let root: string;
const saved = { ...process.env };
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "connector-devagent-tools-"));
  fs.mkdirSync(path.join(root, "dist"), { recursive: true });
  fs.writeFileSync(path.join(root, "dist", "handler.js"), "exports.handler=async()=>({});");
});
afterAll(() => {
  process.env = saved;
  fs.rmSync(root, { recursive: true, force: true });
});

function synth(env: Record<string, string>): Template {
  process.env = { ...saved, hereyaProjectRootDir: root, oauthServerUrl: "https://example.eu/oauth/connect", hereyaProjectEnv: JSON.stringify(PROJECT_ENV) };
  delete process.env.devAgentWorker;
  delete process.env.devAgentAlarmQuietOrgs;
  Object.assign(process.env, env);
  return Template.fromStack(new DilayaConnectorLambdaStack(new cdk.App(), "DevAgentToolsStack", { env: { account: "123456789012", region: "eu-west-1" } }));
}

const filters = (t: Template): any[] => Object.values(t.findResources("AWS::Logs::MetricFilter")) as any[];
const byName = (t: Template, n: string): any => filters(t).find((f) => f.Properties.MetricTransformations[0].MetricName === n)?.Properties;

it("worker off → no filter, no alarm", () => {
  const t = synth({});
  for (const n of ["DevAgentToolFailures", "DevAgentToolFailuresTotal", "DevAgentRepeatFailures"]) expect(byName(t, n)).toBeUndefined();
  expect(Object.keys(t.findResources("AWS::CloudWatch::Alarm")).filter((id) => id.startsWith("DevAgentTool"))).toEqual([]);
});

describe("worker on", () => {
  let t: Template;
  beforeAll(() => {
    t = synth({ devAgentWorker: "true" });
  });

  it("counts devagent_tool lines on the worker's log group, per Tool/Code and in total, and repeats per Tool/Code", () => {
    const logGroup = Object.keys(t.findResources("AWS::Logs::LogGroup")).find((id) => id.startsWith("DevAgentWorkerLogs"))!;
    const per = byName(t, "DevAgentToolFailures");
    expect(per.FilterPattern).toBe('{ $.type = "devagent_tool" }');
    expect(per.LogGroupName).toEqual({ Ref: logGroup });
    expect(per.MetricTransformations[0].Dimensions).toEqual([{ Key: "Tool", Value: "$.tool" }, { Key: "Code", Value: "$.code" }]);
    expect(per.MetricTransformations[0].DefaultValue).toBeUndefined(); // refused by CloudWatch with dimensions
    const total = byName(t, "DevAgentToolFailuresTotal");
    expect(total.FilterPattern).toBe('{ $.type = "devagent_tool" }');
    expect(total.LogGroupName).toEqual({ Ref: logGroup });
    expect(total.MetricTransformations[0].Dimensions).toBeUndefined();
    const rep = byName(t, "DevAgentRepeatFailures");
    expect(rep.FilterPattern).toBe('{ $.type = "devagent_repeat_failure" }');
    expect(rep.MetricTransformations[0].Dimensions).toEqual([{ Key: "Tool", Value: "$.tool" }, { Key: "Code", Value: "$.code" }]);
  });

  it("leaves the quiet organizations out of the total that rings, and only there", () => {
    const [a, b] = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
    const q = synth({ devAgentWorker: "true", devAgentAlarmQuietOrgs: `${a}, ${b}` });
    expect(byName(q, "DevAgentToolFailuresTotal").FilterPattern).toBe(`{ ($.type = "devagent_tool") && ($.org != "${a}") && ($.org != "${b}") }`);
    expect(byName(q, "DevAgentToolFailures").FilterPattern).toBe('{ $.type = "devagent_tool" }');
    expect(byName(q, "DevAgentRepeatFailures").FilterPattern).toBe('{ $.type = "devagent_repeat_failure" }');
  });

  it("refuses a list that would silence everyone, hold a typo, or not fit in a pattern", () => {
    const many = Array.from({ length: 11 }, (_, i) => `11111111-1111-4111-8111-1111111111${10 + i}`).join(",");
    for (const bad of ["*", "not-an-id", many]) expect(() => synth({ devAgentWorker: "true", devAgentAlarmQuietOrgs: bad })).toThrow(/devAgentAlarmQuietOrgs/);
  });

  it("alarms when the total reaches 20 in one hour", () => {
    t.hasResourceProperties("AWS::CloudWatch::Alarm", {
      MetricName: "DevAgentToolFailuresTotal",
      Namespace: "Dilaya/DevAgent",
      Period: 3600,
      Statistic: "Sum",
      Threshold: 20,
      ComparisonOperator: "GreaterThanOrEqualToThreshold",
      TreatMissingData: "notBreaching",
    });
  });

  it("reaches the same alert topic as the worker's other alarms (Telegram relay configured)", () => {
    const relayed = synth({ devAgentWorker: "true", telegramBotTokenParam: "/x/token", telegramChatId: "1" });
    const alarms = relayed.findResources("AWS::CloudWatch::Alarm") as Record<string, any>;
    const mine = Object.entries(alarms).find(([id]) => id.startsWith("DevAgentToolFailuresAlarm"))![1];
    const dlq = Object.entries(alarms).find(([id]) => id.startsWith("DevAgentDlqDepthAlarm"))![1];
    expect(mine.Properties.AlarmActions).toHaveLength(1);
    expect(mine.Properties.AlarmActions).toEqual(dlq.Properties.AlarmActions);
  });
});
