import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { SANDBOX_IMAGE_DIR } from "../lib/stack/dev-agent-sandbox";

// The file tool (lib/sandbox-image/fsops.mjs + fsworker.mjs): a path must really stay inside the
// workspace — lexically AND once resolved through symbolic links — and the operations run in a
// worker process started as the agent user (here: as the test user, through a plain shell).
const FSOPS = path.join(SANDBOX_IMAGE_DIR, "fsops.mjs");
const FSWORKER = path.join(SANDBOX_IMAGE_DIR, "fsworker.mjs");

/** Runs `calls` (an array of [op, args]) against workspace `ws`; each → {result} or {code}. */
function ops(ws: string, calls: Array<[string, object]>): any[] {
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { fileOps } from ${JSON.stringify(FSOPS)};
    const o = fileOps(${JSON.stringify(ws)}); const out = [];
    for (const [op, args] of ${JSON.stringify(calls)}) {
      try { out.push({ result: await o[op](args) }); } catch (e) { out.push({ code: e.code ?? "THROWN", message: e.message }); }
    }
    console.log(JSON.stringify(out));`], { encoding: "utf8", timeout: 20_000 });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
}

describe("sandbox file tool: workspace containment", () => {
  let ws: string, outside: string;
  beforeEach(() => {
    ws = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-ws-"));
    outside = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-out-"));
    fs.writeFileSync(path.join(outside, "secret"), "TOP");
    fs.mkdirSync(path.join(ws, "src"));
    fs.writeFileSync(path.join(ws, "src/a.txt"), "hello");
  });
  afterEach(() => { fs.rmSync(ws, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); });

  it("plain workspace files: write, read, edit, list, search, delete", () => {
    const r = ops(ws, [
      ["write", { path: "app/new.txt", content: "one two" }],
      ["read", { path: "app/new.txt" }],
      ["edit", { path: "app/new.txt", oldText: "two", newText: "three" }],
      ["read", { path: "app/new.txt" }],
      ["list", {}],
      ["search", { query: "three" }],
      ["delete", { path: "app/new.txt" }],
      ["read", { path: "app/new.txt" }],
    ]);
    expect(r[1].result).toBe("one two");
    expect(r[3].result).toBe("one three");
    expect(r[4].result.map((f: any) => f.path).sort()).toEqual(["app/new.txt", "src/a.txt"]);
    expect(r[5].result).toEqual([{ path: "app/new.txt", line: 1, text: "one three" }]);
    expect(r[7].code).toBe("NOT_FOUND");
  });

  it("a link to a file outside the workspace: no read, write or edit through it", () => {
    fs.symlinkSync(path.join(outside, "secret"), path.join(ws, "x"));
    const r = ops(ws, [
      ["read", { path: "x" }],
      ["write", { path: "x", content: "pwned" }],
      ["edit", { path: "x", oldText: "TOP", newText: "pwned" }],
    ]);
    expect(r.map((x) => x.code)).toEqual(["INVALID_PATH", "INVALID_PATH", "INVALID_PATH"]);
    expect(fs.readFileSync(path.join(outside, "secret"), "utf8")).toBe("TOP");
  });

  it("a dangling link pointing outside: a write does not create its target", () => {
    fs.symlinkSync(path.join(outside, "created"), path.join(ws, "d"));
    expect(ops(ws, [["write", { path: "d", content: "x" }]])[0].code).toBe("INVALID_PATH");
    expect(fs.existsSync(path.join(outside, "created"))).toBe(false);
  });

  it("a linked parent directory pointing outside: nothing under it is reachable", () => {
    fs.symlinkSync(outside, path.join(ws, "dir"));
    const r = ops(ws, [
      ["read", { path: "dir/secret" }],
      ["write", { path: "dir/secret", content: "pwned" }],
      ["write", { path: "dir/sub/new", content: "x" }],
      ["edit", { path: "dir/secret", oldText: "TOP", newText: "pwned" }],
      ["delete", { path: "dir/secret" }],
      ["list", { dir: "dir" }],
      ["search", { query: "TOP", dir: "dir" }],
    ]);
    expect(r.map((x) => x.code)).toEqual(Array(7).fill("INVALID_PATH"));
    expect(fs.readdirSync(outside)).toEqual(["secret"]);
    expect(fs.readFileSync(path.join(outside, "secret"), "utf8")).toBe("TOP");
  });

  it("list and search of the workspace never descend a link", () => {
    fs.symlinkSync(outside, path.join(ws, "dir"));
    fs.symlinkSync(path.join(outside, "secret"), path.join(ws, "x"));
    const r = ops(ws, [["list", {}], ["search", { query: "TOP" }]]);
    expect(r[0].result.map((f: any) => f.path)).toEqual(["src/a.txt"]);
    expect(r[1].result).toEqual([]);
  });

  it("links that stay inside the workspace keep working", () => {
    fs.symlinkSync("src/a.txt", path.join(ws, "alias.txt"));
    fs.symlinkSync("src", path.join(ws, "lib"));
    const r = ops(ws, [
      ["read", { path: "alias.txt" }],
      ["write", { path: "lib/b.txt", content: "bee" }],
      ["edit", { path: "alias.txt", oldText: "hello", newText: "hi" }],
      ["list", { dir: "lib" }],
    ]);
    expect(r[0].result).toBe("hello");
    expect(fs.readFileSync(path.join(ws, "src/b.txt"), "utf8")).toBe("bee");
    expect(fs.readFileSync(path.join(ws, "src/a.txt"), "utf8")).toBe("hi");
    expect(r[3].result.map((f: any) => f.path).sort()).toEqual(["src/a.txt", "src/b.txt"]);
  });

  it("deleting a link removes the link, never its target", () => {
    fs.symlinkSync(path.join(outside, "secret"), path.join(ws, "x"));
    expect(ops(ws, [["delete", { path: "x" }]])[0]).toEqual({ result: null });
    expect(fs.existsSync(path.join(ws, "x"))).toBe(false);
    expect(fs.readFileSync(path.join(outside, "secret"), "utf8")).toBe("TOP");
  });

  it("`..` traversal and absolute paths stay blocked", () => {
    const rel = path.relative(ws, path.join(outside, "secret"));
    const r = ops(ws, [
      ["read", { path: rel }],
      ["read", { path: "src/../../x" }],
      ["write", { path: "../escape.txt", content: "x" }],
      ["read", { path: path.join(outside, "secret") }],
      ["list", { dir: ".." }],
    ]);
    expect(r.map((x) => x.code)).toEqual(Array(5).fill("INVALID_PATH"));
    expect(fs.existsSync(path.join(path.dirname(ws), "escape.txt"))).toBe(false);
  });
});

describe("sandbox file worker", () => {
  let ws: string;
  beforeEach(() => { ws = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-wk-")); });
  afterEach(() => fs.rmSync(ws, { recursive: true, force: true }));

  it("runs the operations in a separate process, started with the agent command", () => {
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { fileWorker } from ${JSON.stringify(FSWORKER)};
      const cmds = [];
      const w = fileWorker((cmd) => { cmds.push(cmd); return ["bash", ["-c", cmd]]; }, ${JSON.stringify(ws)});
      const out = { cmds };
      out.write = await w.call("write", { path: "a/b.txt", content: "hi\\nthere" });
      out.read = await w.call("read", { path: "a/b.txt" });
      out.missing = await w.call("read", { path: "nope" }).catch((e) => [e.code, e.status]);
      out.escape = await w.call("read", { path: "../x" }).catch((e) => [e.code, e.status]);
      out.unknown = await w.call("exec", { cmd: "id" }).catch((e) => e.code);
      out.pids = cmds.length;
      w.stop();
      console.log(JSON.stringify(out));`], { encoding: "utf8", timeout: 30_000 });
    if (r.status !== 0) throw new Error(r.stderr);
    const out = JSON.parse(r.stdout);
    expect(out.write).toBeNull();
    expect(out.read).toBe("hi\nthere");
    expect(out.missing).toEqual(["NOT_FOUND", 404]);
    expect(out.escape).toEqual(["INVALID_PATH", 400]);
    expect(out.unknown).toBe("NOT_FOUND");
    expect(out.pids).toBe(1); // one long-lived worker
    expect(out.cmds[0]).toContain("fsworker.mjs");
  });

  it("the control server touches no workspace file itself: the file ops go to the worker", () => {
    const server = fs.readFileSync(path.join(SANDBOX_IMAGE_DIR, "server.mjs"), "utf8");
    expect(server).toContain("fileWorker(agentCommand, WS)");
    for (const op of ["list", "read", "write", "edit", "delete", "search"]) expect(server).toContain(`${op}: fileOp("${op}")`);
    expect(server).not.toMatch(/fs\.(readFile|writeFile|rm|stat|unlink|mkdir\(path)/);
  });
});
