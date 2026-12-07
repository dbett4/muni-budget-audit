import assert from "node:assert/strict";
import { test } from "node:test";
import { audit, snapshotFor, supportedCities } from "../src/data/service.js";
import { parseCents } from "../src/data/socrata.mjs";
import { anomalies, reconcile } from "../src/engine/audit.js";
import { formatMoney } from "../src/engine/domain.js";
import { commit, emptyLedger, makeSecret, propose } from "../src/engine/ledger.js";
import type { CommitInput, ProposalInput } from "../src/engine/schemas.js";

const expected: Record<string, [string, number]> = {
  "chicago/2026": ["1866856846000", 45], "chicago/2025": ["1884206198000", 42], "chicago/2024": ["1834110500000", 463],
  "san-francisco/2026": ["1599086052300", 296], "san-francisco/2025": ["1591787015200", 292], "san-francisco/2024": ["1463171554800", 287],
  "los-angeles/2025": ["1289740832900", 57], "los-angeles/2024": ["1314546283300", 57], "los-angeles/2023": ["1175504841500", 57],
};

test("Socrata numbers parse exactly and excess fractional precision is rejected", () => {
  assert.equal(parseCents("90071992547409930.01") + parseCents(".00".replace(".", "0.")), 9007199254740993001n);
  assert.equal(parseCents("-0.1000"), -10n);
  assert.equal(parseCents("+021.2"), 2120n);
  assert.throws(() => parseCents("1.001"));
  assert.throws(() => parseCents("1e3"));
  assert.equal(formatMoney("-100000000001"), "-$1,000,000,000.01");
});

for (const { id, fiscalYears } of supportedCities) {
  for (const fy of fiscalYears) {
    test(`${id} FY${fy} reconciles every independent control and citywide total`, async () => {
      const report = await audit(id, fy, undefined, 1500n);
      const [total, controls] = expected[`${id}/${fy}`];
      assert.equal(report.citywide.controlCents, total);
      assert.equal(report.citywide.rolledUpCents, total);
      assert.equal(report.citywide.fundControlCents, total);
      assert.equal(report.citywide.varianceCents, "0");
      assert.equal(report.citywide.status, "RECONCILED");
      assert.equal(report.reconciled, controls);
      assert.equal(report.funds.length, controls);
      assert.ok(report.funds.every((fund) => fund.varianceCents === "0" && fund.controlLines === fund.rolledUpLines));
      assert.ok(report.provenance.queries.citywide && report.provenance.fetchedAt);
    });
  }
}

test("controls flag missing source rows even at zero variance", () => {
  const snapshot = structuredClone(snapshotFor("chicago", 2026));
  snapshot.detail[0][7] -= 1;
  const result = reconcile("chicago", snapshot);
  assert.equal(result.citywide.varianceCents, "0");
  assert.equal(result.citywide.status, "VARIANCE");
  assert.equal(result.funds.find((fund) => fund.code === snapshot.detail[0][1])?.status, "VARIANCE");
});

test("live refresh uses queried aggregates with atomic fallback for the comparison", async () => {
  const load = async (_city: string, fy: number) => {
    const snapshot = structuredClone(snapshotFor("chicago", fy));
    snapshot.fetchedAt = "2026-12-07T23:05:00.000Z";
    return snapshot as never;
  };
  const live = await audit("chicago", 2026, 2025, 1500n, true, load);
  assert.equal(live.mode, "live");
  assert.equal(live.provenance.fetchedAt, "2026-12-07T23:05:00.000Z");
  const failed = await audit("chicago", 2026, 2025, 1500n, true, async (city, fy) => {
    if (fy === 2025) throw new Error("429");
    return load(city, fy);
  });
  assert.equal(failed.mode, "snapshot-fallback");
  assert.equal(failed.provenance.fetchedAt, snapshotFor("chicago", 2026).fetchedAt);
  assert.equal(failed.priorProvenance?.fetchedAt, snapshotFor("chicago", 2025).fetchedAt);
});

test("YoY identifies every anomaly category and uses a strict materiality boundary", async () => {
  const report = await audit("chicago", 2026, 2025, 1500n);
  assert.deepEqual([...new Set(report.anomalies.map((row) => row.type))].sort(), [
    "DROPPED_DEPARTMENT_OR_FUND", "MATERIAL_CUT", "MATERIAL_SURGE", "NEW_DEPARTMENT_OR_FUND",
  ]);
  const sfReport = await audit("san-francisco", 2026, 2025, 1500n);
  assert.deepEqual([...new Set(sfReport.anomalies.map((row) => row.type))].sort(), [
    "DROPPED_DEPARTMENT_OR_FUND", "MATERIAL_CUT", "MATERIAL_SURGE", "NEW_DEPARTMENT_OR_FUND", "ZERO_OR_NEGATIVE_APPROPRIATION",
  ]);
  const fund = report.funds[0];
  const at = (cents: string) => [{ ...fund, rolledUpCents: cents, departments: [] }];
  assert.equal(anomalies(at("115"), at("100"), 1500n).length, 0);
  assert.equal(anomalies(at("85"), at("100"), 1500n).length, 0);
  assert.equal(anomalies(at("116"), at("100"), 1500n)[0].type, "MATERIAL_SURGE");
  assert.equal(anomalies(at("84"), at("100"), 1500n)[0].type, "MATERIAL_CUT");
  assert.equal(anomalies(at("-84"), at("-100"), 1500n)[0].type, "MATERIAL_SURGE");
  assert.ok(anomalies(at("0"), at("100"), 1500n).some((row) => row.type === "ZERO_OR_NEGATIVE_APPROPRIATION"));
  assert.ok(anomalies(at("-50"), at("100"), 1500n).some((row) => row.type === "ZERO_OR_NEGATIVE_APPROPRIATION"));
});

const input: ProposalInput = {
  city: "chicago", fy: 2026, source: { fundCode: "0100", departmentCode: "27" },
  target: { fundCode: "0100", departmentCode: "41" }, amount: "250000.00",
  justification: "Move Corporate Fund appropriations from Finance to Public Health in the simulation.", proposerId: "analyst", proposerRole: "Budget Analyst",
};

function setup() {
  const state = emptyLedger();
  const secret = makeSecret();
  const snapshot = snapshotFor("chicago", 2026);
  const funds = reconcile("chicago", snapshot).funds;
  const proposal = (changes: Partial<ProposalInput> = {}) => propose(state, secret, { ...input, ...changes }, funds, snapshot);
  const approve = (authorization: CommitInput) => commit(state, secret, authorization, "2026-12-07T23:00:00.000Z");
  return { state, proposal, approve };
}

test("policy rejects zero, overspend, same-account, unknown and restricted transfers with explicit codes", async () => {
  const { proposal } = setup();
  const blocked: [Partial<ProposalInput>, string][] = [
    [{ amount: "0.00" }, "NON_POSITIVE_TRANSFER"],
    [{ amount: "-50" }, "NON_POSITIVE_TRANSFER"],
    [{ amount: "1000000000" }, "INSUFFICIENT_APPROPRIATION"],
    [{ target: input.source }, "SAME_ACCOUNT"],
    [{ target: { fundCode: "0100", departmentCode: "nonexistent" } }, "ACCOUNT_NOT_FOUND"],
    [{ source: { fundCode: "0740", departmentCode: "85" }, amount: "15000000" }, "CROSS_FUND_RESTRICTION_VIOLATION"],
    [{ source: { fundCode: "925F", departmentCode: "21" }, target: { fundCode: "0740", departmentCode: "85" } }, "CROSS_FUND_RESTRICTION_VIOLATION"],
  ];
  for (const [changes, code] of blocked) {
    const outcome = await proposal(changes);
    assert.equal(outcome.status, "POLICY_FAILED");
    assert.ok(outcome.violations?.some((violation) => violation.code === code));
  }
  const enterprise = await proposal({
    source: { fundCode: "0740", departmentCode: "85" }, target: { fundCode: "0740", departmentCode: "38" },
  });
  assert.equal(enterprise.status, "AWAITING_APPROVAL");
});

test("threshold edges require the named approval tiers", async () => {
  const { proposal } = setup();
  for (const [amount, gate] of [
    ["4999999.99", "DIRECTOR_APPROVAL_REQUIRED"], ["5000000", "DUAL_APPROVAL_REQUIRED"],
    ["25000000", "DUAL_APPROVAL_REQUIRED"], ["25000000.01", "COUNCIL_ORDINANCE_REQUIRED"],
  ]) {
    const outcome = await proposal({ amount });
    assert.equal(outcome.status, "AWAITING_APPROVAL");
    assert.equal(outcome.authority?.code, gate);
  }
});

test("dual approval separates authorities, locks the key, and produces one exact read-back", async () => {
  const { proposal, approve, state } = setup();
  const staged = await proposal({ amount: "15000000.01" });
  assert.equal(staged.status, "AWAITING_APPROVAL");
  const approval: CommitInput = {
    proposalId: staged.proposalId!, approvalToken: staged.approvalToken!,
    approverId: "cfo", approverRole: "CHIEF_FINANCIAL_OFFICER", idempotencyKey: "transfer-one",
  };
  await assert.rejects(approve({ ...approval, approvalToken: "0".repeat(64) }), { code: "INVALID_APPROVAL_TOKEN" });
  await assert.rejects(approve({ ...approval, approverId: "ANALYST" }), { code: "SEPARATION_OF_DUTIES" });
  await assert.rejects(approve({ ...approval, approverRole: "FINANCE_OFFICER" }), { code: "APPROVER_ROLE_NOT_AUTHORIZED" });
  assert.equal((await approve(approval)).status, "AWAITING_APPROVAL");
  assert.equal((await approve(approval)).status, "AWAITING_APPROVAL");
  assert.deepEqual(state.adjustments, {});
  await assert.rejects(approve({ ...approval, approverRole: "CONTROLLER" }), { code: "SEPARATION_OF_DUTIES" });
  const final: CommitInput = { ...approval, approverId: "controller", approverRole: "CONTROLLER" };
  await assert.rejects(approve({ ...final, idempotencyKey: "another-key" }), { code: "IDEMPOTENCY_CONFLICT" });
  const committed = await approve(final);
  assert.equal(committed.status, "COMMITTED");
  const replay = await approve(final);
  assert.equal(replay.status, "REPLAYED_IDEMPOTENT");
  assert.deepEqual(replay.receipt, committed.receipt);
  assert.equal(replay.receipt?.readBack.netChangeCents, "0");
  assert.equal(replay.receipt?.approvals.length, 2);
  assert.equal(BigInt(replay.receipt!.balances.source.beforeCents) - BigInt(replay.receipt!.balances.source.afterCents), 1500000001n);
  assert.equal(Object.keys(state.commits).length, 1);
});

test("council transfers require an ordinance reference and appropriate legislative authority", async () => {
  const { proposal, approve } = setup();
  const staged = await proposal({ amount: "40000000" });
  assert.equal(staged.status, "AWAITING_APPROVAL");
  const input: CommitInput = {
    proposalId: staged.proposalId!, approvalToken: staged.approvalToken!,
    approverId: "council-clerk", approverRole: "CITY_COUNCIL", idempotencyKey: "ordinance-check",
  };
  await assert.rejects(approve(input), { code: "COUNCIL_ORDINANCE_REQUIRED" });
  assert.equal((await approve({ ...input, ordinanceReference: "test-only- ordinance approval" })).status, "COMMITTED");
});

test("commit recalculates availability after another amendment spends the source", async () => {
  const { proposal, approve } = setup();
  const first = await proposal({ amount: "70000000" });
  const second = await proposal({ amount: "70000000" });
  assert.equal(first.status, "AWAITING_APPROVAL");
  assert.equal(second.status, "AWAITING_APPROVAL");
  const defaults = { approverId: "council-clerk", approverRole: "CITY_COUNCIL" as const, ordinanceReference: "simulation test" };
  await approve({ ...defaults, proposalId: first.proposalId!, approvalToken: first.approvalToken!, idempotencyKey: "first" });
  await assert.rejects(approve({ ...defaults, proposalId: second.proposalId!, approvalToken: second.approvalToken!, idempotencyKey: "second" }),
    { code: "INSUFFICIENT_APPROPRIATION" });
});
