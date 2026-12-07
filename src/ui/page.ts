import { cities } from "../data/cities.js";
import { supportedCities } from "../data/service.js";
import { approvalRoles, ordinancePattern, roleLabel } from "../engine/authority.js";
import { formatMoney } from "../engine/domain.js";
import type { Audit } from "../export.js";
import { escape, plural } from "./markup.js";

export function page(initial: Audit) {
  const cityOptions = supportedCities.map((city) => `<option value="${city.id}">${escape(city.name)}</option>`).join("");
  const roleOptions = approvalRoles.map((role) => `<option value="${role}">${escape(roleLabel(role, initial.city))}</option>`).join("");
  const cityName = cities[initial.city].name;
  const material = initial.anomalies.filter((item) => item.type === "MATERIAL_SURGE" || item.type === "MATERIAL_CUT").length;
  const embedded = JSON.stringify(initial).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Muni Budget Audit · Municipal Appropriations</title>
  <meta name="description" content="Reconcile public municipal appropriations in Chicago, San Francisco, and Los Angeles, compare fiscal years, and test approval-gated amendments.">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Archivo:wdth,wght@87.5,400;87.5,500;87.5,650;87.5,750;100,400;100,500;100,650;100,750&family=DM+Mono:wght@400;500&display=swap">
  <link rel="stylesheet" href="/assets/app.css">
  <script type="module" src="/assets/app.js"></script>
</head>
<body>
  <header class="mast">
    <div class="wrap mast-inner">
      <a class="mark" href="/" aria-label="Muni Budget Audit home"><span class="mark-symbol" aria-hidden="true"><i></i><i></i><i></i></span>MUNI BUDGET AUDIT</a>
      <nav aria-label="Audit sections"><a href="#ledger">Rollup</a><a href="#variance">Variance</a><a href="#amendment">Amendments</a></nav>
      <div class="mast-links"><a href="https://davebettner.com">Dave Bettner</a><a href="https://github.com/dbett4/muni-budget-audit">GitHub</a></div>
    </div>
  </header>
  <main class="wrap" id="main">
    <div class="controls" aria-label="Dataset selection">
      <label>Municipality<select id="city">${cityOptions}</select></label>
      <label>Fiscal year<select id="fy"><option>2026</option><option>2025</option><option>2024</option></select></label>
      <label>Compare against<select id="prior"><option>2025</option><option>2024</option></select></label>
      <button type="button" id="live"><span class="refresh" aria-hidden="true">↻</span> Live Socrata refresh</button>
    </div>
    <section class="hero" aria-labelledby="city-title">
      <div class="hero-title">
        <h1 id="city-title">${escape(cityName)}</h1>
        <p id="fiscal-label">FY ${initial.fy} operating appropriations</p>
      </div>
      <div class="hero-total">
        <span class="label">Total city budget</span><strong id="total">${formatMoney(initial.citywide.controlCents)}</strong>
      </div>
    </section>
    <div class="reading-strip" aria-label="Audit summary">
      <div><span class="label" id="rollup-kpi-label">Fund rollup</span><strong class="pass" id="reconciliation">${initial.reconciled}/${initial.funds.length} RECONCILED</strong><span id="drift">${formatMoney(initial.citywide.varianceCents)} drift</span></div>
      <div><span class="label">Material YoY anomalies</span><strong id="material">${material.toLocaleString("en-US")}</strong><span id="material-period">FY ${initial.fy} vs FY ${initial.priorFy}</span></div>
      <div><span class="label">Amendment gate</span><strong id="gate">DRAFT</strong><span id="gate-detail">Separate approval required</span></div>
      <div><span class="label">Socrata dataset</span><a id="source" href="${escape(initial.provenance.datasetUrl)}">${escape(initial.provenance.datasetId)}</a><span id="source-mode">Verified snapshot</span></div>
    </div>
    <div class="provenance">
      <time id="fetched" datetime="${escape(initial.provenance.fetchedAt)}">${escape(initial.provenance.fetchedAt)}</time>
      <a id="endpoint" href="${escape(initial.provenance.endpoint)}">Endpoint</a>
      <a id="prior-source" href="${escape(initial.priorProvenance?.datasetUrl)}">Prior source</a>
      <time id="prior-fetched" datetime="${escape(initial.priorProvenance?.fetchedAt)}">${escape(initial.priorProvenance?.fetchedAt)}</time>
      <span id="refresh-status" role="status"></span>
    </div>
    <section id="ledger" class="section" aria-labelledby="ledger-title">
      <div class="section-head"><h2 id="ledger-title">Fund rollup ledger</h2><span class="label" id="ledger-count">${plural(initial.funds.length, "control total")}</span></div>
      <p id="scope-note" class="section-note" hidden></p>
      <div id="schedule"><p class="section-note">Loading the fund schedule from the bundled snapshot.</p></div>
    </section>
    <section id="variance" class="section" aria-labelledby="variance-title">
      <div class="section-head"><h2 id="variance-title">YoY variance &amp; intake diff</h2><span id="variance-count" class="label"></span></div>
      <div class="variance-filters">
        <label>Anomaly type<select id="anomaly-type"><option value="">All anomalies</option><option value="MATERIAL_SURGE">Surge</option><option value="MATERIAL_CUT">Cut</option><option value="NEW_DEPARTMENT_OR_FUND">New</option><option value="DROPPED_DEPARTMENT_OR_FUND">Dropped</option><option value="ZERO_OR_NEGATIVE_APPROPRIATION">Zero / negative</option></select></label>
        <label>Materiality (%)<input id="threshold" type="number" min="0" max="10000" step="0.01" value="15"></label>
      </div>
      <div id="anomaly-list"></div>
      <div id="pagination" class="pagination" hidden><button type="button" id="previous">Previous</button><span id="page-count"></span><button type="button" id="next">Next</button></div>
    </section>
    <section id="amendment" class="section" aria-labelledby="amendment-title">
      <div class="section-head"><h2 id="amendment-title">Amendment workbench</h2><span class="label">Simulation ledger</span></div>
      <p class="section-note">This workbench is a simulation. Each browser session gets its own ledger. Approvers type their own IDs and roles, and no single sign-on or identity provider checks them. The policy requires approver IDs that differ from the proposer and from each other, and roles that may approve the tier. The $5M and $25M authority tiers are modeled policy, not amounts from a city charter.</p>
      <p class="section-note" id="workbench-basis">Policy checks and balances use the bundled ${escape(cityName)} FY ${initial.fy} snapshot.</p>
      <div class="presets" aria-label="Amendment presets for the selected municipality">
        <button type="button" data-preset="reallocation">Intra-fund reallocation</button>
        <button type="button" data-preset="dual">Dual approval ($10M)</button>
        <button type="button" data-preset="restricted">Blocked restricted-fund transfer</button>
        <button type="button" data-preset="ordinance">Ordinance escalation ($40M)</button>
      </div>
      <div class="workbench-grid">
        <form id="proposal-form" class="workbench-panel">
          <h3>1. Propose</h3>
          <div class="form-grid">
            <label><span id="source-group-label-text">Source fund</span><select id="source-fund" required></select></label>
            <label><span id="source-line-label-text">Source department</span><select id="source-dept" required></select></label>
            <label><span id="target-group-label-text">Target fund</span><select id="target-fund" required></select></label>
            <label><span id="target-line-label-text">Target department</span><select id="target-dept" required></select></label>
            <label>Amount (USD)<input name="amount" required inputmode="decimal" placeholder="250000.00" pattern="[0-9]+([.][0-9]{1,2})?" maxlength="24"></label>
            <label>Proposer ID<input name="proposerId" required maxlength="100" autocomplete="off" placeholder="e.g. budget-analyst"></label>
            <label class="full">Proposer role<input name="proposerRole" required maxlength="100" placeholder="e.g. Budget Analyst"></label>
            <label class="full">Justification<textarea name="justification" rows="3" required maxlength="1000"></textarea></label>
          </div>
          <button class="primary" type="submit" id="propose">Run policy checks</button>
          <div id="policies" aria-live="polite"></div>
        </form>
        <form id="approval-form" class="workbench-panel">
          <h3>2. Human approval</h3>
          <p id="approval-instructions" class="section-note">Run policy checks to enable approval.</p>
          <fieldset id="approval-fields" disabled>
            <div class="form-grid">
              <label>Approver ID<input name="approverId" required maxlength="100" autocomplete="off"></label>
              <label>Approver role<select name="approverRole" required>${roleOptions}</select></label>
              <label class="full">Idempotency key<input name="idempotencyKey" required maxlength="100" autocomplete="off"></label>
              <label class="full" id="ordinance" hidden>Enacted ordinance number<input name="ordinanceReference" maxlength="41" disabled placeholder="e.g. O2026-1042" pattern="${escape(ordinancePattern)}" aria-describedby="ordinance-hint"><small id="ordinance-hint" class="hint">Enter the number of the enacted ordinance, such as O2026-1042 or Ord. 2026-042.</small></label>
              <label class="check full"><input type="checkbox" name="simulatePostCommitTimeout"> Simulate post-commit HTTP 504 timeout</label>
            </div>
            <button class="primary" type="submit" id="commit">Approve &amp; commit</button>
          </fieldset>
          <p id="approval-status" role="status"></p>
        </form>
      </div>
      <div class="workbench-panel receipt" id="receipt-panel" hidden>
        <h3>3. Read-back receipt</h3>
        <div id="receipt" aria-live="polite"></div>
        <button type="button" class="primary" id="retry" hidden>Retry with same idempotency key</button>
      </div>
    </section>
    <section class="section export" aria-labelledby="export-title">
      <div><h2 id="export-title">Download audit package</h2><p class="section-note">Control totals, variance register, and this session’s amendment receipts.</p></div>
      <div class="export-actions">
        <a data-export="json" href="/api/export?city=chicago&amp;fy=2026&amp;format=json">JSON</a>
        <a data-export="csv" href="/api/export?city=chicago&amp;fy=2026&amp;format=csv">CSV</a>
        <a data-export="md" href="/api/export?city=chicago&amp;fy=2026&amp;format=md">Markdown</a>
      </div>
    </section>
  </main>
  <script type="application/json" id="initial-audit">${embedded}</script>
</body>
</html>`;
}
