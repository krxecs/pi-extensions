import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Tests import dist/index.mjs, so running vitest directly after editing src would
// silently test a stale build. `pnpm test` and `pnpm typecheck` rebuild first; this
// guard makes every other path fail loudly instead of quietly testing old code.
const packageRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const srcDir = path.join(packageRoot, "src");
const distEntry = path.join(packageRoot, "dist", "index.mjs");

function newestMtime(directory) {
  let newest = 0;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    const mtime = entry.isDirectory() ? newestMtime(entryPath) : statSync(entryPath).mtimeMs;
    newest = Math.max(newest, mtime);
  }
  return newest;
}

export default function guardFreshDist() {
  let distMtime;
  try {
    distMtime = statSync(distEntry).mtimeMs;
  } catch {
    throw new Error(`Missing ${distEntry}. Run pnpm build (or pnpm test) before vitest.`);
  }
  if (distMtime < newestMtime(srcDir)) {
    throw new Error("dist/ is older than src/. Run pnpm build (or pnpm test) before vitest.");
  }
}
