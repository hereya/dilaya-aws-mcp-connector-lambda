// Daily ceiling of login codes per app (0.1.185): 500 codes really MAILED per
// UTC day. Checked before the allowlist, so past it every address gets the same
// page; counted only after a mail left, so unknown addresses never use it up.
const mockSend = jest.fn();
const mockTable = new Map<string, Record<string, number>>();
const mockFail = { read: false, write: false, mail: false };
let mails = 0;
class Cmd { input: any; constructor(input: unknown) { this.input = input; } }
class mockUpdate extends Cmd {}
jest.mock("@aws-sdk/client-cognito-identity-provider", () => ({ CognitoIdentityProviderClient: class { send = mockSend; }, InitiateAuthCommand: class extends Cmd {}, RespondToAuthChallengeCommand: class extends Cmd {}, StartWebAuthnRegistrationCommand: class extends Cmd {}, CompleteWebAuthnRegistrationCommand: class extends Cmd {}, AdminSetUserPasswordCommand: class extends Cmd {} }), { virtual: true });
jest.mock("@aws-sdk/client-s3", () => ({ S3Client: class {}, GetObjectCommand: class {} }), { virtual: true });
jest.mock("@aws-sdk/client-ssm", () => ({ SSMClient: class { send = async () => ({ Parameter: { Value: "server-token" } }); }, GetParameterCommand: class {} }), { virtual: true });
jest.mock("@aws-sdk/client-secrets-manager", () => ({ SecretsManagerClient: class {}, GetSecretValueCommand: class {} }), { virtual: true });
jest.mock("@aws-sdk/client-dynamodb", () => ({ DynamoDBClient: class {} }), { virtual: true });
jest.mock("@aws-sdk/lib-dynamodb", () => ({
  DynamoDBDocumentClient: { from: () => ({
    send: async (cmd: Cmd) => {
      const pk: string | undefined = cmd.input.Key?.pk;
      if (!pk) return mockRegistry().send(cmd as never);
      const day = pk.startsWith("otpday#");
      if (!(cmd instanceof mockUpdate)) {
        if (day && mockFail.read) throw new Error("ddb down");
        return { Item: mockTable.get(pk) };
      }
      if (day && mockFail.write) throw new Error("ddb down");
      const row = { n: (mockTable.get(pk)?.n ?? 0) + 1, expires_at: cmd.input.ExpressionAttributeValues[":e"] };
      mockTable.set(pk, row);
      return { Attributes: row };
    },
  }) },
  GetCommand: class extends Cmd {},
  UpdateCommand: mockUpdate,
}), { virtual: true });
jest.mock("https", () => ({
  request: (_o: unknown, cb: (res: unknown) => void) => ({
    on: () => undefined,
    write: () => undefined,
    end: () => {
      if (!mockFail.mail) mails += 1;
      const h: Record<string, (d?: string) => void> = {};
      cb({ statusCode: mockFail.mail ? 500 : 200, on: (e: string, f: (d?: string) => void) => { h[e] = f; } });
      h.data?.(JSON.stringify({ ErrorCode: mockFail.mail ? 1 : 0 }));
      h.end?.();
    },
  }),
}));

import { ORG, ev, registryFake, authConfigResult, type Res } from "./helpers/auth-lambda-passkey";
function mockRegistry() { return registryFake(); }

// Known = any address on acme.fr.
(global as unknown as { fetch: unknown }).fetch = jest.fn(async (_url: string, init: { body: string }) => {
  const body = JSON.parse(init.body) as { sql: string; app_id: string; params?: Array<{ value: { stringValue?: string } }> };
  const known = /@acme\.fr$/.test(body.params?.[0]?.value?.stringValue ?? "");
  const json = body.sql.includes("_auth_config")
    ? authConfigResult(body.app_id.replace(/^app:/, ""))
    : { columnMetadata: [{ name: "1" }], records: known ? [[{ longValue: 1 }]] : [] };
  return { ok: true, status: 200, json: async () => json, text: async (): Promise<string> => "" };
});

process.env.APP_STATE_TABLE = "state";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { handler } = require("../lib/auth-lambda/index.js");
const run = (e: unknown) => handler(e) as Promise<Res>;
const send = (email: string, extra: Record<string, string> = {}, lang = "fr") =>
  run(ev("POST", "pk", "send-otp", { form: { email, return_url: "/x", ...extra }, lang }));
const dayKey = () => `otpday#${ORG}#pk#${new Date().toISOString().slice(0, 10)}`;
const CAPPED = /Trop de codes ont été demandés pour cette application aujourd’hui/;
const normal = (r: Res, email: string) =>
  r.body.replace(/name="session" value="[^"]*"/g, "S").split(email).join("E").split(encodeURIComponent(email)).join("E");
let log: jest.SpyInstance;

beforeEach(() => {
  mockTable.clear();
  Object.assign(mockFail, { read: false, write: false, mail: false });
  mails = 0;
  mockSend.mockReset();
  mockSend.mockResolvedValue({ Session: "S", ChallengeParameters: { otp: "123456" } });
  log = jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe("daily ceiling of codes per app", () => {
  it("counts a mailed code under the exact key the connector reads, kept about 3 days", async () => {
    await send("a@acme.fr");
    expect(mails).toBe(1);
    const row = mockTable.get(dayKey())!;
    expect(row.n).toBe(1);
    expect(Math.abs(row.expires_at! - Date.now() / 1000 - 3 * 86400)).toBeLessThan(60);
  });

  it("an unknown address, or a mail that did not leave, uses up nothing", async () => {
    await send("nobody@else.fr");
    mockFail.mail = true;
    await send("a@acme.fr");
    expect(mails).toBe(0);
    expect(mockTable.has(dayKey())).toBe(false);
  });

  it("the 500th code leaves, the 501st does not — resend included", async () => {
    mockTable.set(dayKey(), { n: 499 });
    expect((await send("a@acme.fr")).body).not.toMatch(CAPPED);
    expect(mails).toBe(1);
    expect((await send("b@acme.fr")).body).toMatch(CAPPED);
    expect((await send("a@acme.fr", { resend: "1" })).body).toMatch(CAPPED);
    expect((await send("c@acme.fr", {}, "en")).body).toContain("Too many codes were requested for this app today");
    expect(mails).toBe(1);
    expect(mockSend).toHaveBeenCalledTimes(1); // no code minted either
    expect(mockTable.get(dayKey())!.n).toBe(500);
  });

  it("past the ceiling a known and an unknown address get the same page", async () => {
    mockTable.set(dayKey(), { n: 500 });
    const known = await send("a@acme.fr");
    const unknown = await send("nobody@else.fr");
    expect(known.statusCode).toBe(200);
    expect(known.body).toMatch(CAPPED);
    expect(normal(unknown, "nobody@else.fr")).toBe(normal(known, "a@acme.fr"));
  });

  it("writes ONE structured line per refusal", async () => {
    mockTable.set(dayKey(), { n: 500 });
    await send("a@acme.fr");
    const lines = log.mock.calls.map((c) => JSON.parse(String(c[0])));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ type: "auth_no_code", reason: "otp_daily_cap", org: ORG, app: "pk", count: 500, cap: 500 });
    expect(JSON.stringify(lines[0])).not.toContain("a@acme.fr");
  });

  it("yesterday's count does not matter today", async () => {
    mockTable.set(`otpday#${ORG}#pk#2020-01-01`, { n: 500 });
    expect((await send("a@acme.fr")).body).not.toMatch(CAPPED);
    expect(mails).toBe(1);
  });

  it("fails open: an unreadable or unwritable counter never keeps anyone out", async () => {
    mockTable.set(dayKey(), { n: 500 });
    mockFail.read = true;
    mockFail.write = true;
    const r = await send("a@acme.fr");
    expect(r.statusCode).toBe(200);
    expect(r.body).not.toMatch(CAPPED);
    expect(mails).toBe(1);
  });

  it("a code already received still signs in past the ceiling", async () => {
    mockTable.set(dayKey(), { n: 500 });
    mockSend.mockResolvedValue({ AuthenticationResult: { IdToken: "h.e30.s", AccessToken: "h.e30.s", ExpiresIn: 3600 } });
    const r = await run(ev("POST", "pk", "verify", { form: { session: "S", otp: "123456", email: "a@acme.fr", return_url: "/x" } }));
    expect(r.statusCode).toBe(302);
  });
});
