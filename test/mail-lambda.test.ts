// Personal mailboxes (lib/stack/mail-lambda.ts): the KMS key, the mail Lambda, and WHO may do WHAT with them —
// the connector encrypts (GenerateDataKey) and invokes, only the mail Lambda decrypts, both bound to the context keys.
import { Match, Template } from "aws-cdk-lib/assertions";
import { useStackFixture } from "./core-alarms/helpers";
import { MAIL_HANDLER, MAIL_MS_OAUTH_PARAM, mailFunctionName } from "../lib/stack/mail-lambda";

const CONDITIONS = {
  "ForAllValues:StringEquals": { "kms:EncryptionContextKeys": ["org", "owner_sub", "mailbox_id"] },
  Null: { "kms:EncryptionContext:org": "false", "kms:EncryptionContext:owner_sub": "false", "kms:EncryptionContext:mailbox_id": "false" },
};

function logicalId(t: Template, type: string, match: (props: any) => boolean): string {
  const found = Object.entries(t.findResources(type)).filter(([, r]: [string, any]) => match(r.Properties ?? {}));
  expect(found).toHaveLength(1);
  return found[0]![0];
}

/** Every statement of every inline policy attached to the role of this function. */
function statementsOf(t: Template, fnId: string): any[] {
  const fn = t.toJSON().Resources[fnId];
  const roleId = fn.Properties.Role["Fn::GetAtt"][0];
  return Object.values(t.findResources("AWS::IAM::Policy"))
    .filter((p: any) => JSON.stringify(p.Properties.Roles).includes(`"${roleId}"`))
    .flatMap((p: any) => p.Properties.PolicyDocument.Statement);
}
const actionsOf = (s: any): string[] => [].concat(s.Action);
const refersTo = (s: any, id: string) => JSON.stringify(s.Resource).includes(`"${id}"`);

describe("the mail Lambda and its key", () => {
  const template = useStackFixture("connector-mail-", "MailStack", { clearOptionalEnv: true });
  let t: Template;
  let keyId: string, mailId: string, handlerId: string;
  beforeAll(() => {
    t = template();
    keyId = logicalId(t, "AWS::KMS::Key", (p) => /mailbox secrets/.test(p.Description ?? ""));
    mailId = logicalId(t, "AWS::Lambda::Function", (p) => p.Handler === MAIL_HANDLER);
    handlerId = logicalId(t, "AWS::Lambda::Function", (p) => !!p.Environment?.Variables?.COGNITO_TRIGGER_LAMBDA_ARNS);
  });

  test("the key: symmetric, rotation on, retained on delete and replace", () => {
    const k = t.toJSON().Resources[keyId];
    expect(k.Properties.EnableKeyRotation).toBe(true);
    expect(k.Properties.KeySpec ?? "SYMMETRIC_DEFAULT").toBe("SYMMETRIC_DEFAULT");
    expect(k.DeletionPolicy).toBe("Retain");
    expect(k.UpdateReplacePolicy).toBe("Retain");
  });

  test("the function: the connector's runtime and asset, 60 s, its own env (the key + the poller's names), no VPC", () => {
    const fns = t.toJSON().Resources;
    const mail = fns[mailId].Properties;
    const main = fns[handlerId].Properties;
    expect(mail.Runtime).toBe(main.Runtime);
    expect(mail.Code).toEqual(main.Code); // the SAME dist asset
    expect(mail.Timeout).toBe(60);
    expect(mail.MemorySize).toBeGreaterThanOrEqual(256);
    expect(mail.Environment.Variables.MAIL_KMS_KEY_ID).toEqual({ Ref: keyId });
    expect(Object.keys(mail.Environment.Variables).sort()).toEqual(
      ["APP_STATE_TABLE", "MAIL_KMS_KEY_ID", "MAIL_POLL_QUEUE_URL", "awsRegion", "capabilitySecretArn", "dataApiUrl", "registryTableName"].sort()
    );
    expect(mail.VpcConfig).toBeUndefined();
    expect(main.VpcConfig).toBeUndefined();
  });

  test("the connector: GenerateDataKey (context-bound) + Invoke of the mail Lambda; it can NEVER decrypt with the key", () => {
    const stmts = statementsOf(t, handlerId);
    const onKey = stmts.filter((s) => refersTo(s, keyId));
    expect(onKey).toHaveLength(1);
    expect(actionsOf(onKey[0])).toEqual(["kms:GenerateDataKey"]);
    expect(onKey[0].Condition).toEqual(CONDITIONS);
    expect(stmts.filter((s) => actionsOf(s).includes("kms:Decrypt") && refersTo(s, keyId))).toHaveLength(0);
    const invoke = stmts.filter((s) => refersTo(s, mailId));
    expect(invoke).toHaveLength(1);
    expect(actionsOf(invoke[0])).toEqual(["lambda:InvokeFunction"]);
  });

  test("NO connector env var (4 KB budget): the names are the ones the connector derives from the stack name", () => {
    const env = t.toJSON().Resources[handlerId].Properties.Environment.Variables;
    expect(Object.keys(env).filter((k) => k.startsWith("MAIL_"))).toEqual([]);
    expect(env.APP_CRON_GROUP_NAME).toBe("MailStack-app-crons"); // what the connector strips to get the stack
    expect(t.toJSON().Resources[mailId].Properties.FunctionName).toBe("MailStack-mailbox");
    t.hasResourceProperties("AWS::KMS::Alias", { AliasName: "alias/MailStack-mail-secrets", TargetKeyId: Match.objectLike({ "Fn::GetAtt": [keyId, "Arn"] }) });
    expect(mailFunctionName("p-" + "e".repeat(36)).length).toBeLessThanOrEqual(64); // prod-length stack name
    expect(() => mailFunctionName("x".repeat(60))).toThrow();
  });

  test("the mail Lambda: Decrypt + GenerateDataKey (a rotated Microsoft refresh token), both context-bound, are its only rights on the key", () => {
    const onKey = statementsOf(t, mailId).filter((s) => refersTo(s, keyId));
    expect(onKey.map(actionsOf)).toEqual([["kms:Decrypt"], ["kms:GenerateDataKey"]]);
    for (const s of onKey) expect(s.Condition).toEqual(CONDITIONS);
    expect(statementsOf(t, mailId).filter((s) => actionsOf(s).some((a) => /^kms:Encrypt/.test(a)))).toHaveLength(0);
  });

  test("the Microsoft app's parameter: GetParameter on that ONE name for both functions; the mail Lambda opens it through SSM only", () => {
    for (const id of [handlerId, mailId]) {
      const get = statementsOf(t, id).filter((s) => JSON.stringify(s.Resource).includes(`parameter${MAIL_MS_OAUTH_PARAM}`));
      expect(get.map(actionsOf)).toEqual([["ssm:GetParameter"]]);
    }
    const via = statementsOf(t, mailId).filter((s) => actionsOf(s).includes("kms:Decrypt") && s.Resource === "*");
    expect(via).toHaveLength(1);
    expect(JSON.stringify(via[0].Condition)).toContain("kms:ViaService");
  });

  test("nobody else may invoke it: its only resource policy is the poll tick's (EventBridge, that rule)", () => {
    const perms = Object.values(t.findResources("AWS::Lambda::Permission")).filter((p: any) => JSON.stringify(p.Properties.FunctionName).includes(`"${mailId}"`));
    expect(perms).toHaveLength(1);
    expect((perms[0] as any).Properties.Principal).toBe("events.amazonaws.com");
    expect(JSON.stringify((perms[0] as any).Properties.SourceArn)).toContain("MailPollTick");
  });

  test("an Errors alarm on the mail Lambda", () => {
    t.hasResourceProperties("AWS::CloudWatch::Alarm", {
      MetricName: "Errors",
      Dimensions: Match.arrayWith([Match.objectLike({ Value: { Ref: mailId } })]),
    });
  });
});
