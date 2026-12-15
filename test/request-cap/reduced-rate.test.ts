// Between 105 % and 120 % of its month an org is SLOWED, not stopped: 60
// requests a minute for the whole org, and only what is beyond that is refused,
// until the next minute. Requests and bandwidth alike. Past 120 %: stop.test.ts.

jest.mock("@aws-sdk/client-secrets-manager", () => require("./helpers").secretsManagerMock(), {
  virtual: true,
});
jest.mock("@aws-sdk/client-dynamodb", () => require("./helpers").dynamodbMock(), {
  virtual: true,
});
jest.mock("@aws-sdk/client-ssm", () => require("./helpers").ssmMock(), { virtual: true });
jest.mock("@aws-sdk/lib-dynamodb", () => require("./helpers").libDynamodbMock(), {
  virtual: true,
});

import { ORG, capSuiteSetup, fillMinute, load, siteEvent, state } from "./helpers";

const PAGE = `/o/${ORG}/app1/site/x`;
const frontEvent = (path: string) => ({
  ...siteEvent(path),
  routeKey: "ANY /o/{orgId}/{app}/site/{proxy+}",
});

describe("reduced rate past the monthly allowance", () => {
  const capLines = capSuiteSetup();
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date("2026-12-15T10:00:10Z") });
    state.orgCount = 1_050_001;
  });
  afterEach(() => jest.useRealTimers());

  async function served(a: any, n: number, path = PAGE) {
    let ok = 0;
    for (let i = 0; i < n; i += 1) if ((await a.handler(siteEvent(path))).isAuthorized) ok += 1;
    return ok;
  }

  test("60 requests a minute are served, only the rest is refused", async () => {
    const a = load();
    expect(await served(a, 60)).toBe(60);
    expect(capLines()).toHaveLength(0); // nothing refused, nothing to alarm on
    expect(await served(a, 5)).toBe(0);
    expect(capLines()).toHaveLength(5);
  });

  test("the rate is the ORG's: two apps share it", async () => {
    const a = load();
    expect(await served(a, 40)).toBe(40);
    expect(await served(a, 40, `/o/${ORG}/app2/site/x`)).toBe(20);
  });

  test("the next minute starts from zero", async () => {
    const a = load();
    expect(await served(a, 61)).toBe(60);
    jest.setSystemTime(new Date("2026-12-15T10:01:00Z"));
    expect(await served(a, 61)).toBe(60);
  });

  test("an org under its allowance never touches the reduced-rate counter", async () => {
    const a = load();
    state.orgCount = 500_000;
    expect(await served(a, 100)).toBe(100);
    expect(state.slow.size).toBe(0);
  });

  test("a counter failure refuses nobody", async () => {
    const a = load();
    state.slowThrows = true;
    expect(await served(a, 100)).toBe(100);
  });

  test("bandwidth past its allowance gets the same treatment, same 5% margin", async () => {
    state.orgCount = 10;
    state.bandwidthGb = 100;
    state.edgeBytes = 105e9; // exactly the margin: still full speed
    expect(await served(load(), 100)).toBe(100);
    state.edgeBytes = 105e9 + 1;
    expect(await served(load(), 100)).toBe(60);
    expect(capLines()[0]).toMatchObject({ cause: "bandwidth", cap: 100e9, hits: 61 });
  });

  test("no bandwidth cap = unlimited, and a missing byte count slows nobody", async () => {
    state.orgCount = 10;
    state.edgeBytes = 999e12;
    expect(await served(load(), 70)).toBe(70);
    state.bandwidthGb = 100;
    state.edgeBytes = undefined;
    expect(await served(load(), 70)).toBe(70);
  });

  test("through the front door the visitor reads an honest, uncached 429", async () => {
    const a = load();
    fillMinute();
    const res = await a.handler(frontEvent(PAGE));
    expect(res.statusCode).toBe(429);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["retry-after"]).toBe("50"); // 10 s into the minute
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.body).toContain("Réessayez dans une minute");
    expect(res.body).toContain("try again in a minute");
    expect(res.body).not.toMatch(/forfait|plafond|allowance/i);
  });

  test("a script path gets JSON", async () => {
    const a = load();
    fillMinute();
    const res = await a.handler(frontEvent(`/o/${ORG}/app1/site/api/orders`));
    expect(res.statusCode).toBe(429);
    expect(JSON.parse(res.body).message).toContain("Try again in a minute");
  });
});
