// The file tool's operations (list, read, write, edit, delete, search) over the workspace.
// They run in the file worker (fsworker.mjs), a separate process started AS THE AGENT USER — never
// as root — so the kernel applies the agent's own permissions to every file access: whatever the
// agent arranged in its workspace (symbolic or hard links, a path swapped mid-operation), the tool
// can reach only what the agent's own commands already can.
//
// On top of that, a path must really stay inside the workspace: it is checked lexically (no
// absolute path, no `..`), then resolved through any symbolic link (realpath of the deepest existing
// part) and refused when the real location is outside the workspace. A link that points inside the
// workspace keeps working; a dangling link is refused. Dependency-free.
import fs from "node:fs/promises";
import path from "node:path";

export const FILE_MAX = 400_000;
const HITS_MAX = 100;
const SKIP = new Set(["node_modules", ".git", "dist", ".cache"]);

export class Fail extends Error { constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; } }

/** The absolute path of a workspace-relative path, checked lexically only (no `..`, not absolute). */
export function lexical(ws, rel, allowRoot = false) {
  const s = String(rel ?? "").trim().replace(/^\.\/+/, "");
  if (!s && allowRoot) return ws;
  if (!s || s.startsWith("/") || s.includes("\0") || s.split("/").includes("..")) throw new Fail("INVALID_PATH", `invalid path: ${JSON.stringify(rel).slice(0, 80)}`);
  const abs = path.resolve(ws, s);
  if (abs !== ws && !abs.startsWith(ws + "/")) throw new Fail("INVALID_PATH", "path escapes the workspace");
  return abs;
}

const LEAVES = "path leaves the workspace through a symbolic link";

/** The operations over workspace `ws`. Every path given to them is workspace-relative. */
export function fileOps(ws) {
  let realWs;
  const root = async () => (realWs ??= await fs.realpath(ws));
  const within = (r, p) => p === r || p.startsWith(r + path.sep);

  // Where `abs` really is: its deepest existing part resolved through every link, plus the rest
  // (still to be created, so plain names). A dangling link anywhere on the way is refused.
  async function real(abs) {
    const rest = [];
    for (let cur = abs; ; cur = path.dirname(cur)) {
      try { return path.join(await fs.realpath(cur), ...rest.reverse()); }
      catch (e) {
        if (e.code === "ELOOP") throw new Fail("INVALID_PATH", "path goes through a symbolic link loop");
        if (e.code !== "ENOENT" && e.code !== "ENOTDIR") throw e;
        const there = await fs.lstat(cur).then(() => true, () => false);
        if (there) throw new Fail("INVALID_PATH", "path goes through a dangling symbolic link");
        if (path.dirname(cur) === cur) throw e;
        rest.push(path.basename(cur));
      }
    }
  }
  /** The real, checked location of workspace-relative `p`. */
  async function inside(p, allowRoot = false) {
    const r = await real(lexical(ws, p, allowRoot));
    if (!within(await root(), r)) throw new Fail("INVALID_PATH", LEAVES);
    return r;
  }
  const rel = (abs) => path.relative(realWs, abs);
  const io = (p, what = "file") => (e) => {
    if (e instanceof Fail) throw e;
    if (e.code === "ENOENT") throw new Fail("NOT_FOUND", `no such ${what}: ${p}`, 404);
    if (e.code === "EACCES" || e.code === "EPERM") throw new Fail("INVALID_PATH", `permission denied: ${p}`, 403);
    if (e.code === "EISDIR") throw new Fail("INVALID_PATH", `is a directory: ${p}`);
    throw e;
  };

  // Links are never descended: a Dirent of a link is neither a directory nor a file.
  async function walk(dir, p, out = []) {
    const ents = await fs.readdir(dir, { withFileTypes: true }).catch(io(p, "directory"));
    for (const e of ents.sort((a, b) => a.name.localeCompare(b.name))) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) { if (!SKIP.has(e.name)) await walk(f, p, out); }
      else if (e.isFile()) out.push(f);
      if (out.length > 5000) break;
    }
    return out;
  }
  async function readText(p) {
    const abs = await inside(p);
    const st = await fs.stat(abs).catch(io(p));
    if (st.size > FILE_MAX * 4) throw new Fail("TOO_LARGE", `file too large: ${p}`);
    return fs.readFile(abs, "utf8").catch(io(p));
  }
  async function writeText(p, content) {
    if (String(content).length > FILE_MAX) throw new Fail("TOO_LARGE", `content too large (max ${FILE_MAX} characters)`);
    const abs = await inside(p);
    if (abs === realWs) throw new Fail("INVALID_PATH", `invalid path: ${p}`);
    await fs.mkdir(path.dirname(abs), { recursive: true }).catch(io(p));
    await fs.writeFile(abs, String(content)).catch(io(p));
  }

  return {
    async list({ dir }) {
      const files = await walk(await inside(dir, true), dir);
      return Promise.all(files.slice(0, 2000).map(async (f) => ({ path: rel(f), size: (await fs.stat(f)).size })));
    },
    async read({ path: p, from, to }) {
      const c = await readText(p);
      if (!from) return c.slice(0, FILE_MAX);
      const lines = c.split("\n");
      return lines.slice(Math.max(1, from) - 1, Math.min(lines.length, to ?? lines.length)).join("\n");
    },
    async write({ path: p, content }) { await writeText(p, content); return null; },
    async edit({ path: p, oldText, newText }) {
      const c = await readText(p);
      const n = oldText ? c.split(String(oldText)).length - 1 : 0;
      if (n === 0) throw new Fail("NO_MATCH", `the text to replace was not found in ${p}`);
      if (n > 1) throw new Fail("AMBIGUOUS_MATCH", `the text to replace occurs ${n} times in ${p}: include more context so it is unique`);
      const i = c.indexOf(oldText);
      await writeText(p, c.slice(0, i) + String(newText ?? "") + c.slice(i + oldText.length));
      return null;
    },
    // The entry itself is removed (a link, not its target): only its directory must be inside.
    async delete({ path: p }) {
      const abs = lexical(ws, p);
      const dir = await inside(path.relative(ws, path.dirname(abs)) || "", true);
      await fs.rm(path.join(dir, path.basename(abs))).catch(io(p));
      return null;
    },
    async search({ query, regex, dir }) {
      const re = regex ? new RegExp(String(query)) : null;
      const hits = [];
      for (const f of await walk(await inside(dir, true), dir)) {
        const st = await fs.stat(f);
        if (st.size > FILE_MAX) continue;
        const lines = (await fs.readFile(f, "utf8")).split("\n");
        for (let i = 0; i < lines.length; i++) {
          if (re ? re.test(lines[i]) : lines[i].includes(String(query))) hits.push({ path: rel(f), line: i + 1, text: lines[i].slice(0, 300) });
          if (hits.length >= HITS_MAX) return hits;
        }
      }
      return hits;
    },
  };
}
