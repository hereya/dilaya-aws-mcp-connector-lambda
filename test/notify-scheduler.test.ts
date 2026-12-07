import * as cdk from "aws-cdk-lib/core";
import { Match, Template } from "aws-cdk-lib/assertions";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { DilayaConnectorLambdaStack } from "../lib/dilaya-aws-mcp-connector-lambda-stack";
import { notifyRoleName } from "../lib/stack/notify-scheduler";

// Scheduled notifications: one at() schedule per notification, in a dedicated group, invoking the connector itself.
describe("the notification scheduler", () => {
  let tmpRoot: string;
  const saved = { ...process.env };
  let template: Template;

  beforeAll(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "connector-notify-"));
    fs.mkdirSync(path.join(tmpRoot, "dist"), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, "dist", "handler.js"), "exports.handler=async()=>({});");
    process.env.hereyaProjectRootDir = tmpRoot;
    process.env.oauthServerUrl = "https://dilaya.eu/oauth/connect";
    process.env.hereyaProjectEnv = "{}";
    delete process.env.customDomain;
    delete process.env.organizationId;
    const app = new cdk.App();
    const stack = new DilayaConnectorLambdaStack(app, "TestStack", { env: { account: "123456789012", region: "eu-west-1" } });
    template = Template.fromStack(stack);
  });
  afterAll(() => {
    process.env = saved;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("a dedicated schedule group", () => {
    template.hasResourceProperties("AWS::Scheduler::ScheduleGroup", { Name: "TestStack-notify" });
  });

  test("the names the connector derives: the cron group says the stack, the role is <stack>-notify-<region>", () => {
    template.hasResourceProperties("AWS::Scheduler::ScheduleGroup", { Name: "TestStack-app-crons" });
    template.hasResourceProperties("AWS::IAM::Role", { RoleName: "TestStack-notify-eu-west-1" });
    // prod-length stack name, longest region: still within the IAM limit of 64.
    expect(notifyRoleName("p-" + "e".repeat(36), "ap-southeast-4").length).toBeLessThanOrEqual(64);
    expect(() => notifyRoleName("x".repeat(60), "eu-west-1")).toThrow();
  });

  test("Scheduler's role may invoke the connector function only", () => {
    const roles = template.findResources("AWS::IAM::Role", { Properties: { Description: Match.stringLikeRegexp("scheduled notifications") } });
    expect(Object.keys(roles)).toHaveLength(1);
    const policies = Object.values(template.findResources("AWS::IAM::Policy")) as any[];
    const mine = policies.filter((p) => JSON.stringify(p.Properties.Roles).includes(Object.keys(roles)[0]!));
    const stmts = mine.flatMap((p) => p.Properties.PolicyDocument.Statement);
    expect(stmts.map((s: any) => s.Action)).toEqual(["lambda:InvokeFunction"]);
  });

  test("the connector manages schedules in that group only, and passes only that role to Scheduler", () => {
    const json = JSON.stringify(template.toJSON());
    expect(json).toContain("schedule/TestStack-notify/*");
    const policies = Object.values(template.findResources("AWS::IAM::Policy")) as any[];
    const stmts = policies.flatMap((p) => p.Properties.PolicyDocument.Statement) as any[];
    const pass = stmts.filter((s) => s.Action === "iam:PassRole" && JSON.stringify(s.Resource).includes("NotifyInvokeRole"));
    expect(pass).toHaveLength(1);
    expect(pass[0].Condition).toEqual({ StringEquals: { "iam:PassedToService": "scheduler.amazonaws.com" } });
  });
});
