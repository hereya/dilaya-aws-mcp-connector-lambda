import { Template } from "aws-cdk-lib/assertions";
import { BOTH, INBOX, relayEnv, setupTemplateHarness } from "./helpers";

// --- Telegram becomes optional (2026-12-14) ---------------------------------
// Platform alarms now land in the ops app's console thread through the WAKE (the
// connector writes every envelope it receives there), and Telegram is cut by
// unsetting its two inputs. Until this change the topic AND the relay hung off
// the Telegram pair alone: unsetting it would have silently removed the wake
// too, and every alarm of the stack would have lost its only action. The relay
// is now built when EITHER half is complete; each half's rights follow its own
// inputs.

/** The relay's own inline policy statements (not the connector's). */
function relayStatements(t: Template): any[] {
  const candidates = Object.values(t.findResources("AWS::Lambda::Function")).filter(
    (f: any) => f.Properties?.Environment?.Variables?.TELEGRAM_CHAT_ID !== undefined
  );
  expect(candidates).toHaveLength(1);
  const roleId = (candidates[0] as any).Properties.Role["Fn::GetAtt"][0];
  return Object.values(t.findResources("AWS::IAM::Policy"))
    .filter((p: any) => (p.Properties.Roles ?? []).some((r: any) => r.Ref === roleId))
    .flatMap((p: any) => p.Properties.PolicyDocument.Statement);
}

const actionsOf = (st: any): string[] => [].concat(st.Action);

/** Logical ids of every alarm that speaks (has an ALARM action). */
function speakingAlarms(t: Template): string[] {
  return Object.entries(t.findResources("AWS::CloudWatch::Alarm"))
    .filter(([, a]: any) => (a.Properties.AlarmActions ?? []).length > 0)
    .map(([id]) => id)
    .sort();
}

describe("alarm relay: Telegram and the wake are independent halves", () => {
  const { template } = setupTemplateHarness();

  test("wake only (Telegram unset): topic + relay exist, Telegram half is empty", () => {
    const t = template(INBOX);
    t.resourceCountIs("AWS::SNS::Topic", 1);
    t.hasResourceProperties("AWS::SNS::Subscription", { Protocol: "lambda" });
    const env = relayEnv(t);
    expect(env.TELEGRAM_TOKEN_PARAM).toBe("");
    expect(env.TELEGRAM_CHAT_ID).toBe("");
    expect(env.CONNECTOR_FUNCTION_NAME).toBeDefined();
    expect(env.CONNECTOR_FUNCTION_NAME).not.toBe("");

    const sts = relayStatements(t);
    // May invoke the connector...
    expect(sts.some((st) => actionsOf(st).includes("lambda:InvokeFunction"))).toBe(true);
    // ...and reads NO SSM parameter: there is no token to read.
    expect(sts.some((st) => actionsOf(st).some((a) => a.startsWith("ssm:")))).toBe(false);
  });

  test("Telegram only: SSM read granted, no connector invoke", () => {
    const t = template(BOTH);
    const env = relayEnv(t);
    expect(env.TELEGRAM_TOKEN_PARAM).toBe(BOTH.telegramBotTokenParam);
    expect(env.CONNECTOR_FUNCTION_NAME).toBe("");
    const sts = relayStatements(t);
    expect(sts.some((st) => actionsOf(st).includes("ssm:GetParameter"))).toBe(true);
    expect(sts.some((st) => actionsOf(st).includes("lambda:InvokeFunction"))).toBe(false);
  });

  test("both halves: one topic, one relay, both rights", () => {
    const t = template({ ...BOTH, ...INBOX });
    t.resourceCountIs("AWS::SNS::Topic", 1);
    const env = relayEnv(t);
    expect(env.TELEGRAM_CHAT_ID).toBe(BOTH.telegramChatId);
    expect(env.CONNECTOR_FUNCTION_NAME).not.toBe("");
    const sts = relayStatements(t);
    expect(sts.some((st) => actionsOf(st).includes("ssm:GetParameter"))).toBe(true);
    expect(sts.some((st) => actionsOf(st).includes("lambda:InvokeFunction"))).toBe(true);
  });

  test("neither half: no topic, no relay, no alarm speaks", () => {
    const t = template({});
    t.resourceCountIs("AWS::SNS::Topic", 0);
    t.resourceCountIs("AWS::SNS::Subscription", 0);
    expect(speakingAlarms(t)).toEqual([]);
  });

  test("a half-configured Telegram pair next to the wake stays OFF (no half-wired SSM)", () => {
    const t = template({ ...INBOX, telegramBotTokenParam: BOTH.telegramBotTokenParam });
    const env = relayEnv(t);
    expect(env.TELEGRAM_TOKEN_PARAM).toBe("");
    expect(env.TELEGRAM_CHAT_ID).toBe("");
    expect(relayStatements(t).some((st) => actionsOf(st).some((a) => a.startsWith("ssm:")))).toBe(false);
  });

  // Every `alertOn` caller (core, traffic, edge, headroom, dynamodb, mail, dev
  // agent, region router…) goes through the same topic. Comparing the full set
  // catches any alarm that would go quiet when Telegram is cut — without
  // listing them here, where a new one would be forgotten.
  test("cutting Telegram silences no alarm: the speaking set is identical", () => {
    const withTelegram = speakingAlarms(template({ ...BOTH, ...INBOX }));
    const wakeOnly = speakingAlarms(template(INBOX));
    expect(withTelegram.length).toBeGreaterThan(5);
    expect(wakeOnly).toEqual(withTelegram);
  });
});
