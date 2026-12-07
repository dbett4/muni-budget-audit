import { build } from "esbuild";
import { readFile } from "node:fs/promises";

const browser = await build({
  entryPoints: ["src/ui/client.ts"], bundle: true, write: false, format: "esm", target: "es2022",
});
const css = await readFile("src/ui/styles.css", "utf8");
const node = { bundle: true, platform: "node", format: "esm", target: "node22", packages: "external" };
await Promise.all([
  build({
    entryPoints: ["src/worker.ts"], outfile: "dist/worker.js", bundle: true,
    platform: "browser", format: "esm", target: "es2023", minify: true, external: ["cloudflare:workers"],
    define: { __CLIENT_JS__: JSON.stringify(browser.outputFiles[0].text), __STYLES__: JSON.stringify(css) },
  }),
  build({ ...node, entryPoints: ["mcp/server.ts"], outfile: "dist/mcp/server.js" }),
  build({ ...node, entryPoints: ["scripts/fetch-snapshots.ts"], outfile: "dist/scripts/fetch-snapshots.js" }),
]);
