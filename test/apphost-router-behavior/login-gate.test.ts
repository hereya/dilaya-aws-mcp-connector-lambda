import { makeHandler, req, routerSource, HOST, ORG } from "./helpers";

// LOGIN REQUIRED at the edge (t_frontend_auth_default, deploy-pkg 0.1.73).
//
// Jonatan, 2026-09-13: « il faut que dans la création des apps avec frontend
// l'authentification soit le default sauf si c'est explicitement mis public ».
// Found the same evening: a customer's site was public although Claude had
// answered "it is protected now" — enable-auth installed the login page but
// closing the site was the app's own job, and that app never did it. Shape A,
// chosen by button: the PLATFORM closes. This branch is the half that a
// static-mode site can only get here (S3 never reaches the authorizer), and
// the saving for dynamic ones (no Lambda for an anonymous hit).

const entry = (extra: Record<string, unknown> = {}) => ({
  [HOST]: JSON.stringify({ o: ORG, a: "shop", auth: 1, ...extra }),
});
const withCookie = (host: string, uri: string, name = "dilaya_id_token") => {
  const r = req(host, uri) as any;
  r.request.cookies = { [name]: { value: "x" } };
  return r;
};

describe("apphost router — login gate", () => {
  // Where they were rides in the FRAGMENT, never the query (t_login_return_fragment,
  // 0.1.108): four real RateGuardAlarm firings in 23 h (12-13/10) were scanners
  // probing generic paths (/dashboard, /form/, /values.yaml…) that no edge rule
  // can tell from a page; each ?return_url= was its own cache key, so the login
  // page's 60 s cache absorbed none (up to 174 renders a minute, 32 of the auth
  // Lambda's 50 slots). A fragment never reaches the server nor the cache: the
  // anonymous login page becomes ONE entry per site, and N probes cost ONE render.
  it("sends a cookie-less visitor of an enforced site to /auth/login, keeping where they were in the fragment", async () => {
    const { handler, cf } = makeHandler(entry());
    const r = req(HOST, "/orders/42") as any;
    r.request.querystring = { tab: { value: "open" } };
    const out = await handler(r);
    expect(out.statusCode).toBe(302);
    expect(out.headers.location.value).toBe("/auth/login#r=" + encodeURIComponent("/orders/42?tab=open"));
    expect(out.headers.location.value).not.toContain("?");
    expect(out.headers["cache-control"].value).toBe("no-store");
    expect(out.uri).toBeUndefined();
    expect(cf.lastOrigin).toBeUndefined();
  });

  it("every gated path of a site redirects to the SAME login URL before the fragment — one cache key", async () => {
    const { handler } = makeHandler(entry());
    const targets = new Set<string>();
    for (const uri of ["/dashboard", "/form/", "/wrangler.toml", "/values.yaml", "/var/run/secrets/k8s/token"]) {
      const out = await handler(req(HOST, uri));
      expect(out.statusCode).toBe(302);
      targets.add(out.headers.location.value.split("#")[0]);
    }
    expect([...targets]).toEqual(["/auth/login"]);
  });

  it("answers /api/* with 401 JSON instead — an XHR has nowhere to be redirected to", async () => {
    const { handler } = makeHandler(entry());
    const out = await handler(req(HOST, "/api/orders"));
    expect(out.statusCode).toBe(401);
    expect(out.headers["content-type"].value).toContain("application/json");
    expect(JSON.parse(out.body)).toEqual({ error: "login_required" });
  });

  it("lets a visitor WITH a session cookie through to the origin, untouched", async () => {
    const { handler } = makeHandler(entry());
    for (const name of ["dilaya_id_token", "hereya_id_token", "dilaya_agent"]) {
      const out = await handler(withCookie(HOST, "/orders/42", name));
      expect(out.statusCode).toBeUndefined();
      expect(out.uri).toBe(`/o/${ORG}/shop/site/orders/42`);
    }
  });

  // The login flow itself, and the assets the login page needs (its logo).
  it("never gates /auth/* nor /static/*", async () => {
    const { handler } = makeHandler(entry());
    expect((await handler(req(HOST, "/auth/login"))).uri).toBe(`/o/${ORG}/shop/auth/login`);
    expect((await handler(req(HOST, "/static/logo.png"))).uri).toBe(`/_appstatic/${ORG}/shop/logo.png`);
  });

  it("honours the app's declared public prefixes — '/' means the root page only", async () => {
    const { handler } = makeHandler(entry({ pub: ["/menu", "/"] }));
    expect((await handler(req(HOST, "/menu"))).statusCode).toBeUndefined();
    expect((await handler(req(HOST, "/menu/today"))).statusCode).toBeUndefined();
    expect((await handler(req(HOST, "/"))).statusCode).toBeUndefined();
    expect((await handler(req(HOST, "/menus"))).statusCode).toBe(302);
    expect((await handler(req(HOST, "/admin"))).statusCode).toBe(302);
  });

  // The whole point of gating at the edge: a static section is served from
  // S3 and never reaches the frontend authorizer.
  it("gates a STATIC section before the origin swap", async () => {
    const { handler, cf } = makeHandler(entry({ p: ["/"] }));
    const out = await handler(req(HOST, "/about"));
    expect(out.statusCode).toBe(302);
    expect(cf.lastOrigin).toBeUndefined();
    const ok = await handler(withCookie(HOST, "/about"));
    expect(ok.uri).toBe(`/_appsite/${ORG}/shop/index.html`); // no route key → the section index (SPA fallback)
    expect(cf.lastOrigin).toBeDefined();
  });

  it("changes nothing for an entry without the flag (every pre-0.1.73 app)", async () => {
    const { handler } = makeHandler({ [HOST]: JSON.stringify({ o: ORG, a: "shop" }) });
    const out = await handler(req(HOST, "/orders/42"));
    expect(out.statusCode).toBeUndefined();
    expect(out.uri).toBe(`/o/${ORG}/shop/site/orders/42`);
  });

  // Incident 2026-10-06 10:47 (t_closed_site_dotfile_404): a .env scanner sent
  // 347 requests in 3 s to a closed site; every one was redirected to
  // /auth/login, the scanner followed, and the auth Lambda hit its reserved
  // concurrency (117 × 503, alarms). No site serves a dot-path to an
  // anonymous visitor, so the gate answers 404 itself — zero Lambda.
  it("answers a cookie-less dot-path (/.env, /.git/…) with a bare 404, no login redirect", async () => {
    const { handler, cf } = makeHandler(entry({ pub: ["/"] }));
    for (const uri of ["/.env", "/.git/config", "/api/.env", "/app/.aws/credentials"]) {
      const out = await handler(req(HOST, uri));
      expect(out.statusCode).toBe(404);
      expect(out.headers.location).toBeUndefined();
      expect(out.headers["cache-control"].value).toBe("no-store");
    }
    expect(cf.lastOrigin).toBeUndefined();
  });

  // t_dotfile_404_all_sites: the incident's site was closed by its OWN code
  // (no `auth` flag) — the 302 came from the origin, so the dot-path 404 must
  // not depend on the flag.
  it("answers the same 404 on a site WITHOUT the auth flag, and on /auth/ or /static/ dot-paths", async () => {
    const { handler, cf } = makeHandler({ [HOST]: JSON.stringify({ o: ORG, a: "shop" }) });
    for (const uri of ["/.env", "/.git/config", "/auth/.env", "/static/.env"]) {
      expect((await handler(req(HOST, uri))).statusCode).toBe(404);
    }
    expect(cf.lastOrigin).toBeUndefined();
    expect((await handler(req(HOST, "/.well-known/security.txt"))).uri).toBe(`/o/${ORG}/shop/site/.well-known/security.txt`);
    expect((await handler(withCookie(HOST, "/.env"))).uri).toBe(`/o/${ORG}/shop/site/.env`);
  });

  it("keeps /.well-known/* on its usual path, and a signed-in dot-path reaches the app", async () => {
    const { handler } = makeHandler(entry());
    expect((await handler(req(HOST, "/.well-known/security.txt"))).statusCode).toBe(302);
    expect((await handler(req(HOST, "/v1.2/notes"))).statusCode).toBe(302);
    expect((await handler(withCookie(HOST, "/.env"))).uri).toBe(`/o/${ORG}/shop/site/.env`);
  });

  // t_scanner_ext_404 (RateGuardAlarm, 2026-10-12 12:14Z — its first real firing): a
  // scanner probed 282 PHP paths on a closed site in 3 min. Each one was
  // redirected to /auth/login?return_url=<that path>, and since the query string
  // is part of the login page's cache key, the 60 s edge cache absorbed NONE of
  // them (203 misses / 4 hits): every probe ran the auth Lambda until the 60/min
  // brake refused the rest. No Dilaya site serves a server-side script path
  // (14 days of edge logs: not one 200), so the gate answers 404 itself.
  it("answers a cookie-less server-script path (.php, .asp, .jsp, .cgi…) with a bare 404, on every site", async () => {
    const probes = ["/wp-cron.php", "/admin.php7", "/.well-known/wp-login.php", "/wp-includes/images/about.PhP",
      "/x/y.aspx", "/old.asp", "/app.jsp", "/cgi-bin/test.cgi", "/old.pl", "/index.cfm", "/view.phtml"];
    for (const site of [entry({ pub: ["/"] }), { [HOST]: JSON.stringify({ o: ORG, a: "shop" }) }]) {
      const { handler, cf } = makeHandler(site);
      for (const uri of probes) {
        const out = await handler(req(HOST, uri));
        expect([uri, out.statusCode]).toEqual([uri, 404]);
        expect(out.headers.location).toBeUndefined();
        expect(out.headers["cache-control"].value).toBe("no-store");
      }
      expect(cf.lastOrigin).toBeUndefined();
    }
  });

  it("keeps the login redirect for ordinary paths, and lets a signed-in .php reach the app", async () => {
    const { handler } = makeHandler(entry());
    for (const uri of ["/orders/42", "/report.pdf", "/php/guide", "/phpinfo", "/notes.php.bak", "/v1.2/notes"]) {
      expect([uri, (await handler(req(HOST, uri))).statusCode]).toEqual([uri, 302]);
    }
    expect((await handler(withCookie(HOST, "/wp-cron.php"))).uri).toBe(`/o/${ORG}/shop/site/wp-cron.php`);
  });

  it("a stopped site stops BEFORE it asks anyone to log in", async () => {
    const { handler } = makeHandler(entry({ x: 1 }));
    expect((await handler(req(HOST, "/"))).statusCode).toBe(429);
  });

  it("a canonical redirect wins over the gate (the target host will gate)", async () => {
    const { handler } = makeHandler(entry({ r: "www.shop.example" }));
    expect((await handler(req(HOST, "/x"))).statusCode).toBe(301);
  });
});

describe("apphost router — code budget", () => {
  // CloudFront Functions are refused above 10 KB. The source is ~9.2 KB WITH
  // its comments; they are stripped at synth, and this is the line that says
  // so — the only symptom of crossing it is a failed deploy.
  it("ships under the CloudFront 10 KB limit, comments stripped", () => {
    const code = routerSource();
    expect(Buffer.byteLength(code, "utf8")).toBeLessThanOrEqual(10 * 1024);
    expect(code).not.toMatch(/^\s*\/\//m);
    // The stripped source still carries every branch.
    for (const s of ["if (e.x && e.x !== 2)", "if (e.r)", "if (e.auth", "if (e.p && e.p.length", "if (e.e === 's')"]) {
      expect(code).toContain(s);
    }
  });
});
