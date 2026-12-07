# Muni Budget Audit

Municipal budget rollup verifier, year-over-year intake diff engine, and approval-gated amendment ledger built on official U.S. public open-data budget APIs.

Live web app: [muni-budget-audit.dbett4.workers.dev](https://muni-budget-audit.dbett4.workers.dev)

## Public datasets verified

All figures come from public municipal Socrata open-data endpoints with zero API key required. Bundled snapshots load immediately on cold start, and any view can refresh live via Socrata SoQL queries with atomic fallback.

| Municipality | Fiscal years | Socrata dataset | Latest FY control total | Control groups | Rollup variance |
| --- | --- | --- | --- | --- | --- |
| City of Chicago | FY 2024, FY 2025, FY 2026 | `data.cityofchicago.org` (`6694-f78c`, `t59y-fr3k`, `x394-e874`) | $18,668,568,460.00 | 45 funds | $0.00 |
| City and County of San Francisco | FY 2024, FY 2025, FY 2026 | `data.sfgov.org` (`xdgd-c79v`, spending rows) | $15,990,860,523.00 | 296 funds | $0.00 |
| City of Los Angeles | FY 2023, FY 2024, FY 2025 | `data.lacity.org` (`5242-pnmt`) | $12,897,408,329.00 | 57 departments | $0.00 |

## What the engine verifies

1. **Exact-cent rollup reconciliation.** Parses Socrata decimal strings directly into integer `BigInt` cents, rejects excess fractional precision or scientific notation, and reconciles department-level detail against independently queried fund and citywide control totals (both dollar totals and source row counts).
2. **Year-over-year variance and intake diff.** Compares consecutive fiscal years across funds and departments and classifies `MATERIAL_SURGE`, `MATERIAL_CUT`, `NEW_DEPARTMENT_OR_FUND`, `DROPPED_DEPARTMENT_OR_FUND`, and `ZERO_OR_NEGATIVE_APPROPRIATION` at a configurable basis-point threshold (default 15%).
3. **Approval-gated budget amendments with idempotent recovery.**
   - Balanced-budget check: exact-cent source debit equals target credit, positive transfer amount, and available appropriation check recalculated at commit time.
   - Fund-restriction guard: blocks cross-fund transfers out of legally restricted funds (`Enterprise / Utility`, `Grants`, `Pension / Trust`, `Debt Service`) with `CROSS_FUND_RESTRICTION_VIOLATION`.
   - Authority threshold tiers: under $5M requires Budget Director or Finance Officer approval; $5M to $25M requires dual approval (CFO/Budget Director plus Controller); above $25M requires `COUNCIL_ORDINANCE_REQUIRED` with an ordinance reference.
   - Separation of duties and idempotent recovery: proposals issue a signed approval token and cannot be self-approved. Committed amendments persist in Cloudflare SQLite Durable Object storage (`Amendments`). Simulating a post-commit HTTP 504 timeout and retrying with the same idempotency key returns `REPLAYED_IDEMPOTENT` and the original SHA-256 read-back receipt without double-posting.
4. **Exportable audit package.** One-click download in JSON, CSV, or Markdown (`/api/export?city=chicago&fy=2026&format=json|csv|md`) containing reconciled control totals, YoY anomalies, and session amendment receipts.

## Architecture

- `src/engine/` — Pure TypeScript domain model, `BigInt` cent accounting, rollup reconciliation, YoY anomaly classifier, policy validation, and idempotent ledger transitions.
- `src/data/` — Socrata SoQL client, bundled verified snapshots (`scripts/fetch-snapshots.mjs`), and live-refresh service with atomic comparison fallback.
- `src/worker.ts` and `src/amendments.ts` — Cloudflare Worker HTTP API, executive UI renderer, and SQLite-backed `Amendments` Durable Object.
- `mcp/server.ts` — Stdio MCP server exposing five tools backed by the same deterministic engine.

## MCP server

Build and run the stdio MCP server locally:

```bash
npm ci
npm run build
node dist/mcp/server.js
```

Registered tools:
- `list_municipal_funds` — List supported municipalities, fiscal years, and normalized fund controls.
- `reconcile_fund_rollups` — Run exact-cent control and citywide rollup reconciliation (bundled or live SoQL).
- `detect_budget_anomalies` — Compute year-over-year anomalies at a configurable percentage threshold.
- `propose_budget_amendment` — Validate a proposed reallocation against balanced-budget, fund-restriction, and authority rules.
- `commit_approved_amendment` — Commit an approved proposal via MCP host human form elicitation (`elicitInput`), supporting simulated post-commit 504 timeout and safe idempotent replay.

Example MCP client entry:

```json
{
  "mcpServers": {
    "muni-budget-audit": {
      "command": "node",
      "args": ["/path/to/muni-budget-audit/dist/mcp/server.js"]
    }
  }
}
```

## Development and testing

```bash
npm ci
npm test
```

`npm test` runs `npm run build`, `tsc --noEmit`, unit tests across all nine city-year snapshots and policy edge cases, a compiled stdio MCP server integration test, and Miniflare Cloudflare Worker tests verifying SQLite Durable Object persistence across restart and concurrent replays.

Refresh snapshots directly from the live municipal Socrata endpoints:

```bash
npm run snapshots:refresh
```

Deploy to Cloudflare Workers:

```bash
cf deploy
```
