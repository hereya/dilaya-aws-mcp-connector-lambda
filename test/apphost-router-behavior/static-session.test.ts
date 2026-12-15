import { createHmac } from "crypto";
import { makeHandler, req, routerSource, HOST, ORG } from "./helpers";

// Static sections of a site the platform closes are served from storage: the
// router itself asks for the signed site cookie. The signer is the auth Lambda's
// real one, so the two halves cannot drift apart.
const SECRET = { appContentOriginSecret: "origin-secret-a" };
const REGIONS = { appContentRegionOrigins: "ca-central-1:app-ca.dilaya.eu:a-long-enough-static-assets-bucket-name-abcdefghijkl.s3.ca-central-1.amazonaws.com" };
const derive = (secret: string) => createHmac("sha256", secret).update("site-session-v1").digest("base64url");
const inAnHour = () => Math.floor(Date.now() / 1000) + 3600;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { siteCookieValue } = require("../../lib/auth-lambda/site-cookie.js");
function issued(exp = inAnHour(), app = "shop", secret = SECRET.appContentOriginSecret): string {
  process.env.SITE_SESSION_KEY = derive(secret);
  try {
    return siteCookieValue(ORG, app, `h.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.s`);
  } finally {
    delete process.env.SITE_SESSION_KEY;
  }
}
const site = (extra: Record<string, unknown> = {}) => ({ [HOST]: JSON.stringify({ o: ORG, a: "shop", auth: 1, p: ["/docs"], ...extra }) });
const visit = (uri: string, cookie?: string) => {
  const r = req(HOST, uri) as any;
  r.request.cookies = { dilaya_id_token: { value: "x" }, ...(cookie === undefined ? {} : { dilaya_site: { value: cookie } }) };
  return r;
};
const served = `/_appsite/${ORG}/shop/docs/index.html`;

describe("apphost router — static sections of a closed site", () => {
  it("are served with the cookie the sign-in issued", async () => {
    const { handler, cf } = makeHandler(site(), SECRET);
    expect((await handler(visit("/docs/a", issued()))).uri).toBe(served);
    expect(cf.lastOrigin).toBeDefined();
  });

  it("without one, or past its time: to the login page, which renews (s=1), keeping where they were", async () => {
    const { handler, cf } = makeHandler(site(), SECRET);
    for (const cookie of [undefined, "", "x", "a.b.c", "NaN.x", issued(inAnHour() - 7200)]) {
      const out = await handler(visit("/docs/a", cookie));
      expect([out.statusCode, out.headers.location.value]).toEqual([302, "/auth/login?s=1#r=" + encodeURIComponent("/docs/a")]);
      expect(out.headers["cache-control"].value).toBe("no-store");
    }
    expect(cf.lastOrigin).toBeUndefined();
  });

  it("in date but not ours — another app's, another key's, changed: to the login page, which asks for a sign-in (s=2)", async () => {
    const { handler } = makeHandler(site(), SECRET);
    const good = issued();
    const later = `${inAnHour() + 999}.${good.split(".")[1]}`;
    for (const cookie of [issued(inAnHour(), "blog"), issued(inAnHour(), "shop", "another"), later, good + "x", good.slice(0, -1), `${inAnHour()}.`]) {
      const out = await handler(visit("/docs/a", cookie));
      expect([cookie, out.headers?.location?.value]).toEqual([cookie, "/auth/login?s=2#r=" + encodeURIComponent("/docs/a")]);
    }
  });

  it("the staging host asks for the same cookie: sign-in is shared", async () => {
    const { handler } = makeHandler(site({ e: "s" }), SECRET);
    expect((await handler(visit("/docs/a", issued()))).uri).toBe(`/_appsite/${ORG}/shop--stg/docs/index.html`);
    expect((await handler(visit("/docs/a"))).statusCode).toBe(302);
  });

  it("while the origin secret rotates, both keys open; then only the current one", async () => {
    const rotating = makeHandler(site(), { appContentOriginSecret: "origin-secret-b", appContentOriginSecretPrevious: "origin-secret-a" });
    for (const s of ["origin-secret-a", "origin-secret-b"]) expect((await rotating.handler(visit("/docs/a", issued(inAnHour(), "shop", s)))).uri).toBe(served);
    const done = makeHandler(site(), { appContentOriginSecret: "origin-secret-b" });
    expect((await done.handler(visit("/docs/a", issued()))).statusCode).toBe(302);
  });

  it("asks nothing of an open site, a declared public section, /static/*, or a dynamic page (the authorizer's)", async () => {
    const open = makeHandler(site({ auth: undefined }), SECRET);
    expect((await open.handler(req(HOST, "/docs/a"))).uri).toBe(served);
    const { handler } = makeHandler(site({ pub: ["/docs"] }), SECRET);
    expect((await handler(req(HOST, "/docs/a"))).uri).toBe(served);
    expect((await handler(req(HOST, "/static/logo.png"))).uri).toBe(`/_appstatic/${ORG}/shop/logo.png`);
    expect((await handler(visit("/orders"))).uri).toBe(`/o/${ORG}/shop/site/orders`);
    expect((await handler(req(HOST, "/docs.html"))).headers.location.value).toBe("/auth/login#r=%2Fdocs.html");
  });

  it("without an origin secret nothing is emitted; with two keys and a second region the code stays under 10 KB", () => {
    expect(routerSource()).not.toContain("crypto");
    const largest = routerSource({ ...REGIONS, appContentOriginSecret: "origin-secret-b", appContentOriginSecretPrevious: "origin-secret-a" });
    expect(Buffer.byteLength(largest, "utf8")).toBeLessThan(9.7 * 1024);
    if (process.env.PRINT_SIZE) console.log("router bytes", Buffer.byteLength(routerSource(SECRET)), Buffer.byteLength(largest));
  });
});
