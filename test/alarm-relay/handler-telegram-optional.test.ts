// --- The handler with Telegram unset (2026-12-14) ----------------------------
// Telegram is being cut by unsetting its inputs; the wake (→ console thread)
// stays. With the Telegram env empty the handler must not read SSM, must not
// call Telegram, must not throw for it — and must still wake the agent and
// still FAIL when the wake fails.
describe("alarm-relay handler: Telegram is optional, the wake is not", () => {
  const ssmPath = "@aws-sdk/client-ssm";
  const lambdaPath = "@aws-sdk/client-lambda";
  const ENV_KEYS = ["TELEGRAM_TOKEN_PARAM", "TELEGRAM_CHAT_ID", "CONNECTOR_FUNCTION_NAME"];

  function load(opts: {
    env: Record<string, string>;
    ssm?: () => Promise<unknown>;
    invoke?: () => Promise<unknown>;
  }) {
    const calls = { ssm: 0, invoke: 0, fetch: 0 };
    jest.resetModules();
    jest.doMock(
      ssmPath,
      () => ({
        SSMClient: class {
          async send() {
            calls.ssm++;
            return opts.ssm ? opts.ssm() : { Parameter: { Value: "bot-token" } };
          }
        },
        GetParameterCommand: class {
          constructor(readonly input: unknown) {}
        },
      }),
      { virtual: true },
    );
    jest.doMock(
      lambdaPath,
      () => ({
        LambdaClient: class {
          async send() {
            calls.invoke++;
            if (opts.invoke) return opts.invoke();
            return { StatusCode: 200, Payload: new TextEncoder().encode('{"ok":true}') };
          }
        },
        InvokeCommand: class {
          constructor(readonly input: unknown) {}
        },
      }),
      { virtual: true },
    );
    (global as any).fetch = jest.fn(async () => {
      calls.fetch++;
      return { ok: true, status: 200, text: async () => "" };
    });
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    for (const k of ENV_KEYS) process.env[k] = opts.env[k] ?? "";
    const { handler } = require("../../lib/alarm-relay/index.js");
    return { handler, calls };
  }

  const EVENT = {
    Records: [
      {
        Sns: {
          Message: JSON.stringify({
            AlarmName: "p-stack-SomeAlarm",
            NewStateValue: "ALARM",
            OldStateValue: "OK",
            StateChangeTime: "2026-12-14T10:00:00.000+0000",
          }),
        },
      },
    ],
  };
  const savedFetch = (global as any).fetch;

  afterEach(() => {
    jest.restoreAllMocks();
    jest.dontMock(ssmPath);
    jest.dontMock(lambdaPath);
    (global as any).fetch = savedFetch;
    for (const k of ENV_KEYS) delete process.env[k];
  });

  test("wake only: no SSM read, no Telegram call, the connector is invoked", async () => {
    const { handler, calls } = load({ env: { CONNECTOR_FUNCTION_NAME: "connector-fn" } });
    await expect(handler(EVENT)).resolves.toEqual({ ok: true });
    expect(calls).toEqual({ ssm: 0, invoke: 1, fetch: 0 });
  });

  test("wake only: a failed wake still fails the invocation", async () => {
    const { handler } = load({
      env: { CONNECTOR_FUNCTION_NAME: "connector-fn" },
      invoke: async () => {
        throw new Error("boom");
      },
    });
    await expect(handler(EVENT)).rejects.toThrow("boom");
  });

  test("half a Telegram pair counts as no Telegram", async () => {
    const { handler, calls } = load({
      env: { TELEGRAM_TOKEN_PARAM: "/x/token", CONNECTOR_FUNCTION_NAME: "connector-fn" },
    });
    await expect(handler(EVENT)).resolves.toEqual({ ok: true });
    expect(calls).toEqual({ ssm: 0, invoke: 1, fetch: 0 });
  });

  test("both halves: Telegram is sent AND the agent woken", async () => {
    const { handler, calls } = load({
      env: { TELEGRAM_TOKEN_PARAM: "/x/token", TELEGRAM_CHAT_ID: "1", CONNECTOR_FUNCTION_NAME: "connector-fn" },
    });
    await expect(handler(EVENT)).resolves.toEqual({ ok: true });
    expect(calls).toEqual({ ssm: 1, invoke: 1, fetch: 1 });
  });

  test("Telegram only: unchanged — sent, no wake", async () => {
    const { handler, calls } = load({ env: { TELEGRAM_TOKEN_PARAM: "/x/token", TELEGRAM_CHAT_ID: "1" } });
    await expect(handler(EVENT)).resolves.toEqual({ ok: true });
    expect(calls).toEqual({ ssm: 1, invoke: 0, fetch: 1 });
  });

  // It used to read the token at the top of the handler: an SSM error then
  // threw before any record — the wake never ran.
  test("an SSM failure no longer suppresses the wake (it still fails the run)", async () => {
    const { handler, calls } = load({
      env: { TELEGRAM_TOKEN_PARAM: "/x/token", TELEGRAM_CHAT_ID: "1", CONNECTOR_FUNCTION_NAME: "connector-fn" },
      ssm: async () => {
        throw new Error("ssm down");
      },
    });
    await expect(handler(EVENT)).rejects.toThrow("ssm down");
    expect(calls.invoke).toBe(1);
    expect(calls.fetch).toBe(0);
  });
});

// A module of its own: its names never meet those of another test file.
export {};
