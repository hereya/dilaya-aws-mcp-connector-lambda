// The monthly allowance: which orgs are past it, and what is written down.
//
// Until 0.1.184 crossing the line stopped the org's sites until the 1st. Since
// 0.1.185 only the excess over a reduced rate is refused — reduced-rate.test.ts
// holds that half. Here the minute's reduced rate is already used up
// (`fillMinute`), so a refusal means "this org is past its month".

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

import { ORG, capSuiteSetup, fillMinute, load, orgCounterWrites, siteEvent, state } from "./helpers";

describe("monthly request cap", () => {
  const capLines = capSuiteSetup();
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date("2026-12-15T10:00:10Z") });
    fillMinute();
  });
  afterEach(() => jest.useRealTimers());

  test("counts the org's month in ONE atomic write, not a sum over apps", async () => {
    const a = load();
    await a.handler(siteEvent(`/o/${ORG}/app1/site/x`));
    const w = orgCounterWrites();
    expect(w).toHaveLength(1);
    const month = new Date().toISOString().slice(0, 16).slice(0, 7);
    expect(w[0].input.Key.pk).toBe(`reqcountorg#${ORG}#${month}`);
    expect(w[0].input.UpdateExpression).toContain("ADD");
    // Reads its own result — summing per-app rows would be N reads per request.
    // ALL_NEW rather than UPDATED_NEW so the edge count written by the
    // connector rides back on the same write (t_b8f659db595c).
    expect(w[0].input.ReturnValues).toBe("ALL_NEW");
  });

  test("well under the cap, the request is served", async () => {
    const a = load();
    state.orgCount = 500_000;
    const res = await a.handler(siteEvent(`/o/${ORG}/app1/site/x`));
    expect(res.isAuthorized).toBe(true);
    expect(capLines()).toHaveLength(0);
  });

  // The 5% margin is Jonatan's and it does real work: a month's counter is an
  // approximation (best-effort writes), so acting at exactly 100% would slow
  // some customers early on a number that is not exact to the request.
  test("AT the cap it still serves — the 5% margin is deliberate", async () => {
    const a = load();
    state.orgCount = 1_000_000;
    expect((await a.handler(siteEvent(`/o/${ORG}/app1/site/x`))).isAuthorized).toBe(true);
    state.orgCount = 1_049_000;
    expect((await a.handler(siteEvent(`/o/${ORG}/app1/site/x`))).isAuthorized).toBe(true);
  });

  test("past the margin, the excess is refused and the refusal is written down", async () => {
    const a = load();
    state.orgCount = 1_050_001;
    const res = await a.handler(siteEvent(`/o/${ORG}/app1/site/api/x`));
    expect(res.isAuthorized).toBe(false);
    const line = capLines()[0];
    expect(line.org).toBe(ORG);
    expect(line.count).toBe(1_050_001);
    expect(line).toMatchObject({ cap: 1_000_000, cause: "requests", hits: 61, limit: 60 });
  });

  // `null` is UNLIMITED — a decision, not a gap. Misreading it capped Dilaya's
  // own admin org for ten minutes on 2026-08-28.
  test("an org with NO cap is never slowed, however high the count", async () => {
    const a = load();
    state.orgCap = null;
    state.orgCount = 999_000_000;
    expect((await a.handler(siteEvent(`/o/${ORG}/app1/site/x`))).isAuthorized).toBe(true);
    expect(capLines()).toHaveLength(0);
  });

  test("...but it is still COUNTED, so the figure exists the day it is capped", async () => {
    const a = load();
    state.orgCap = null;
    await a.handler(siteEvent(`/o/${ORG}/app1/site/x`));
    expect(orgCounterWrites()).toHaveLength(1);
  });

  // A lookup we cannot make must never be the reason a visitor is refused.
  test("an unreadable cap refuses nobody", async () => {
    const a = load();
    state.capLookupThrows = true;
    state.orgCount = 999_000_000;
    expect((await a.handler(siteEvent(`/o/${ORG}/app1/site/x`))).isAuthorized).toBe(true);
  });

  test("an unwritable counter refuses nobody", async () => {
    const a = load();
    state.counterThrows = true;
    expect((await a.handler(siteEvent(`/o/${ORG}/app1/site/x`))).isAuthorized).toBe(true);
  });
});
