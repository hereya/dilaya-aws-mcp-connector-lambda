// App addresses on a SECONDARY pod (lib/stack/inbound-mail.ts): the pod receives in its OWN region, on its own domain
// in-<region prefix>.<content domain> of the consumed content zone — never through the primary's region.
import * as cdk from "aws-cdk-lib/core";
import { Template } from "aws-cdk-lib/assertions";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { DilayaConnectorLambdaStack } from "../lib/dilaya-aws-mcp-connector-lambda-stack";
import { inboundMailBucketName, inboundMailLabel } from "../lib/stack/inbound-mail";

const KVS = "arn:aws:cloudfront::123456789012:key-value-store/0b1c2d3e-aaaa-bbbb-cccc-1234567890ab";
const CA = {
  customDomain: "app.dilaya.eu",
  wildcardCertificateArn: "arn:aws:acm:ca-central-1:123456789012:certificate/x",
  originDomain: "app-ca.dilaya.eu",
  skipGlobalResources: "true",
  appContentDomain: "dilaya-apps.eu",
  appContentZoneId: "ZAPP",
  appContentHostKvsArn: KVS,
  appContentOriginSecret: "0123456789abcdef0123456789abcdef",
};
const DOMAIN = "in-ca.dilaya-apps.eu";

let root: string;
const saved = { ...process.env };
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "connector-inbound-secondary-"));
  fs.mkdirSync(path.join(root, "dist"), { recursive: true });
  fs.writeFileSync(path.join(root, "dist", "handler.js"), "exports.handler=async()=>({});");
});
afterAll(() => {
  process.env = saved;
  fs.rmSync(root, { recursive: true, force: true });
});

function synth(env: Record<string, string>): Template {
  process.env = { ...saved, hereyaProjectRootDir: root, oauthServerUrl: "https://dilaya.eu/oauth/connect", hereyaProjectEnv: "{}" };
  Object.assign(process.env, env);
  const stack = new DilayaConnectorLambdaStack(new cdk.App(), "Consumer", { env: { account: "123456789012", region: "ca-central-1" } });
  return Template.fromStack(stack);
}
const records = (t: Template): any[] => (Object.values(t.findResources("AWS::Route53::RecordSet")) as any[]).map((r) => r.Properties);

describe("inboundMail on a secondary pod (consumer of the primary's content zone)", () => {
  let t: Template;
  beforeAll(() => {
    t = synth({ ...CA, inboundMail: "true" });
  });

  test("its own domain identity in-ca.<content domain>, never the primary's in.<content domain>", () => {
    t.hasResourceProperties("AWS::SES::EmailIdentity", { EmailIdentity: DOMAIN });
    expect(JSON.stringify(t.toJSON())).not.toContain('"in.dilaya-apps.eu');
  });

  test("MX → the SES inbound endpoint of ITS region, and 3 DKIM CNAMEs, all in the consumed zone", () => {
    const rs = records(t);
    const mx = rs.filter((r) => r.Type === "MX");
    expect(mx).toEqual([expect.objectContaining({ Name: `${DOMAIN}.`, HostedZoneId: "ZAPP", ResourceRecords: ["10 inbound-smtp.ca-central-1.amazonaws.com"] })]);
    const cnames = rs.filter((r) => r.Type === "CNAME");
    expect(cnames).toHaveLength(3);
    for (const c of cnames) expect(c.HostedZoneId).toBe("ZAPP");
    // Only the inbound records: no app-content edge record on a consumer pod.
    expect(rs.filter((r) => r.HostedZoneId === "ZAPP")).toHaveLength(4);
  });

  test("bucket, rule set and activation live in this stack (its region); the rule invokes THIS pod's connector", () => {
    t.hasResourceProperties("AWS::S3::Bucket", { BucketName: inboundMailBucketName("Consumer") });
    t.resourceCountIs("AWS::SES::ReceiptRuleSet", 1);
    const rule = (Object.values(t.findResources("AWS::SES::ReceiptRule"))[0] as any).Properties.Rule;
    expect(rule.Recipients).toEqual([DOMAIN]);
    expect(rule.Actions[0].S3Action.ObjectKeyPrefix).toBe("raw/");
    expect(rule.Actions[1].LambdaAction.InvocationType).toBe("Event");
  });

  test("off by default on a secondary pod: nothing created", () => {
    const off = synth({ ...CA });
    off.resourceCountIs("AWS::SES::EmailIdentity", 0);
    off.resourceCountIs("AWS::SES::ReceiptRuleSet", 0);
    expect(records(off).filter((r) => r.Type === "MX")).toHaveLength(0);
  });
});

describe("inboundMailLabel", () => {
  test("primary = in; secondary = in-<region prefix>; an unresolved or odd region is refused", () => {
    expect(inboundMailLabel("eu-west-1", false)).toBe("in");
    expect(inboundMailLabel("ca-central-1", true)).toBe("in-ca");
    expect(() => inboundMailLabel("${Token[AWS.Region.1]}", true)).toThrow(/concrete region/);
  });

  test("a secondary pod without the consumed zone is refused at synth", () => {
    expect(() => synth({ customDomain: CA.customDomain, wildcardCertificateArn: CA.wildcardCertificateArn, originDomain: CA.originDomain, skipGlobalResources: "true", inboundMail: "true" })).toThrow(/app-content domain/);
  });
});
