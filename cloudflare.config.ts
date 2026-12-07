import { bindings, defineConfig, exports as workerExports } from "cf/config";

export default defineConfig({
  worker: {
    name: "muni-budget-audit",
    entrypoint: "dist/worker.js",
    compatibilityDate: "2026-11-01",
    workersDev: true,
    previewUrls: true,
    env: {
      AMENDMENTS: bindings.durableObject({ worker: "muni-budget-audit", exportName: "Amendments" }),
    },
    exports: {
      Amendments: workerExports.durableObject({ storage: "sqlite" }),
    },
  },
});
