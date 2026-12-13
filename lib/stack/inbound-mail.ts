import * as cdk from "aws-cdk-lib/core";
import * as iam from "aws-cdk-lib/aws-iam";
import * as route53 from "aws-cdk-lib/aws-route53";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as ses from "aws-cdk-lib/aws-ses";
import * as actions from "aws-cdk-lib/aws-ses-actions";
import * as cr from "aws-cdk-lib/custom-resources";
import type { StackContext } from "./context";

/**
 * App addresses — INBOUND mail for apps, received by Amazon SES (opt-in: `inboundMail=true`).
 *
 *   <app>-<orgslug>[+<token>]@in.<appContentDomain>
 *     MX in.<appContentDomain> → inbound-smtp.<region>.amazonaws.com
 *     receipt rule (spam + virus scan) ─┬─ S3 action: the raw message → <bucket>/raw/<SES message id>
 *                                       └─ Lambda action (async): the connector, with the SES event (no content)
 *
 * The connector decides everything else (which app, whether that app accepts mail, threading, storage): an address
 * nobody enabled is dropped there, never bounced. The rule matches the exact domain only (no subdomain).
 *
 * NO connector env var (its environment is at its 4 KB budget, test/connector-env-size.test.ts). The names are
 * DERIVED, as for the mail Lambda (./mail-lambda.ts): the stack name is APP_CRON_GROUP_NAME minus "-app-crons", then
 *   bucket = "<stack, lower-cased>-mail-in"     (inboundMailBucketName below)
 *   domain = "<label>.<APP_CONTENT_DOMAIN>"    (inboundMailLabel below: "in" on the primary pod,
 *            "in-<first part of the region>" on a secondary pod, e.g. in-ca for ca-central-1)
 *
 * The domain identity is verified by Easy DKIM (three CNAMEs in the same zone); SES requires a verified domain to
 * receive. The MX makes `in.<appContentDomain>` an existing DNS name, so the `*.<appContentDomain>` wildcard no longer
 * answers it: `in` is not a valid app host anyway (app hosts are `<app>-<orgslug>`).
 *
 * Only one receipt rule set can be active per account and region: the custom resource activates this one on create
 * and deactivates on delete. Each pod receives in its OWN region (MX, identity, bucket, rule, connector): a secondary
 * pod that consumes the primary's edge (appContentHostKvsArn) gets its own domain in the same content zone — Route 53
 * is global, the records are distinct names, the primary's are never touched — so its orgs' mail never transits
 * through the primary's region.
 *
 * Last in the stack on purpose: new resources, one Lambda permission and ONE connector role statement appended.
 */
export const INBOUND_MAIL_LABEL = "in";

/** "in" on the primary pod; "in-<region prefix>" on a secondary pod (the connector derives the same, names.ts). */
export function inboundMailLabel(region: string, secondary: boolean): string {
  if (!secondary) return INBOUND_MAIL_LABEL;
  if (cdk.Token.isUnresolved(region) || !/^[a-z]{2}-[a-z]+-\d$/.test(region)) {
    throw new Error(`inboundMail on a secondary pod needs a concrete region (got ${region})`);
  }
  return `${INBOUND_MAIL_LABEL}-${region.split("-")[0]}`;
}
export const INBOUND_MAIL_PREFIX = "raw/";
/** Raw messages are kept this long (the connector keeps what it stored in the app). */
export const INBOUND_MAIL_RETENTION_DAYS = 30;

export function inboundMailBucketName(stackName: string): string {
  const name = `${stackName.toLowerCase()}-mail-in`;
  if (!cdk.Token.isUnresolved(name) && (name.length > 63 || !/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/.test(name))) {
    throw new Error(`inbound mail bucket name invalid: ${name}`);
  }
  return name;
}

export function inboundMailEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env["inboundMail"] === "true";
}

export function createInboundMail(stack: cdk.Stack, ctx: StackContext): void {
  if (!inboundMailEnabled()) return;
  const secondary = !!(ctx.appContentHostKvsArn && ctx.skipGlobalResources && ctx.appContentZoneId);
  if (!ctx.appContentDomain || (!secondary && (ctx.appContentHostKvsArn || ctx.skipGlobalResources || !ctx.appContentZone))) {
    throw new Error(
      "inboundMail=true needs the app-content domain: the primary pod's (appContentDomain + appContentZoneId) or, on a " +
        "secondary pod, the consumed one (appContentDomain + appContentZoneId + appContentHostKvsArn)"
    );
  }
  // A secondary pod has no zone object (consumer.ts only grants on its id): import it, attributes only, no lookup.
  const zone = secondary
    ? route53.HostedZone.fromHostedZoneAttributes(stack, "InboundMailZone", {
        hostedZoneId: ctx.appContentZoneId!,
        zoneName: ctx.appContentDomain,
      })
    : ctx.appContentZone;
  const domain = `${inboundMailLabel(stack.region, secondary)}.${ctx.appContentDomain}`;

  const identity = new ses.EmailIdentity(stack, "InboundMailIdentity", { identity: ses.Identity.domain(domain) });
  // r.name is a TOKEN that already ends in the zone (<token>._domainkey.in.<content domain>): without the trailing
  // dot, CDK cannot see it and appends the zone a second time (…in.<domain>.<domain>: DKIM never found).
  identity.dkimRecords.forEach((r, i) => {
    new route53.CnameRecord(stack, `InboundMailDkim${i + 1}`, { zone, recordName: `${r.name}.`, domainName: r.value });
  });
  new route53.MxRecord(stack, "InboundMailMx", {
    zone,
    recordName: domain,
    values: [{ priority: 10, hostName: `inbound-smtp.${stack.region}.amazonaws.com` }],
    ttl: cdk.Duration.minutes(5),
  });

  const bucket = new s3.Bucket(stack, "InboundMailBucket", {
    bucketName: inboundMailBucketName(stack.stackName),
    encryption: s3.BucketEncryption.S3_MANAGED,
    blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    enforceSSL: true,
    objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
    lifecycleRules: [{ expiration: cdk.Duration.days(INBOUND_MAIL_RETENTION_DAYS) }],
    removalPolicy: cdk.RemovalPolicy.RETAIN,
  });

  const ruleSet = new ses.ReceiptRuleSet(stack, "InboundMailRuleSet", {
    receiptRuleSetName: `${stack.stackName}-inbound`,
  });
  const rule = ruleSet.addRule("AppAddresses", {
    recipients: [domain],
    scanEnabled: true,
    tlsPolicy: ses.TlsPolicy.OPTIONAL,
    actions: [
      new actions.S3({ bucket, objectKeyPrefix: INBOUND_MAIL_PREFIX }),
      new actions.Lambda({ function: ctx.fn, invocationType: actions.LambdaInvocationType.EVENT }),
    ],
  });
  rule.node.addDependency(identity);

  const activate = {
    service: "SES",
    action: "setActiveReceiptRuleSet",
    parameters: { RuleSetName: ruleSet.receiptRuleSetName },
    physicalResourceId: cr.PhysicalResourceId.of(`${stack.stackName}-inbound-active`),
  };
  const active = new cr.AwsCustomResource(stack, "InboundMailActiveRuleSet", {
    onCreate: activate,
    onUpdate: activate,
    onDelete: { service: "SES", action: "setActiveReceiptRuleSet", parameters: {} },
    policy: cr.AwsCustomResourcePolicy.fromStatements([
      // SetActiveReceiptRuleSet has no resource-level permission.
      new iam.PolicyStatement({ actions: ["ses:SetActiveReceiptRuleSet"], resources: ["*"] }),
    ]),
    installLatestAwsSdk: false,
  });
  active.node.addDependency(rule);

  // The connector reads the raw messages — nothing else on that bucket.
  ctx.fn.addToRolePolicy(
    new iam.PolicyStatement({ actions: ["s3:GetObject"], resources: [bucket.arnForObjects(`${INBOUND_MAIL_PREFIX}*`)] })
  );

  new cdk.CfnOutput(stack, "InboundMailDomain", { value: domain });
}
