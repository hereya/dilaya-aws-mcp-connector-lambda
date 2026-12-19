import * as cdk from "aws-cdk-lib/core";
import { Template } from "aws-cdk-lib/assertions";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { DilayaConnectorLambdaStack } from "../lib/dilaya-aws-mcp-connector-lambda-stack";

// t_aca40025dada (07/12): a per-app backend sends an alert (push.send) to its members
// console devices through the connector, which holds the VAPID key and the subscriptions.
describe("app pushes go through the connector", () => {
  let tmpRoot: string;
  const saved = { ...process.env };
  let template: Template;

  beforeAll(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "connector-push-"));
    fs.mkdirSync(path.join(tmpRoot, "dist"), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, "dist", "handler.js"), "exports.handler=async()=>({});");
    process.env.hereyaProjectRootDir = tmpRoot;
    process.env.oauthServerUrl = "https://dilaya.eu/oauth/connect";
    process.env.hereyaProjectEnv = "{}";
    delete process.env.customDomain;
    delete process.env.organizationId;
    const app = new cdk.App();
    const stack = new DilayaConnectorLambdaStack(app, "TestStack", {
      env: { account: "123456789012", region: "eu-west-1" },
    });
    template = Template.fromStack(stack);
  });

  afterAll(() => {
    process.env = saved;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("exposes the capability-authenticated push gateway route", () => {
    const routes = template.findResources("AWS::ApiGatewayV2::Route");
    const keys = Object.values(routes).map((r) => r.Properties.RouteKey);
    expect(keys).toContain("ANY /o/{orgId}/{app}/push/{proxy+}");
  });

  it("exposes the capability-authenticated agenda gateway route (Agenda Dilaya PR 6)", () => {
    const routes = template.findResources("AWS::ApiGatewayV2::Route");
    const keys = Object.values(routes).map((r) => r.Properties.RouteKey);
    expect(keys).toContain("ANY /o/{orgId}/{app}/agenda/{proxy+}");
  });

  it("exposes the capability-authenticated member-mails gateway route, with no authorizer, apart from the mail one", () => {
    const routes = Object.values(template.findResources("AWS::ApiGatewayV2::Route"));
    const keys = routes.map((r) => r.Properties.RouteKey);
    expect(keys).toContain("ANY /o/{orgId}/{app}/mail/{proxy+}");
    const route = routes.find((r) => r.Properties.RouteKey === "ANY /o/{orgId}/{app}/member-mails/{proxy+}");
    expect(route?.Properties.AuthorizationType).toBe("NONE");
    expect(route?.Properties.AuthorizerId).toBeUndefined();
  });

  it("exposes the WhatsApp webhook route, with no authorizer: Meta carries no token, the connector checks its signature", () => {
    const routes = Object.values(template.findResources("AWS::ApiGatewayV2::Route"));
    const key = "ANY /o/{orgId}/{app}/whatsapp/{proxy+}";
    const route = routes.filter((r) => r.Properties.RouteKey === key);
    expect(route).toHaveLength(1);
    expect(route[0].Properties.AuthorizationType).toBe("NONE");
    expect(route[0].Properties.AuthorizerId).toBeUndefined();
    // the integration of its siblings (the connector)
    const push = routes.find((r) => r.Properties.RouteKey === "ANY /o/{orgId}/{app}/push/{proxy+}");
    expect(push).toBeDefined();
    expect(route[0].Properties.Target).toEqual(push?.Properties.Target);
  });
});
