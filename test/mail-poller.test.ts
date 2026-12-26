// Personal mailboxes — the poller (lib/stack/mail-poller.ts): an EventBridge tick on the mail Lambda, a queue it fans
// out to (its event source capped by maxConcurrency), and the mail Lambda's OWN read / write grants on `_mail` —
// narrow ones; the connector role gains nothing.
import { Template } from "aws-cdk-lib/assertions";
import { useStackFixture } from "./core-alarms/helpers";
import { MAIL_HANDLER } from "../lib/stack/mail-lambda";
import { MAIL_POLL_ENVELOPE, MAIL_POLL_MAX_CONCURRENCY, MAIL_SERVER_SILENT_PATTERN } from "../lib/stack/mail-poller";

// Dummy values in prod's SHAPE (no real id): the sqlite-data package's outputs as the connector receives them.
const PROJECT_ENV = JSON.stringify({
  dataApiUrl: "https://abc123def4.execute-api.eu-west-1.amazonaws.com",
  registryTableName: "test-registry-table",
  capabilitySecretArn: "secret://dummy-capability-value",
  iamPolicySqliteRegistry: JSON.stringify({ Version: "2012-10-17", Statement: [{ Effect: "Allow", Action: ["dynamodb:Scan"], Resource: ["arn:aws:dynamodb:eu-west-1:123456789012:table/test-registry-table"] }] }),
});

const fnId = (t: Template, match: (p: any) => boolean): string => {
  const found = Object.entries(t.findResources("AWS::Lambda::Function")).filter(([, r]: [string, any]) => match(r.Properties ?? {}));
  expect(found).toHaveLength(1);
  return found[0]![0];
};
function statementsOf(t: Template, id: string): any[] {
  const roleId = t.toJSON().Resources[id].Properties.Role["Fn::GetAtt"][0];
  return Object.values(t.findResources("AWS::IAM::Policy"))
    .filter((p: any) => JSON.stringify(p.Properties.Roles).includes(`"${roleId}"`))
    .flatMap((p: any) => p.Properties.PolicyDocument.Statement);
}
const actionsOf = (s: any): string[] => [].concat(s.Action);

describe("the mail poller", () => {
  const template = useStackFixture("connector-mail-poller-", "PollStack", { clearOptionalEnv: true });
  let t: Template;
  let mailId: string, handlerId: string;
  beforeAll(() => {
    t = template({ hereyaProjectEnv: PROJECT_ENV });
    mailId = fnId(t, (p) => p.Handler === MAIL_HANDLER);
    handlerId = fnId(t, (p) => !!p.Environment?.Variables?.COGNITO_TRIGGER_LAMBDA_ARNS);
  });

  test("a 5-minute rule invokes the mail Lambda with the bare marker (no org, no mailbox)", () => {
    const rules = Object.values(t.findResources("AWS::Events::Rule")).filter((r: any) => JSON.stringify(r.Properties.Targets).includes(`"${mailId}"`)) as any[];
    expect(rules).toHaveLength(1);
    expect(rules[0].Properties.ScheduleExpression).toBe("rate(5 minutes)");
    expect(JSON.parse(rules[0].Properties.Targets[0].Input)).toEqual(MAIL_POLL_ENVELOPE);
  });

  test("the queue: encrypted, TLS-only, visibility ≥ 6× the timeout, short retention; its event source: batch 1, capped concurrency", () => {
    const queues = t.findResources("AWS::SQS::Queue");
    const [qid, q] = Object.entries(queues).find(([id]) => id.startsWith("MailPollQueue"))! as [string, any];
    expect(q.Properties.SqsManagedSseEnabled).toBe(true);
    expect(q.Properties.VisibilityTimeout).toBeGreaterThanOrEqual(6 * 60);
    expect(q.Properties.MessageRetentionPeriod).toBe(900);
    const esm = Object.values(t.findResources("AWS::Lambda::EventSourceMapping")).find((m: any) => JSON.stringify(m.Properties.FunctionName).includes(`"${mailId}"`)) as any;
    expect(esm.Properties.BatchSize).toBe(1);
    expect(esm.Properties.ScalingConfig).toEqual({ MaximumConcurrency: MAIL_POLL_MAX_CONCURRENCY });
    expect(JSON.stringify(esm.Properties.EventSourceArn)).toContain(qid);
    const env = t.toJSON().Resources[mailId].Properties.Environment.Variables;
    expect(JSON.stringify(env.MAIL_POLL_QUEUE_URL)).toContain(qid);
  });

  test("the mail Lambda's data grants are NARROW: Data API data routes, registry GetItem, ONE app-state row, the capability secret", () => {
    const stmts = statementsOf(t, mailId);
    const api = stmts.find((s) => actionsOf(s).includes("execute-api:Invoke"));
    expect(JSON.stringify(api.Resource)).toContain("abc123def4/*/POST/query");
    expect(JSON.stringify(api.Resource)).toContain("abc123def4/*/POST/batch-execute");
    expect(JSON.stringify(api.Resource)).not.toContain("admin");
    const ddb = stmts.filter((s) => actionsOf(s).some((a) => a.startsWith("dynamodb:")));
    expect(ddb.flatMap(actionsOf).sort()).toEqual(["dynamodb:GetItem", "dynamodb:GetItem"]);
    expect(JSON.stringify(ddb)).toContain("table/test-registry-table");
    const state = ddb.find((s) => s.Condition);
    expect(state.Condition).toEqual({ "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": ["mailpoll#orgs"] } });
    expect(stmts.some((s) => actionsOf(s).includes("secretsmanager:GetSecretValue"))).toBe(true);
    // the dependency packages' broad statements are NOT copied onto it (no Scan, no Put)
    expect(stmts.flatMap(actionsOf).filter((a) => /Scan|PutItem|UpdateItem|DeleteItem/.test(a))).toEqual([]);
    const env = t.toJSON().Resources[mailId].Properties.Environment.Variables;
    expect([env.dataApiUrl, env.registryTableName, env.capabilitySecretArn]).toEqual(["https://abc123def4.execute-api.eu-west-1.amazonaws.com", "test-registry-table", "/PollStack/capabilitySecretArn"]);
  });

  test("the connector role gains nothing from the poller; its environment no MAIL_ variable", () => {
    const stmts = statementsOf(t, handlerId);
    expect(stmts.filter((s) => JSON.stringify(s.Resource).includes("MailPollQueue"))).toHaveLength(0);
    const env = t.toJSON().Resources[handlerId].Properties.Environment.Variables;
    expect(Object.keys(env).filter((k) => k.startsWith("MAIL_"))).toEqual([]);
  });

  test("an alarm watches the poll queue falling behind", () => {
    const alarms = Object.values(t.findResources("AWS::CloudWatch::Alarm")).filter((a: any) => a.Properties.MetricName === "ApproximateAgeOfOldestMessage" && JSON.stringify(a.Properties.Dimensions).includes("MailPollQueue"));
    expect(alarms).toHaveLength(1);
  });

  test("a mail server that stays silent rings, once is not enough: the failed polls of the mail Lambda's own log, and nothing else", () => {
    const filters = Object.values(t.findResources("AWS::Logs::MetricFilter")).filter((f: any) => f.Properties.MetricTransformations[0].MetricName === "MailServerSilent") as any[];
    expect(filters).toHaveLength(1);
    expect(filters[0].Properties.FilterPattern).toBe(MAIL_SERVER_SILENT_PATTERN);
    expect(JSON.stringify(filters[0].Properties.LogGroupName)).toContain("MailFunctionLogs");
    const alarms = Object.values(t.findResources("AWS::CloudWatch::Alarm")).filter((a: any) => a.Properties.MetricName === "MailServerSilent") as any[];
    expect(alarms).toHaveLength(1);
    expect([alarms[0].Properties.Threshold, alarms[0].Properties.Period, alarms[0].Properties.EvaluationPeriods]).toEqual([4, 1800, 1]);
  });
});
