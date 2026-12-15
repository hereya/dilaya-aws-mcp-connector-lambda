import { makeHandler, req, routerSource, HOST, ORG } from "./helpers";

describe("apphost router", () => {
  // --- over the monthly allowance (x = 2) -----------------------------------
  //
  // The connector still writes x = 2 for an org past its month. Until 0.1.184
  // the edge answered a stop page; since 0.1.185 a limit refuses only the
  // excess, so the flag changes NOTHING here: the frontend authorizer holds the
  // reduced rate.

  it.each([
    ["a dynamic page", { o: ORG, a: "shop" }, "/"],
    ["a static section", { o: ORG, a: "shop", p: ["/"] }, "/index.html"],
    ["a static asset", { o: ORG, a: "shop" }, "/static/app.css"],
    ["a redirect host", { o: ORG, a: "shop", r: "www.acme.com" }, "/"],
  ])("x = 2 leaves %s exactly as without the flag", async (_what, entry, path) => {
    const run = (e: object) =>
      makeHandler({ [HOST]: JSON.stringify(e) }).handler(req(HOST, path));
    const flagged = await run({ ...entry, x: 2 });
    expect(flagged.statusCode).not.toBe(429);
    expect(JSON.stringify(flagged)).toBe(JSON.stringify(await run(entry)));
  });

  it("x = 1 still stops the site, with the PAUSE page", async () => {
    const { handler } = makeHandler({
      [HOST]: JSON.stringify({ o: ORG, a: "shop", x: 1 }),
    });
    const out = await handler(req(HOST, "/"));
    expect(out.statusCode).toBe(429);
    expect(out.body).toContain("en pause");
  });

  it("the page cannot carry a raw apostrophe — it would terminate the emitted JS string", async () => {
    // The generated function body is a single-quoted JS literal produced from a
    // TS template literal. On 2026-08-29 a plain ' inside it was re-emitted raw
    // and broke the function for EVERY tenant site; neither tsc nor synth saw
    // it. Evaluating the function at all is what proves it, and this asserts
    // the property directly so a page added later cannot reintroduce it.
    const src = routerSource();
    // The page is one single-quoted literal. A raw apostrophe anywhere inside
    // would close it early, so the literal would stop before its own </main>.
    const pages = src.match(/'<!doctype html[^']*'/g) ?? [];
    expect(pages.length).toBe(1);
    for (const page of pages) expect(page).toContain("</main>");
  });

  it("an org that is NOT paused is untouched by the branch", async () => {
    const { handler } = makeHandler({ [HOST]: JSON.stringify({ o: ORG, a: "shop" }) });
    const out = await handler(req(HOST, "/"));
    expect(out.statusCode).toBeUndefined();
    expect(out.uri).toBe(`/o/${ORG}/shop/site/`);
  });

  // /static/* is served from S3 by its own cache behavior. It must pause too,
  // and it is the path most likely to be forgotten because it returns before
  // most of the function's body runs.
  it("pauses /static/* as well", async () => {
    const { handler } = makeHandler({
      [HOST]: JSON.stringify({ o: ORG, a: "shop", x: 1 }),
    });
    expect((await handler(req(HOST, "/static/app.css"))).statusCode).toBe(429);
  });
});
