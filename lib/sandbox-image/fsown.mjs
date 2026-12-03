// Ownership repair of the workspace, once at boot. The file tool's writes run as the agent user
// (fsworker.mjs), so everything they create is the agent's; but a workspace written by an earlier
// version of the control server (which wrote as root) can hold root-owned directories, where the
// agent — and now the file tool too — gets EACCES. At boot, before the agent can run anything, every
// entry of the workspace not owned by the agent is handed to it.
//
// Symbolic links are never followed (lstat + lchown; a link is not descended): root must not hand
// the agent ownership of whatever a link points to. Nothing is broadened: owner only, no mode
// change, only inside the workspace. node_modules and .git are the agent's own (its commands made
// them) and are not walked.
import fs from "node:fs/promises";
import path from "node:path";

const NOT_WALKED = new Set(["node_modules", ".git"]);

/** Give `uid` every entry under `root` (excluded) it does not own yet. Returns the paths changed.
 *  `chown` is injectable for tests (the real one needs root). */
export async function ownTree(root, uid, chown = fs.lchown, changed = []) {
  let ents;
  try { ents = await fs.readdir(root, { withFileTypes: true }); } catch { return changed; }
  for (const e of ents) {
    const p = path.join(root, e.name);
    const st = await fs.lstat(p).catch(() => null);
    if (!st) continue;
    if (st.uid !== uid || st.gid !== uid) { await chown(p, uid, uid); changed.push(p); }
    if (st.isDirectory() && !st.isSymbolicLink() && !NOT_WALKED.has(e.name)) await ownTree(p, uid, chown, changed);
  }
  return changed;
}
