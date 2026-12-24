import * as cdk from "aws-cdk-lib/core";
import { Template } from "aws-cdk-lib/assertions";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { DilayaConnectorLambdaStack } from "../lib/dilaya-aws-mcp-connector-lambda-stack";
import { kitFunctionCode } from "../lib/stack/app-ui-kit";

// The App UI origin's shared live « kit/1 » channel (lib/stack/app-ui-kit.ts).
const APP_CONTENT = {
  customDomain: "app.example.eu",
  customDomainZone: "example.eu",
  wildcardCertificateArn: "arn:aws:acm:eu-west-1:123456789012:certificate/1111-2222",
  appContentDomain: "example-apps.eu",
  appContentZoneId: "ZAPPCONTENT123",
  appContentCertArn: "arn:aws:acm:us-east-1:123456789012:certificate/3333-4444",
};
const KEYS = ["appUiFrame", "appUiDomain", "appUiZoneId", "appUiCertArn", "appUiConsoleOrigin"];

let root: string;
const saved = { ...process.env };
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "connector-appui-kit-"));
  fs.mkdirSync(path.join(root, "dist"), { recursive: true });
  fs.writeFileSync(path.join(root, "dist", "handler.js"), "exports.handler=async()=>({});");
});
afterAll(() => {
  process.env = saved;
  fs.rmSync(root, { recursive: true, force: true });
});

function synth(env: Record<string, string>): Template {
  process.env = {
    ...saved,
    hereyaProjectRootDir: root,
    oauthServerUrl: "https://example.eu/oauth/connect",
    hereyaProjectEnv: JSON.stringify({ registryTableName: "registry", dataApiUrl: "https://data.example", bucketName: "files-bucket" }),
  };
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, env);
  const stack = new DilayaConnectorLambdaStack(new cdk.App(), "AppUiKitStack", { env: { account: "123456789012", region: "eu-west-1" } });
  return Template.fromStack(stack);
}

const handler = (t: Template): any =>
  (Object.values(t.findResources("AWS::Lambda::Function")) as any[]).find(
    (f) => f.Properties.Environment?.Variables?.COGNITO_TRIGGER_LAMBDA_ARNS !== undefined
  );
const uiDistribution = (t: Template): [string, any] =>
  Object.entries(t.findResources("AWS::CloudFront::Distribution")).find(([id]) => id.startsWith("AppUiDistribution"))!;

describe("kit function code", () => {
  // eslint-disable-next-line no-new-func
  const fn = new Function(`${kitFunctionCode()}; return handler;`)();
  const run = (uri: string) => fn({ request: { uri } });

  it("rewrites the two kit files of any bundle to one shared key", () => {
    expect(run("/org1/app1/abc123/kit/1/dilaya.css")).toEqual({ uri: "/_kit/1/dilaya.css" });
    expect(run("/org2/app9/def456/kit/1/dilaya.js")).toEqual({ uri: "/_kit/1/dilaya.js" });
  });

  it("rewrites the records' shared screens the same way", () => {
    for (const f of ["fiche.css", "fiche-common.js", "fiche-form.js", "fiche-sheet.js", "fiche-list.js", "fiche-lists.js", "fiche-home.js"]) {
      expect(run(`/org1/app1/abc123/kit/1/${f}`)).toEqual({ uri: `/_kit/1/${f}` });
    }
  });

  it("answers 404 for any other file or shape", () => {
    for (const bad of [
      "/o/a/h/kit/1/other.js", "/o/a/h/kit/1/fiche.js", "/o/a/h/kit/1/fiche-.js", "/o/a/h/kit/1/fiche-a.css", "/o/a/h/kit/1/fiche-a/b.js", "/o/a/h/kit/1/xfiche.css", "/o/a/h/kit/1/dilaya.css.map", "/o/a/h/kit/1/dilaya.cssx", "/o/a/h/kit/1/",
      "/o/a/kit/1/dilaya.css", "/o/a/h/x/kit/1/dilaya.css", "/o/a/h/kit/2/dilaya.css", "/o/a/h/kit/1/sub/dilaya.js",
    ]) expect(run(bad).statusCode).toBe(404);
  });

  it("runs the default behaviour's guard first: traversal and encoded separators → 400", () => {
    for (const bad of ["/o/a/../kit/1/dilaya.css", "/o/a/h/kit/1/..%2fdilaya.css", "/o//h/kit/1/dilaya.css", "/o/a/h/kit/1/%2E%2E", "/o\\a/h/kit/1/dilaya.js"]) {
      expect(run(bad).statusCode).toBe(400);
    }
  });
});

describe("kit channel, off (appUiFrame absent)", () => {
  it("adds nothing: no env var, no output, no invalidation grant", () => {
    const t = synth(APP_CONTENT);
    expect(handler(t).Properties.Environment.Variables.APP_UI_DIST_ID).toBeUndefined();
    expect(t.findOutputs("AppUiDistributionId")).toEqual({});
    expect(JSON.stringify(t.findResources("AWS::IAM::Policy"))).not.toContain("cloudfront:CreateInvalidation");
  });
});

describe("kit channel, on", () => {
  let t: Template;
  beforeAll(() => {
    t = synth({ ...APP_CONTENT, appUiFrame: "true" });
  });

  it("adds ONE behaviour /*/kit/1/* before the default: same origin, headers, methods; the rewrite function", () => {
    const [, d] = uiDistribution(t);
    const cfg = d.Properties.DistributionConfig;
    expect(cfg.Origins).toHaveLength(1);
    expect(cfg.CacheBehaviors).toHaveLength(1);
    const b = cfg.CacheBehaviors[0];
    expect(b.PathPattern).toBe("/*/kit/1/*");
    expect(b.TargetOriginId).toBe(cfg.DefaultCacheBehavior.TargetOriginId);
    expect(b.ResponseHeadersPolicyId).toEqual(cfg.DefaultCacheBehavior.ResponseHeadersPolicyId);
    expect(b.AllowedMethods).toEqual(["GET", "HEAD"]);
    expect(b.ViewerProtocolPolicy).toBe("redirect-to-https");
    expect(JSON.stringify(b.CachePolicyId)).toContain("AppUiKitCachePolicy");
    expect(b.FunctionAssociations).toHaveLength(1);
    expect(b.FunctionAssociations[0].EventType).toBe("viewer-request");
    expect(JSON.stringify(b.FunctionAssociations[0].FunctionARN)).toContain("AppUiKitRewrite");
    const fn = Object.entries(t.findResources("AWS::CloudFront::Function")).find(([id]) => id.startsWith("AppUiKitRewrite"))!;
    expect((fn[1] as any).Properties.FunctionCode).toBe(kitFunctionCode());
  });

  it("caches per origin Cache-Control: min 0, default 1 day, max 1 year, nothing from the viewer in the key", () => {
    const cp = Object.entries(t.findResources("AWS::CloudFront::CachePolicy")).find(([id]) => id.startsWith("AppUiKitCachePolicy"))!;
    const c = (cp[1] as any).Properties.CachePolicyConfig;
    expect([c.MinTTL, c.DefaultTTL, c.MaxTTL]).toEqual([0, 86400, 31536000]);
    const k = c.ParametersInCacheKeyAndForwardedToOrigin;
    expect([k.CookiesConfig.CookieBehavior, k.QueryStringsConfig.QueryStringBehavior, k.HeadersConfig.HeaderBehavior]).toEqual(["none", "none", "none"]);
  });

  it("lets the connector invalidate THIS distribution only", () => {
    const [uiId] = uiDistribution(t);
    const role = JSON.stringify(handler(t).Properties.Role);
    const stmts = (Object.values(t.findResources("AWS::IAM::Policy")) as any[])
      .filter((p) => JSON.stringify(p.Properties.Roles).includes(JSON.parse(role)["Fn::GetAtt"][0]))
      .flatMap((p) => p.Properties.PolicyDocument.Statement);
    const inv = stmts.filter((s) => JSON.stringify(s.Action).includes("cloudfront:CreateInvalidation"));
    expect(inv).toHaveLength(1);
    expect(inv[0].Action).toBe("cloudfront:CreateInvalidation");
    expect(inv[0].Resource).toEqual({
      "Fn::Join": ["", ["arn:aws:cloudfront::123456789012:distribution/", { Ref: uiId }]],
    });
  });

  it("gives the connector APP_UI_DIST_ID and outputs AppUiDistributionId", () => {
    const [uiId] = uiDistribution(t);
    expect(handler(t).Properties.Environment.Variables.APP_UI_DIST_ID).toEqual({ Ref: uiId });
    expect(t.findOutputs("AppUiDistributionId").AppUiDistributionId.Value).toEqual({ Ref: uiId });
  });
});
