// The verify trigger limits wrong codes per pool and address: 20 free in a UTC
// day, then 3 answers compared per 15 minutes — never a lasting refusal.
const store = new Map<string, Record<string, any>>();
class Cmd { input: Record<string, any>; constructor(input: Record<string, any>) { this.input = input; } }
class GetCommand extends Cmd {}
class DeleteCommand extends Cmd {}
class UpdateCommand extends Cmd {}
const keyOf = (k: { pool_id: string; email: string }) => `${k.pool_id}|${k.email}`;
let counterDown = false;
jest.mock("@aws-sdk/client-dynamodb", () => ({ DynamoDBClient: class {} }), { virtual: true });
jest.mock("@aws-sdk/client-cognito-identity-provider", () => ({ CognitoIdentityProviderClient: class {}, AdminUpdateUserAttributesCommand: class {} }), { virtual: true });
jest.mock("@aws-sdk/lib-dynamodb", () => ({
  DynamoDBDocumentClient: {
    from: () => ({
      send: async (cmd: Cmd) => {
        const key = keyOf(cmd.input.Key);
        if (cmd instanceof GetCommand) return { Item: store.get(key) && { ...store.get(key) } };
        if (cmd instanceof DeleteCommand) return void store.delete(key);
        const item = store.get(key) || {};
        const values = cmd.input.ExpressionAttributeValues;
        store.set(key, item);
        if (":by" in values) {
          if (counterDown) throw new Error("throttled");
          item.n = (item.n || 0) + values[":by"];
          item.ttl = values[":ttl"];
          return { Attributes: { n: item.n, ttl: item.ttl } };
        }
        item.attempts = (item.attempts || 0) + 1;
        return {};
      },
    }),
  },
  GetCommand, DeleteCommand, UpdateCommand,
}), { virtual: true });

process.env.OTP_TABLE_NAME = "otp";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { handler } = require("../lib/cognito-triggers/verify-auth-challenge/index.js");

const NOON = 1_800_014_400_000 - (1_800_014_400_000 % 86_400_000) + 43_200_000;
let now = NOON;
let warned: any[];
/** One answer to a code just issued (what the create trigger leaves in the table). */
async function answer(given: string, pool = "pool-a", email = "jo@acme.fr"): Promise<boolean> {
  store.set(`${pool}|${email}`, { otp: "123456", ttl: now / 1000 + 300, attempts: 0 });
  const event = { userPoolId: pool, userName: "u", request: { userAttributes: { email, email_verified: "true" }, challengeAnswer: given }, response: {} as any };
  return (await handler(event)).response.answerCorrect;
}
const wrong = async (times: number) => { for (let i = 0; i < times; i++) expect(await answer("000000")).toBe(false); };

beforeEach(() => {
  store.clear();
  now = NOON;
  counterDown = false;
  warned = [];
  jest.spyOn(Date, "now").mockImplementation(() => now);
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation((l: any) => void warned.push(JSON.parse(l)));
});
afterEach(() => jest.restoreAllMocks());

describe("wrong login codes are limited per pool and address", () => {
  it("20 errors, fresh codes or not, cost nothing: the right code still opens", async () => {
    await wrong(20);
    expect(await answer("123456")).toBe(true);
    expect(warned).toEqual([]);
  });

  it("past 20, three answers per 15 minutes are compared; the next is refused even right — and opens at the next window", async () => {
    await wrong(23);
    expect(await answer("123456")).toBe(false);
    expect(warned).toEqual([expect.objectContaining({ type: "otp_errors_limited", pool: "pool-a", today: 24, inWindow: 4 })]);
    expect(JSON.stringify(warned)).not.toContain("jo@acme.fr");
    now += 900_000;
    expect(await answer("123456")).toBe(true);
  });

  it("answers refused do not lengthen the wait, and the next day starts afresh", async () => {
    await wrong(200);
    now += 900_000;
    expect(await answer("123456")).toBe(true);
    now += 86_400_000;
    await wrong(20);
    expect(await answer("123456")).toBe(true);
  });

  it("answers sent together are limited too", async () => {
    await Promise.all(Array.from({ length: 100 }, () => answer("000000")));
    expect(warned).toHaveLength(100 - 23);
  });

  it("another address and another pool are not concerned; the address is one whatever its case", async () => {
    await wrong(23);
    expect(await answer("123456", "pool-a", "ana@acme.fr")).toBe(true);
    expect(await answer("123456", "pool-b")).toBe(true);
    expect(await answer("123456", "pool-a", "Jo@Acme.fr")).toBe(false);
  });

  it("right codes are never counted: thirty sign-ins in a day", async () => {
    for (let i = 0; i < 30; i++) expect(await answer("123456")).toBe(true);
    expect(warned).toEqual([]);
  });

  it("a counter that cannot be written refuses the answer, as an unreadable code does", async () => {
    counterDown = true;
    expect(await answer("123456")).toBe(false);
  });
});

export {};
