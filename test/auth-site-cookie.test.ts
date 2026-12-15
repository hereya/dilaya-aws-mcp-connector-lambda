// The site cookie (lib/auth-lambda/site-cookie.js): issued with every session of
// a site the platform closes, on its own host; nothing changes for other sites.
const mockSend = jest.fn();
class Cmd { input: unknown; constructor(input: unknown) { this.input = input; } }
class GetTokensFromRefreshTokenCommand extends Cmd {}
const mockVirtual = (names: string[]) => Object.fromEntries(names.map((n) => [n, class extends Cmd {}]));
jest.mock("@aws-sdk/client-cognito-identity-provider", () => ({ CognitoIdentityProviderClient: class { send = mockSend; }, GetTokensFromRefreshTokenCommand, ...mockVirtual(["InitiateAuthCommand", "RespondToAuthChallengeCommand", "RevokeTokenCommand", "StartWebAuthnRegistrationCommand", "CompleteWebAuthnRegistrationCommand", "AdminSetUserPasswordCommand"]) }), { virtual: true });
jest.mock("@aws-sdk/client-s3", () => ({ S3Client: class {}, GetObjectCommand: class {} }), { virtual: true });
jest.mock("@aws-sdk/client-ssm", () => ({ SSMClient: class {}, GetParameterCommand: class {} }), { virtual: true });
jest.mock("@aws-sdk/client-secrets-manager", () => ({ SecretsManagerClient: class {}, GetSecretValueCommand: class {} }), { virtual: true });
jest.mock("@aws-sdk/client-dynamodb", () => ({ DynamoDBClient: class {} }), { virtual: true });
jest.mock("@aws-sdk/lib-dynamodb", () => ({ DynamoDBDocumentClient: { from: () => mockRegistry() }, GetCommand: class extends Cmd {} }), { virtual: true });

import { createHmac } from "crypto";
import { ev, installDataApiFake, registryFake, cookieNamed, ORG, RP, type Res } from "./helpers/auth-lambda-passkey";
// `pk` is a site the platform closes; `nopk` is not.
function mockRegistry() {
  const base = registryFake();
  return {
    send: async (cmd: any) =>
      cmd.input?.Key?.sk === "app#app:pk" ? { Item: { status: "active", authEnforce: true } } : base.send(cmd),
  };
}
installDataApiFake();
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { handler } = require("../lib/auth-lambda/index.js");
const run = (e: unknown) => handler(e) as Promise<Res>;

const exp = () => Math.floor(Date.now() / 1000) + 3600;
const token = (e: number) => ["e30", Buffer.from(JSON.stringify({ email: "jo@acme.fr", exp: e })).toString("base64url"), "sig"].join(".");
const verify = (app: string, host: string | null) =>
  run(ev("POST", app, "verify", { host, form: { session: "S", otp: "123456", email: "jo@acme.fr", return_url: "/dash" } }));

beforeEach(() => {
  mockSend.mockReset();
  process.env.SITE_SESSION_KEY = "key";
});
afterEach(() => void delete process.env.SITE_SESSION_KEY);

describe("the site cookie", () => {
  it("is set by a sign-in to a closed site: the token's expiry, signed for this app, and as long-lived as the session", async () => {
    const e = exp();
    mockSend.mockResolvedValue({ AuthenticationResult: { IdToken: token(e), RefreshToken: "RT" } });
    const r = await verify("pk", RP);
    const mac = createHmac("sha256", "key").update(`${ORG}|pk|${e}`).digest("base64url");
    expect(cookieNamed(r, "dilaya_site")).toMatch(new RegExp(`^dilaya_site=${e}\\.${mac}; HttpOnly; Secure; SameSite=Lax; Path=/; Domain=${RP}; Max-Age=3(600|599)$`));
  });

  it("is not set on a site the platform does not close, on the path URL, or without a key", async () => {
    mockSend.mockResolvedValue({ AuthenticationResult: { IdToken: token(exp()), RefreshToken: "RT" } });
    expect(cookieNamed(await verify("nopk", "nopk-acme.dilaya-apps.eu"), "dilaya_site")).toBeNull();
    expect(cookieNamed(await verify("pk", null), "dilaya_site")).toBeNull();
    delete process.env.SITE_SESSION_KEY;
    expect(cookieNamed(await verify("pk", RP), "dilaya_site")).toBeNull();
  });

  it("is issued by a renewal, and cleared by a sign-out", async () => {
    mockSend.mockResolvedValue({ AuthenticationResult: { IdToken: token(exp()) } });
    expect(cookieNamed(await run(ev("GET", "pk", "login", { cookie: "dilaya_rt=R" })), "dilaya_site")).toContain("dilaya_site=1");
    expect(cookieNamed(await run(ev("GET", "pk", "logout")), "dilaya_site")).toContain("dilaya_site=;");
  });
});

describe("GET login with a live session", () => {
  const live = () => `dilaya_id_token=${token(exp())}; dilaya_rt=R`;

  it("goes straight back, as always", async () => {
    const r = await run(ev("GET", "pk", "login", { cookie: live() }));
    expect([r.statusCode, r.headers?.Location, mockSend.mock.calls.length]).toEqual([302, "/", 0]);
  });

  it("sent back by the edge without a site cookie (s=1): renewed, no sign-in asked; then back to #r=", async () => {
    mockSend.mockResolvedValue({ AuthenticationResult: { IdToken: token(exp()) } });
    const r = await run(ev("GET", "pk", "login", { cookie: live(), query: { s: "1" } }));
    expect(mockSend.mock.calls[0][0]).toBeInstanceOf(GetTokensFromRefreshTokenCommand);
    expect(cookieNamed(r, "dilaya_site")).not.toBeNull();
    expect(r.body).toContain("location.replace(t)");
  });

  it("a session that cannot be renewed, or a cookie the edge refused (s=2): the sign-in page, never a loop", async () => {
    const noRefresh = await run(ev("GET", "pk", "login", { cookie: `dilaya_id_token=${token(exp())}`, query: { s: "1" } }));
    const refused = await run(ev("GET", "pk", "login", { cookie: live(), query: { s: "2" } }));
    for (const r of [noRefresh, refused]) expect([r.statusCode, r.body.includes('name="email"')]).toEqual([200, true]);
    expect(mockSend).not.toHaveBeenCalled();
  });
});

export {};
