#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";

const ci = process.env.CI;
if (ci && ci !== "0" && ci !== "false") {
  process.exit(0);
}

if (!existsSync(".git")) {
  process.exit(0);
}

const require = createRequire(import.meta.url);
let lefthookBin;
try {
  lefthookBin = require.resolve("lefthook/bin/index.js");
} catch {
  process.exit(0);
}

const result = spawnSync(process.execPath, [lefthookBin, "install"], {
  stdio: "inherit",
});
process.exit(result.status ?? 1);
