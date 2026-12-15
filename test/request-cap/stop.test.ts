// Past 120 % of a monthly allowance an org's sites STOP (owner's decision,
// 2026-12-15). The edge does it for everything (x = 2, allowance.test.ts in
// apphost-router-behavior); the authorizer does the same for what reaches it,
// without waiting for the edge flag to be refreshed.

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

import { STOP_PAGE_ALLOWANCE } from "../../lib/stack/app-content/router-stop-pages";
import { ORG, capSuiteSetup, load, siteEvent, state } from "./helpers";

const PAGE = `/o/${ORG}/app1/site/x`;
const frontEvent = (path: string) => ({
  ...siteEvent(path),
  routeKey: "ANY /o/{orgId}/{app}/site/{proxy+}",
});

describe("stop past 120 % of the monthly allowance", () => {
  const capLines = capSuiteSetup();
  const ok = async (a: any) => (await a.handler(siteEvent(PAGE))).isAuthorized;

  test("requests: at 120 % still the reduced rate, one past it everything is refused", async () => {
    const a = load();
    state.orgCount = 1_200_000;
    expect(await ok(a)).toBe(true);
    expect(state.slow.size).toBe(1);
    state.slow.clear();
    state.orgCount = 1_200_001;
    expect(await ok(a)).toBe(false); // the very first request of the minute
    expect(state.slow.size).toBe(0); // no reduced rate to count any more
    expect(capLines()).toHaveLength(1);
    expect(capLines()[0]).toMatchObject({ action: "stopped", cause: "requests", margin: 1.2, cap: 1_000_000 });
  });

  test("the edge count alone stops it too", async () => {
    state.edgeCount = 1_200_001;
    expect(await ok(load())).toBe(false);
  });

  test("bandwidth: same line", async () => {
    state.bandwidthGb = 100;
    state.edgeBytes = 120e9;
    expect(await ok(load())).toBe(true);
    state.edgeBytes = 120e9 + 1;
    expect(await ok(load())).toBe(false);
    expect(capLines()[0]).toMatchObject({ action: "stopped", cause: "bandwidth", cap: 100e9 });
  });

  test("bandwidth past the stop line wins over requests that are only past the first", async () => {
    state.orgCount = 1_100_000;
    state.bandwidthGb = 100;
    state.edgeBytes = 130e9;
    expect(await ok(load())).toBe(false);
    expect(capLines()[0]).toMatchObject({ action: "stopped", cause: "bandwidth" });
  });

  test("fails towards serving: no cap, unreadable cap, unreadable or garbled count", async () => {
    state.orgCount = 999_000_000;
    state.orgCap = null;
    expect(await ok(load())).toBe(true);
    state.orgCap = 1_000_000;
    state.capLookupThrows = true;
    expect(await ok(load())).toBe(true);
    state.capLookupThrows = false;
    state.counterThrows = true;
    expect(await ok(load())).toBe(true);
    state.counterThrows = false;
    state.orgCount = NaN;
    state.bandwidthGb = 100;
    state.edgeBytes = NaN;
    expect(await ok(load())).toBe(true);
    expect(capLines()).toHaveLength(0);
  });

  test("through the front door: the edge's own page, status and Retry-After", async () => {
    state.orgCount = 1_200_001;
    const res = await load().handler(frontEvent(PAGE));
    expect(res.statusCode).toBe(429);
    expect(res.body).toBe(STOP_PAGE_ALLOWANCE);
    expect(res.headers).toEqual({
      "cache-control": "no-store",
      "retry-after": "3600",
      "content-type": "text/html; charset=utf-8",
    });
  });

  test("a script path gets JSON, same status", async () => {
    state.orgCount = 1_200_001;
    const res = await load().handler(frontEvent(`/o/${ORG}/app1/site/api/orders`));
    expect(res.statusCode).toBe(429);
    expect(JSON.parse(res.body).message).toContain("monthly traffic allowance");
  });
});
