import assert from "node:assert/strict";
import { test } from "node:test";
import { audit, snapshotFor } from "../src/data/service.js";
import { reconcile } from "../src/engine/audit.js";
import { commit, emptyLedger, makeSecret, propose } from "../src/engine/ledger.js";
import { exportAudit } from "../src/export.js";

async function receiptWith(justification: string, proposerId: string) {
  const state = emptyLedger();
  const secret = makeSecret();
  const snapshot = snapshotFor("san-francisco", 2026);
  const proposal = await propose(state, secret, {
    city: "san-francisco", fy: 2026, amount: "1250.00", justification, proposerId, proposerRole: "Analyst",
    source: { fundCode: "GEN_FUND~10000", departmentCode: "HSA" }, target: { fundCode: "GEN_FUND~10000", departmentCode: "DPH" },
  }, reconcile("san-francisco", snapshot).funds, snapshot);
  assert.equal(proposal.status, "AWAITING_APPROVAL");
  const outcome = await commit(state, secret, {
    proposalId: proposal.proposalId!, approvalToken: proposal.approvalToken!,
    approverId: "finance-officer", approverRole: "FINANCE_OFFICER", idempotencyKey: "export",
  }, "2026-12-07T23:00:00.000Z");
  assert.equal(outcome.status, "COMMITTED");
  assert.ok(outcome.status === "COMMITTED");
  return outcome.receipt;
}

test("CSV export neutralizes spreadsheet formulas but keeps signed numbers", async () => {
  const report = await audit("san-francisco", 2026, 2025, 1500n);
  const receipt = await receiptWith(`=HYPERLINK("http://evil.test","x")`, "@analyst");
  const csv = exportAudit(report, [receipt], "csv");
  assert.ok(csv.includes(`"'=HYPERLINK(""http://evil.test"",""x"")"`));
  assert.ok(csv.includes(`"'@analyst"`));
  assert.ok(!/(^|,)"[=+@]/m.test(csv));
  const negative = report.anomalies.find((item) => item.deltaCents.startsWith("-"));
  assert.ok(negative && csv.includes(`"${negative.deltaCents}"`));
  for (const formula of ["+SUM(A1)", "-2+3", " =1+1"]) {
    const row = exportAudit(report, [{ ...receipt, justification: formula }], "csv");
    assert.ok(row.includes(`"'${formula}"`), formula);
  }
  assert.ok(csv.startsWith(`"Section",`));
  assert.ok(csv.endsWith("\r\n"));
});

test("Markdown export escapes table syntax and HTML and names the city", async () => {
  const report = await audit("san-francisco", 2026, 2025, 1501n);
  const receipt = await receiptWith("Shift | <script>alert(1)</script> *now*\nsecond line", "analyst_[1]");
  const md = exportAudit(report, [receipt], "md");
  assert.match(md, /^# San Francisco FY2026 municipal budget audit\n/);
  assert.match(md, /YoY materiality: 15\.01%\./);
  assert.ok(md.includes("Shift \\| &lt;script&gt;alert(1)&lt;/script&gt; \\*now\\* second line"));
  assert.ok(md.includes("analyst\\_\\[1\\]"));
  assert.ok(!md.includes("<script>"));
});

test("JSON export carries the report and receipts unchanged", async () => {
  const report = await audit("chicago", 2026, 2025, 1500n);
  const parsed: unknown = JSON.parse(exportAudit(report, [], "json"));
  assert.deepEqual(parsed, JSON.parse(JSON.stringify({ ...report, receipts: [] })));
});
