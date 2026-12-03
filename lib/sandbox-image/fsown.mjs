// Ownership of what the control server writes into the workspace. The server runs as root, the
// agent's commands as the unprivileged `agent` user: a directory the file tool creates (mkdir -p for
// a new file's parents) would otherwise belong to root, and a later `npm install` (or anything the
// agent writes there) fails with EACCES. Every directory on the way from the workspace root down to
// the written file's parent is handed to the agent — the new ones, and any left root-owned by an
// earlier version of this server. Nothing is broadened: no mode change, only the owner, and only
// inside the workspace.
//
// Symbolic links are never followed (lchown; the walk stops at a link): the agent can plant links in
// its workspace, and root must not hand it ownership of whatever they point to.
import fs from "node:fs/promises";
import path from "node:path";

/** Give `uid` every directory from `root` (excluded) down to `dir` (included) it does not own yet.
 *  Returns the paths changed. `chown` is injectable for tests (the real one needs root). */
export async function ownDirChain(root, dir, uid, chown = fs.lchown) {
  const r = path.relative(root, dir);
  if (!r || r.startsWith("..") || path.isAbsolute(r)) return [];
  const changed = [];
  let cur = root;
  for (const part of r.split(path.sep)) {
    cur = path.join(cur, part);
    const st = await fs.lstat(cur);
    if (st.isSymbolicLink() || !st.isDirectory()) break;
    if (st.uid !== uid || st.gid !== uid) { await chown(cur, uid, uid); changed.push(cur); }
  }
  return changed;
}

/** Write a file as root on behalf of the agent: parents created and owned by the agent, then the
 *  file itself. Outside root (local tests) ownership is left alone. */
export async function writeOwned(root, abs, content, uid, { chown = fs.lchown, asRoot = process.getuid?.() === 0 } = {}) {
  const dir = path.dirname(abs);
  await fs.mkdir(dir, { recursive: true });
  if (asRoot) await ownDirChain(root, dir, uid, chown);
  await fs.writeFile(abs, content);
  if (asRoot) await chown(abs, uid, uid);
}
