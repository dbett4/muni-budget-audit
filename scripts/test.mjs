import { mkdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { build } from "esbuild";

const suites = ["core", "ledger", "socrata", "export"];
await mkdir(".cache/tmp", { recursive: true });
await build({
  entryPoints: suites.map((name) => `test/${name}.test.ts`), outdir: "dist/test", bundle: true,
  platform: "node", format: "esm", target: "node22", packages: "external",
});
const run = spawnSync(process.execPath, ["--test", ...suites.map((name) => `dist/test/${name}.test.js`), "test/worker.test.mjs", "test/mcp.test.mjs"], {
  env: { ...process.env, TMPDIR: new URL("../.cache/tmp", import.meta.url).pathname },
  stdio: "inherit",
});
process.exitCode = run.status ?? 1;
