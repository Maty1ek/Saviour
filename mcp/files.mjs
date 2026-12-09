// saviour: which project files a turn changed, from the disk, not from the tool calls.
//
// Sessions in auto mode edit files with Bash as often as with Edit/Write (python3, sed, cat >,
// in bench4-lite mostly Bash), so the tool calls alone miss changes. A cheap snapshot of every
// file's size and mtime before and after the turn finds them. Used for the footer, sync notes,
// the task's files, and who wrote the task's code (a review avoids those sessions).

import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

// Folders that are never the project's own source: dependencies, build output, caches.
// Dot-folders (.git, .saviour, .venv, .next, …) are skipped as well.
export const SKIP_DIRS = new Set([
  "node_modules", "dist", "build", "out", "coverage", "target", "vendor", "venv",
  "__pycache__", "DerivedData", "Pods", "Carthage",
]);
export const MAX_FILES = 20_000;   // past this, give up (null): the tool calls are the fallback

/**
 * Every project file's size and mtime, keyed by its path relative to `root`.
 * @returns {Map<string,string>|null} null when the folder is too big to snapshot cheaply
 */
export function snapshot(root, { max = MAX_FILES } = {}) {
  const out = new Map();
  const stack = [""];
  while (stack.length) {
    const rel = stack.pop();
    let entries;
    try { entries = readdirSync(join(root, rel), { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!e.name.startsWith(".") && !SKIP_DIRS.has(e.name)) stack.push(p);
      } else if (e.isFile()) {
        try { const st = statSync(join(root, p)); out.set(p, `${st.size}:${st.mtimeMs}`); } catch { continue; }
        if (out.size > max) return null;
      }
    }
  }
  return out;
}

/** Files added, changed or deleted between two snapshots (sorted); [] when either is missing. */
export function changedFiles(before, after) {
  if (!before || !after) return [];
  const out = [];
  for (const [p, v] of after) if (before.get(p) !== v) out.push(p);
  for (const p of before.keys()) if (!after.has(p)) out.push(p);
  return out.sort();
}
