// The sandbox control server (inside the MicroVM). Port 8080: a small JSON API over the
// workspace — files, search, exec, render check — reached ONLY through the MicroVM's
// authenticated endpoint (Lambda's proxy checks the X-aws-proxy-auth token before forwarding).
// Port 9000: lifecycle hooks (/aws/lambda-microvms/runtime/v1/*). No dependency but Playwright.
// Outbound network: the agent's commands (and the render-check browser) run inside a network
// namespace with only loopback; their one way out is a proxy to the npm registry (egress.mjs).
// Contract mirrored by the connector's adapter (src/sandbox/aws-microvm.ts): POST /v1/<op>
// with a JSON body → 200 {result} or 4xx/5xx {error:{code,message}}.
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { AGENT_PROXY_ENV, agentCommand, diagnostics, egressPolicyActive, nsWrapper, startAgentNetns, startEgressProxy } from "./egress.mjs";
import { serveWorkspace } from "./static.mjs";
import { ownTree } from "./fsown.mjs";
import { Fail, lexical } from "./fsops.mjs";
import { fileWorker } from "./fsworker.mjs";

const WS = process.env.WORKSPACE || "/workspace";
// Commands run as the unprivileged `agent` user (setpriv, inside the locked namespace) when the
// server is root — always, in the VM.
const UID = 1001;
const OUT_MAX = 8000;
let ready = false;

// Lexical check only, for exec's cwd and the render check's page: both run as the agent. The file
// tool's own paths are checked (and its files touched) in the file worker, as the agent too.
const resolve = (p, allowRoot = false) => lexical(WS, p, allowRoot);
const rel = (abs) => path.relative(WS, abs);
const tail = (t) => (t.length <= OUT_MAX ? { text: t, truncated: false } : { text: `[… ${t.length - OUT_MAX} characters cut]\n${t.slice(-OUT_MAX)}`, truncated: true });

// The file tool (list/read/write/edit/delete/search): performed by the file worker (fsworker.mjs),
// a process running as the agent user, so the kernel confines it to what the agent may touch.
const files = fileWorker(agentCommand, WS);
const fileOp = (op) => (args) => files.call(op, args);

function exec({ cmd, timeoutMs, cwd }) {
  const t = Math.min(Math.max(Number(timeoutMs) || 120_000, 1000), 300_000);
  const dir = cwd ? resolve(cwd) : WS;
  return new Promise((done) => {
    const started = Date.now();
    let file, args;
    try { [file, args] = agentCommand(cmd); } catch (e) { return done({ exitCode: -1, stdout: "", stderr: String(e.message), durationMs: 0, truncated: false, timedOut: false }); }
    const child = spawn(file, args, { cwd: dir, env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/home/agent", CI: "1", PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH, ...AGENT_PROXY_ENV }, detached: true });
    let out = "", err = "", timedOut = false;
    child.stdout.on("data", (d) => { out = (out + d).slice(-OUT_MAX * 4); });
    child.stderr.on("data", (d) => { err = (err + d).slice(-OUT_MAX * 4); });
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid, "SIGKILL"); } catch {} }, t);
    child.on("close", (code) => {
      clearTimeout(timer);
      const o = tail(out), e = tail(err);
      done({ exitCode: code ?? -1, stdout: o.text, stderr: e.text, durationMs: Date.now() - started, truncated: o.truncated || e.truncated, timedOut });
    });
  });
}

// The image installs Playwright's headless SHELL only; executablePath() names the full Chromium.
async function headlessShell(chromium) {
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH || "/opt/pw-browsers";
  const dir = (await fs.readdir(root).catch(() => [])).find((d) => d.startsWith("chromium_headless_shell-"));
  return dir ? path.join(root, dir, "chrome-linux", "headless_shell") : chromium.executablePath();
}

async function renderCheck({ url, path: p }) {
  const { chromium } = await import("playwright");
  // A workspace page is served over http (static.mjs, inside the namespace): over file:// its own
  // separate scripts are blocked as cross-origin.
  const page0 = url ? null : rel(resolve(p || "index.html"));
  const srv = page0 === null ? null : await serveWorkspace(agentCommand, WS);
  const target = url ? String(url) : `http://127.0.0.1:${srv.port}/${page0.split("/").map(encodeURIComponent).join("/")}`;
  // The browser runs INSIDE the agent's namespace (a wrapper around the real binary): it reaches
  // the agent's own dev servers on localhost and nothing else. It renders only the agent's OWN work
  // (a workspace file or a local dev server) and still aborts and reports any request leaving it.
  if (url && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(target)) throw new Fail("INVALID_PATH", "url must be a local dev server (http://localhost:<port>/…)");
  let browser;
  try { browser = await chromium.launch({ args: ["--no-sandbox"], executablePath: nsWrapper(await headlessShell(chromium)) }); } catch (e) { srv?.stop(); throw e; }
  try {
    const page = await browser.newPage();
    const errors = [];
    const blocked = new Set();
    await page.route("**/*", (r) => {
      const u = r.request().url();
      if (/^(file:|data:|blob:|about:)/.test(u) || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(u)) return r.continue();
      try { blocked.add(new URL(u).host); } catch {}
      return r.abort();
    });
    page.on("console", (m) => { if (m.type() === "error") errors.push(m.text().slice(0, 300)); });
    page.on("pageerror", (e) => errors.push(String(e.message).slice(0, 300)));
    const res = await page.goto(target, { waitUntil: "load", timeout: 30_000 });
    await page.waitForTimeout(500);
    const status = res ? res.status() : 200;
    return { ok: status < 400 && errors.length === 0, consoleErrors: errors.slice(0, 20), blockedHosts: [...blocked].slice(0, 20) };
  } finally { await browser.close(); srv?.stop(); }
}

const OPS = {
  list: fileOp("list"),
  read: fileOp("read"),
  write: fileOp("write"),
  edit: fileOp("edit"),
  delete: fileOp("delete"),
  search: fileOp("search"),
  exec,
  "render-check": renderCheck,
};

function body(req) {
  return new Promise((ok, ko) => {
    let n = 0; const chunks = [];
    req.on("data", (c) => { n += c.length; if (n > 2_000_000) { ko(new Fail("TOO_LARGE", "request too large")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => { try { ok(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}); } catch { ko(new Fail("INVALID_INPUT", "invalid JSON")); } });
  });
}
const send = (res, status, obj) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };

http.createServer(async (req, res) => {
  const op = req.method === "POST" && req.url?.startsWith("/v1/") ? req.url.slice(4) : null;
  if (req.method === "GET" && req.url === "/health") return send(res, 200, { ok: ready });
  if (!op || !Object.hasOwn(OPS, op)) return send(res, 404, { error: { code: "NOT_FOUND", message: "unknown operation" } });
  try { send(res, 200, { result: await OPS[op](await body(req)) }); }
  catch (e) { send(res, e instanceof Fail ? e.status : 500, { error: { code: e instanceof Fail ? e.code : "INTERNAL", message: String(e.message).slice(0, 300) } }); }
}).listen(8080, "0.0.0.0");

// Lifecycle hooks (port 9000, separate server so /suspend answers even when the API is busy).
const HOOK = "/aws/lambda-microvms/runtime/v1/";
http.createServer(async (req, res) => {
  const hook = req.url?.startsWith(HOOK) ? req.url.slice(HOOK.length) : "";
  if (hook === "ready") return send(res, ready ? 200 : 503, { ready });
  if (hook === "validate") {
    try {
      const r = await exec({ cmd: "node --version && npm --version && git --version", timeoutMs: 20_000 });
      // The lock must hold: as the agent, a direct request to the web has to FAIL.
      const leak = await exec({ cmd: "curl -s -o /dev/null --max-time 5 https://example.com", timeoutMs: 15_000 });
      const ok = r.exitCode === 0 && egressPolicyActive() && leak.exitCode !== 0;
      return send(res, ok ? 200 : 500, { ok });
    }
    catch { return send(res, 500, { ok: false }); }
  }
  if (hook === "run" || hook === "resume") { try { await startAgentNetns(); } catch { return send(res, 500, { ok: false }); } }
  // run / resume / suspend / terminate: nothing to drain — the workspace lives on the VM's disk,
  // which the snapshot keeps across suspend/resume.
  send(res, 200, { ok: true });
}).listen(9000, "0.0.0.0");

await fs.mkdir(WS, { recursive: true });
await fs.chown(WS, UID, UID).catch(() => {});
if (process.getuid?.() === 0) {
  // Before anything can run as the agent: hand it any workspace entry an earlier root writer left.
  try { await ownTree(WS, UID); } catch (e) { console.error(`workspace ownership repair failed: ${e.message}`); }
  try { console.log(JSON.stringify({ type: "sandbox_diag", ...diagnostics() })); } catch {}
  try { startEgressProxy(); await startAgentNetns(); ready = true; }
  catch (e) { console.error(`egress lock NOT applied, staying unready: ${e.message}`); }
} else ready = true; // local tests outside the VM
