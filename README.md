# Muni Budget Audit

Muni Budget Audit reconciles published municipal appropriations to the cent, compares fiscal years, and runs approval-gated budget amendments in a simulation ledger. It reads public Socrata open-data budgets for Chicago, San Francisco, and Los Angeles.

Live web app: [muni-budget-audit.dbett4.workers.dev](https://muni-budget-audit.dbett4.workers.dev)

## Public datasets

The Socrata endpoints need no API key. The app bundles verified snapshots, so a page load makes no Socrata request. The live refresh button runs the same SoQL queries against the portal. If a query fails, the page shows the bundled snapshot and names the failure, for example `Chicago FY2026 control query returned HTTP 503; showing bundled verified snapshots`.

| Municipality | Fiscal years | Socrata dataset | Latest FY control total | Control groups | Rollup variance |
| --- | --- | --- | --- | --- | --- |
| City of Chicago | FY 2024, FY 2025, FY 2026 | `data.cityofchicago.org` (`6694-f78c`, `t59y-fr3k`, `x394-e874`) | $18,668,568,460.00 | 45 funds | $0.00 |
| City and County of San Francisco | FY 2024, FY 2025, FY 2026 | `data.sfgov.org` (`xdgd-c79v`, spending rows) | $15,990,860,523.00 | 296 funds | $0.00 |
| City of Los Angeles | FY 2023, FY 2024, FY 2025 | `data.lacity.org` (`5242-pnmt`) | $12,897,408,329.00 | 57 departments | $0.00 |

## What the engine checks

1. **Rollup reconciliation in exact cents.** The parser turns Socrata decimal strings into `BigInt` cents and rejects extra fractional digits and scientific notation. Department detail must match separately queried fund totals and the citywide total, in both dollars and source row counts.
2. **Year-over-year variance.** The engine compares consecutive fiscal years by fund and department. It flags `MATERIAL_SURGE`, `MATERIAL_CUT`, `NEW_DEPARTMENT_OR_FUND`, `DROPPED_DEPARTMENT_OR_FUND`, and `ZERO_OR_NEGATIVE_APPROPRIATION` at a basis-point threshold. The default threshold is 15%.
3. **Amendment policy.** Each proposal runs these checks:
   - The debit equals the credit, the amount is positive, and the source has enough appropriation. The ledger recalculates the balance at commit time.
   - A transfer out of a restricted fund (`Enterprise / Utility`, `Grants`, `Pension / Trust`, `Debt Service`) into another fund fails with `CROSS_FUND_RESTRICTION_VIOLATION`.
   - Los Angeles publishes appropriations by department without fund classification. A Los Angeles transfer between departments fails with `FUND_RESTRICTION_UNVERIFIED`.
   - Amounts under $5M need a Department Budget Director or Finance Officer. Amounts from $5M to $25M need two approvers: a Chief Financial Officer or Budget Director, then the Comptroller in Chicago or the Controller in San Francisco and Los Angeles. Amounts above $25M need the City Clerk, or the Clerk of the Board in San Francisco, to attest an enacted ordinance number such as `O2026-1042`.
4. **Idempotent commits.** Each approval carries its own idempotency key. A retry with the same key returns the original result. After a simulated HTTP 504, the retry returns `REPLAYED_IDEMPOTENT` with the original SHA-256 read-back receipt and posts nothing twice. The read-back check replays every stored receipt against the persisted balances.
5. **Audit package export.** `/api/export?city=chicago&fy=2026&format=json|csv|md` returns control totals, YoY anomalies, and the session's amendment receipts. CSV export prefixes formula-like cells with an apostrophe.

## What the simulation does not do

The amendment workbench and the MCP server write to a simulation ledger, not to any city's financial system. Approvers type their own IDs and roles. The policy requires approver IDs that differ from the proposer and from each other, and roles that may approve the tier. No single sign-on or identity provider verifies who an approver is.

The $5M and $25M authority tiers are modeled policy. They are not amounts from the Chicago, San Francisco, or Los Angeles charters.

Amendment balances come from the bundled snapshot for the selected city and fiscal year, even after a live refresh.

## Architecture

- `src/engine/` has the domain types, `BigInt` cent accounting, rollup reconciliation, the YoY anomaly classifier, authority tiers, and ledger transitions.
- `src/data/` has the city dataset configuration, the Socrata client, the bundled snapshots, and the audit service. The Socrata client retries HTTP 500, 502, 503, and 504 twice, cancels sibling queries when one fails, and stores successful snapshots in the Workers Cache API. The Cache API has no effect on `workers.dev` hostnames, so caching applies on a custom domain.
- `src/worker.ts` serves the HTML page and the HTTP API. `src/amendments.ts` is the `Amendments` Durable Object, which keeps each browser session's ledger in SQLite-backed storage.
- `src/ui/` renders the page on the server and runs the browser client.
- `mcp/server.ts` is a stdio MCP server with five tools that use the same engine.

## HTTP API

| Method | Path | Purpose |
| --- | --- | --- |
| `GET`, `HEAD` | `/api/audit?city=&fy=&priorFy=&threshold=&live=0\|1` | Reconciliation and YoY anomalies |
| `GET`, `HEAD` | `/api/export?city=&fy=&format=json\|csv\|md` | Audit package download |
| `POST` | `/api/amendments/propose` | Run policy checks and open a proposal |
| `POST` | `/api/amendments/commit` | Record one approval, or commit after the last one |
| `GET` | `/api/amendments/proposals/:id` | Read a proposal's approvals, remaining roles, and receipt |

The first proposal sets an `HttpOnly` cookie named `muni_ledger` that expires after 24 hours. API clients that send no browser `Origin` or `Sec-Fetch-Site` header also receive the token as `ledgerState` and can send it back in the `X-Ledger-State` header. A stale cookie is cleared, and a new proposal starts a new ledger.

## MCP server

Build and run the stdio MCP server:

```bash
npm ci
npm run build
node dist/mcp/server.js
```

Tools:

- `list_municipal_funds` lists supported cities and fiscal years, and the controls for one city and year.
- `reconcile_fund_rollups` reconciles detail against control and citywide totals from the bundled snapshot or a live query.
- `detect_budget_anomalies` returns YoY anomalies at a percentage threshold.
- `propose_budget_amendment` runs the amendment policy checks.
- `commit_approved_amendment` records one approval after the MCP host returns a human confirmation through form elicitation. Dual approval takes two calls with different approvers and keys. The server does not hold its ledger lock while it waits for the human.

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

`npm test` builds the Worker and MCP server, runs `tsc --noEmit`, and runs the engine, ledger, Socrata client, and export tests. It also runs the compiled MCP server over stdio and the Worker in Miniflare, including Durable Object persistence across a restart, cookie sessions, and concurrent replays.

Refresh the bundled snapshots from the live Socrata endpoints:

```bash
npm run snapshots:refresh
```

Deploy to Cloudflare Workers:

```bash
cf deploy
```
