import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { SANDBOX_IMAGE_DIR } from "../lib/stack/dev-agent-sandbox";

// Boot-time ownership repair (lib/sandbox-image/fsown.mjs): the file tool now writes as the agent
// (fsworker.mjs), but a workspace written by an earlier root writer can hold root-owned entries.
// Real chown needs root, so it is injected and recorded here.
const FSOWN = path.join(SANDBOX_IMAGE_DIR, "fsown.mjs");
const AGENT = 1001;

function run(body: string): any {
  const r = spawnSync(process.execPath, ["--input-type=module", "-e",
    `import * as o from ${JSON.stringify(FSOWN)};\nconst calls = []; const chown = async (p, u, g) => { calls.push([p, u, g]); };\n${body}`],
  { encoding: "utf8", timeout: 20_000 });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
}

describe("sandbox workspace ownership repair", () => {
  let ws: string;
  beforeEach(() => { ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sbx-own-"))); });
  afterEach(() => fs.rmSync(ws, { recursive: true, force: true }));

  it("hands every entry not owned by the agent to it, top-down", () => {
    fs.mkdirSync(path.join(ws, "app/src"), { recursive: true });
    fs.writeFileSync(path.join(ws, "app/src/a.js"), "x");
    const calls = run(`await o.ownTree(${JSON.stringify(ws)}, ${AGENT}, chown); console.log(JSON.stringify(calls));`);
    expect(calls.map(([p]: [string]) => path.relative(ws, p))).toEqual(["app", "app/src", "app/src/a.js"]);
    expect(calls.every(([, u, g]: number[]) => u === AGENT && g === AGENT)).toBe(true);
  });

  it("never follows or descends a symbolic link, and skips node_modules and .git", () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-out-"));
    try {
      fs.mkdirSync(path.join(outside, "deep"));
      fs.symlinkSync(outside, path.join(ws, "link"));
      fs.mkdirSync(path.join(ws, "node_modules/x"), { recursive: true });
      const calls = run(`await o.ownTree(${JSON.stringify(ws)}, ${AGENT}, chown); console.log(JSON.stringify(calls));`);
      expect(calls.map(([p]: [string]) => path.relative(ws, p)).sort()).toEqual(["link", "node_modules"]);
    } finally { fs.rmSync(outside, { recursive: true, force: true }); }
  });

  it("the image ships every module the control server imports, transitively", () => {
    const docker = fs.readFileSync(path.join(SANDBOX_IMAGE_DIR, "Dockerfile"), "utf8");
    const copy = (/^COPY (.+) \.\/$/m.exec(docker)?.[1] ?? "").split(/\s+/);
    const seen = new Set<string>();
    const visit = (f: string) => {
      if (seen.has(f)) return; seen.add(f);
      const src = fs.readFileSync(path.join(SANDBOX_IMAGE_DIR, f), "utf8");
      for (const m of src.matchAll(/from "\.\/([^"]+)"/g)) visit(m[1]);
    };
    visit("server.mjs");
    expect([...seen]).toEqual(expect.arrayContaining(["fsown.mjs", "fsops.mjs", "fsworker.mjs"]));
    for (const m of seen) expect(copy).toContain(m);
  });
});
