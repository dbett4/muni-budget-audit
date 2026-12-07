import { mkdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { build } from "esbuild";

await mkdir(".cache/tmp", { recursive: true });
await build({
  entryPoints: ["test/core.test.ts"], outfile: "dist/core.test.js", bundle: true,
  platform: "node", format: "esm", target: "node22", packages: "external",
});
const run = spawnSync(process.execPath, ["--test", "dist/core.test.js", "test/worker.test.mjs", "test/mcp.test.mjs"], {
  env: { ...process.env, TMPDIR: new URL("../.cache/tmp", import.meta.url).pathname },
  stdio: "inherit",
});
process.exitCode = run.status ?? 1;
