// App addresses (lib/stack/inbound-mail.ts): SES receiving on in.<appContentDomain> — inert unless inboundMail=true.
import { Match, Template } from "aws-cdk-lib/assertions";
import { APP_CONTENT_DOMAIN, APP_CONTENT_ZONE_ID, buildAppContentTemplate, useAppContentEnv } from "./host-routing/helpers";
import { inboundMailBucketName, INBOUND_MAIL_RETENTION_DAYS } from "../lib/stack/inbound-mail";

const DOMAIN = `in.${APP_CONTENT_DOMAIN}`;

function handlerId(t: Template): string {
  const [id] = Object.entries(t.findResources("AWS::Lambda::Function")).find(
    ([, r]: [string, any]) => !!r.Properties?.Environment?.Variables?.COGNITO_TRIGGER_LAMBDA_ARNS
  )!;
  return id;
}

describe("app addresses (inbound mail)", () => {
  useAppContentEnv();

  describe("off by default", () => {
    let t: Template;
    beforeAll(() => {
      delete process.env.inboundMail;
      t = buildAppContentTemplate();
    });
    test("no SES identity, rule set, MX or inbound bucket", () => {
      t.resourceCountIs("AWS::SES::EmailIdentity", 0);
      t.resourceCountIs("AWS::SES::ReceiptRuleSet", 0);
      t.resourceCountIs("AWS::SES::ReceiptRule", 0);
      expect(Object.values(t.findResources("AWS::Route53::RecordSet")).filter((r: any) => r.Properties.Type === "MX")).toHaveLength(0);
      expect(JSON.stringify(t.toJSON())).not.toContain("-mail-in");
    });
  });

  describe("inboundMail=true", () => {
    let t: Template;
    beforeAll(() => {
      process.env.inboundMail = "true";
      t = buildAppContentTemplate();
    });
    afterAll(() => {
      delete process.env.inboundMail;
    });

    test("the domain identity of in.<content domain>, DKIM CNAMEs in the content zone", () => {
      t.hasResourceProperties("AWS::SES::EmailIdentity", { EmailIdentity: DOMAIN });
      const cnames = Object.values(t.findResources("AWS::Route53::RecordSet")).filter(
        (r: any) => r.Properties.Type === "CNAME" && r.Properties.HostedZoneId === APP_CONTENT_ZONE_ID
      );
      expect(cnames).toHaveLength(3);
      // Fully qualified (trailing dot): SES's record name already ends in the zone — never the zone appended a second time.
      for (const r of cnames as any[]) {
        const name = JSON.stringify(r.Properties.Name);
        expect(name).not.toContain(`${APP_CONTENT_DOMAIN}.${APP_CONTENT_DOMAIN}`);
        expect(name).not.toContain(`\".${APP_CONTENT_DOMAIN}`);
        expect(name).toMatch(/\.\"\]\]\}$/);
      }
    });

    test("the MX: in.<content domain> → SES inbound endpoint of the region, priority 10", () => {
      t.hasResourceProperties("AWS::Route53::RecordSet", {
        Type: "MX",
        Name: `${DOMAIN}.`,
        HostedZoneId: APP_CONTENT_ZONE_ID,
        ResourceRecords: ["10 inbound-smtp.eu-west-1.amazonaws.com"],
      });
    });

    test("the bucket: derived name, encrypted, private, TLS only, expires raw mail", () => {
      t.hasResourceProperties("AWS::S3::Bucket", {
        BucketName: inboundMailBucketName("HostRoutingStack"),
        BucketEncryption: { ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" } }] },
        PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
        LifecycleConfiguration: { Rules: [Match.objectLike({ ExpirationInDays: INBOUND_MAIL_RETENTION_DAYS, Status: "Enabled" })] },
      });
      expect(inboundMailBucketName("HostRoutingStack")).toBe("hostroutingstack-mail-in");
    });

    test("one rule: exact domain, scan on, S3 then the connector (async)", () => {
      t.resourceCountIs("AWS::SES::ReceiptRule", 1);
      const rule = Object.values(t.findResources("AWS::SES::ReceiptRule"))[0] as any;
      const r = rule.Properties.Rule;
      expect(r.Recipients).toEqual([DOMAIN]);
      expect(r.ScanEnabled).toBe(true);
      expect(r.Actions).toHaveLength(2);
      expect(r.Actions[0].S3Action.ObjectKeyPrefix).toBe("raw/");
      expect(r.Actions[1].LambdaAction.InvocationType).toBe("Event");
      expect(JSON.stringify(r.Actions[1].LambdaAction.FunctionArn)).toContain(handlerId(t));
    });

    test("SES may invoke the connector (this account only) and write raw/* (this account only)", () => {
      t.hasResourceProperties("AWS::Lambda::Permission", {
        Principal: "ses.amazonaws.com",
        SourceAccount: { Ref: "AWS::AccountId" },
        FunctionName: Match.objectLike({ "Fn::GetAtt": [handlerId(t), "Arn"] }),
      });
      const policy = Object.values(t.findResources("AWS::S3::BucketPolicy"))
        .map((p: any) => p.Properties.PolicyDocument.Statement)
        .flat()
        .find((s: any) => s.Principal?.Service === "ses.amazonaws.com");
      expect(policy.Action).toBe("s3:PutObject");
      expect(policy.Condition).toEqual({ StringEquals: { "aws:SourceAccount": { Ref: "AWS::AccountId" } } });
    });

    test("the rule set is activated by a custom resource (and deactivated on delete)", () => {
      const cr = Object.values(t.findResources("Custom::AWS")).find((r: any) =>
        JSON.stringify(r.Properties.Create ?? "").includes("setActiveReceiptRuleSet")
      ) as any;
      expect(cr).toBeDefined();
      expect(JSON.stringify(cr.Properties.Delete)).toContain("setActiveReceiptRuleSet");
    });

    test("the connector gains s3:GetObject on raw/* of that bucket only, and no env var", () => {
      // The connector role overflows into managed policies: look in both kinds.
      const statements = [...Object.values(t.findResources("AWS::IAM::Policy")), ...Object.values(t.findResources("AWS::IAM::ManagedPolicy"))]
        .flatMap((p: any) => p.Properties.PolicyDocument.Statement)
        .filter((s: any) => s.Action === "s3:GetObject" && JSON.stringify(s.Resource).includes("InboundMailBucket"));
      expect(statements).toHaveLength(1);
      expect(JSON.stringify(statements[0].Resource)).toContain("/raw/*");
      const env = (t.toJSON().Resources[handlerId(t)] as any).Properties.Environment.Variables;
      expect(JSON.stringify(env)).not.toMatch(/mail-in|InboundMail/);
    });
  });
});

describe("app addresses without the content domain", () => {
  test("inboundMail=true is refused at synth", () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { createInboundMail } = require("../lib/stack/inbound-mail");
    const saved = process.env.inboundMail;
    process.env.inboundMail = "true";
    try {
      expect(() => createInboundMail({} as any, { appContentDomain: undefined } as any)).toThrow(/appContentDomain/);
    } finally {
      if (saved === undefined) delete process.env.inboundMail;
      else process.env.inboundMail = saved;
    }
  });
});
