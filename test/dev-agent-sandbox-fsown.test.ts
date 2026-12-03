import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { SANDBOX_IMAGE_DIR } from "../lib/stack/dev-agent-sandbox";

// The file tool's writes (lib/sandbox-image/fsown.mjs): the control server runs as root, the agent's
// commands as uid 1001 — directories the tool creates must be the agent's, or its own `npm install`
// in them fails with EACCES. Real chown needs root, so it is injected and recorded here.
const FSOWN = path.join(SANDBOX_IMAGE_DIR, "fsown.mjs");
const AGENT = 1001;

function run(body: string): any {
  const r = spawnSync(process.execPath, ["--input-type=module", "-e",
    `import * as o from ${JSON.stringify(FSOWN)};\nconst calls = []; const chown = async (p, u, g) => { calls.push([p, u, g]); };\n${body}`],
  { encoding: "utf8", timeout: 20_000 });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
}

describe("sandbox file-tool ownership", () => {
  let ws: string;
  beforeEach(() => { ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sbx-own-"))); });
  afterEach(() => fs.rmSync(ws, { recursive: true, force: true }));

  it("as root: every new parent directory and the file go to the agent, top-down", () => {
    const calls = run(`await o.writeOwned(${JSON.stringify(ws)}, ${JSON.stringify(path.join(ws, "app/src/lib/a.js"))}, "x", ${AGENT}, { chown, asRoot: true });
      console.log(JSON.stringify(calls));`);
    expect(calls.map(([p]: [string]) => path.relative(ws, p))).toEqual(["app", "app/src", "app/src/lib", "app/src/lib/a.js"]);
    expect(calls.every(([, u, g]: number[]) => u === AGENT && g === AGENT)).toBe(true);
    expect(fs.readFileSync(path.join(ws, "app/src/lib/a.js"), "utf8")).toBe("x");
  });

  it("a file at the workspace root: only the file (the root itself is set up at boot)", () => {
    const calls = run(`await o.writeOwned(${JSON.stringify(ws)}, ${JSON.stringify(path.join(ws, "index.html"))}, "x", ${AGENT}, { chown, asRoot: true });
      console.log(JSON.stringify(calls));`);
    expect(calls.map(([p]: [string]) => path.relative(ws, p))).toEqual(["index.html"]);
  });

  it("never follows a symbolic link on the way down", () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-out-"));
    try {
      fs.symlinkSync(outside, path.join(ws, "link"));
      const changed = run(`console.log(JSON.stringify(await o.ownDirChain(${JSON.stringify(ws)}, ${JSON.stringify(path.join(ws, "link/deep"))}, ${AGENT}, chown)))`);
      expect(changed).toEqual([]);
    } finally { fs.rmSync(outside, { recursive: true, force: true }); }
  });

  it("nothing outside the workspace, and nothing outside root", () => {
    expect(run(`console.log(JSON.stringify(await o.ownDirChain(${JSON.stringify(ws)}, ${JSON.stringify(path.dirname(ws))}, ${AGENT}, chown)))`)).toEqual([]);
    const calls = run(`await o.writeOwned(${JSON.stringify(ws)}, ${JSON.stringify(path.join(ws, "a/b.txt"))}, "x", ${AGENT}, { chown, asRoot: false });
      console.log(JSON.stringify(calls));`);
    expect(calls).toEqual([]);
  });

  it("the image ships every module the control server imports", () => {
    const docker = fs.readFileSync(path.join(SANDBOX_IMAGE_DIR, "Dockerfile"), "utf8");
    const copy = (/^COPY (.+) \.\/$/m.exec(docker)?.[1] ?? "").split(/\s+/);
    const server = fs.readFileSync(path.join(SANDBOX_IMAGE_DIR, "server.mjs"), "utf8");
    const local = [...server.matchAll(/from "\.\/([^"]+)"/g)].map((m) => m[1]);
    expect(local).toContain("fsown.mjs");
    for (const m of local) expect(copy).toContain(m);
  });
});
