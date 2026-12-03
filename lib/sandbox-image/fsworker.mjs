// The file worker: the process that performs the file tool's operations (fsops.mjs). The control
// server runs as root; it never touches workspace files itself but starts this worker through
// `agentCommand` — as the unprivileged agent user, inside the agent's network namespace — and
// talks to it over stdin/stdout, one JSON message per line: {id, op, args} → {id, result} or
// {id, error: {code, message, status}}. The kernel thereby enforces the agent's own permissions on
// every file access, which no path check alone can guarantee (links swapped mid-operation, hard
// links). Started on first use, restarted after it stops; a call that hangs kills it.
// `node fsworker.mjs <workspace>` runs the worker. Dependency-free.
import readline from "node:readline";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { Fail, fileOps } from "./fsops.mjs";

export const FILE_OPS = ["list", "read", "write", "edit", "delete", "search"];

/** From the control server: a client of the worker started with `agentCommand`. */
export function fileWorker(agentCommand, ws, { timeoutMs = 60_000 } = {}) {
  const self = fileURLToPath(import.meta.url);
  let child = null, seq = 0;
  const pending = new Map(); // id → { ok, ko, timer, c }
  const kill = (c) => { try { process.kill(-c.pid, "SIGKILL"); } catch {} };
  const drop = (c, err) => {
    if (child === c) child = null;
    for (const [id, p] of pending) if (p.c === c) { pending.delete(id); clearTimeout(p.timer); p.ko(err); }
  };
  function start() {
    const [file, args] = agentCommand(`exec ${JSON.stringify(process.execPath)} ${JSON.stringify(self)} ${JSON.stringify(ws)}`);
    const c = spawn(file, args, { detached: true, stdio: ["pipe", "pipe", "ignore"], env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/home/agent" } });
    let buf = "";
    c.stdout.setEncoding("utf8");
    c.stdout.on("data", (d) => {
      buf += d;
      for (let i; (i = buf.indexOf("\n")) >= 0;) {
        let m; try { m = JSON.parse(buf.slice(0, i)); } catch { m = null; }
        buf = buf.slice(i + 1);
        const p = m && pending.get(m.id);
        if (!p) continue;
        pending.delete(m.id); clearTimeout(p.timer);
        if (m.error) p.ko(new Fail(String(m.error.code), String(m.error.message), Number(m.error.status) || 500));
        else p.ok(m.result ?? null);
      }
    });
    c.stdin.on("error", () => {});
    c.on("error", (e) => drop(c, e));
    c.on("exit", () => drop(c, new Error("the file worker stopped")));
    return c;
  }
  return {
    call(op, args) {
      if (!FILE_OPS.includes(op)) return Promise.reject(new Fail("NOT_FOUND", "unknown operation", 404));
      const c = (child ??= start());
      const id = ++seq;
      return new Promise((ok, ko) => {
        const timer = setTimeout(() => { kill(c); drop(c, new Error(`file operation timed out after ${timeoutMs} ms`)); }, timeoutMs);
        pending.set(id, { ok, ko, timer, c });
        c.stdin.write(JSON.stringify({ id, op, args: args ?? {} }) + "\n");
      });
    },
    stop() { if (child) kill(child); },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const ops = fileOps(path.resolve(process.argv[2] || process.cwd()));
  const out = (m) => process.stdout.write(JSON.stringify(m) + "\n");
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", async (line) => {
    let id = null;
    try {
      const m = JSON.parse(line);
      id = m.id;
      if (!FILE_OPS.includes(m.op)) throw new Fail("NOT_FOUND", "unknown operation", 404);
      out({ id, result: (await ops[m.op](m.args ?? {})) ?? null });
    } catch (e) {
      out({ id, error: { code: e instanceof Fail ? e.code : "INTERNAL", message: String(e?.message ?? e).slice(0, 300), status: e instanceof Fail ? e.status : 500 } });
    }
  });
  rl.on("close", () => process.exit(0));
}
