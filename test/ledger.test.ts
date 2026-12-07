import assert from "node:assert/strict";
import { test } from "node:test";
import { snapshotFor } from "../src/data/service.js";
import { reconcile } from "../src/engine/audit.js";
import { roleLabel } from "../src/engine/authority.js";
import type { City, Snapshot } from "../src/engine/domain.js";
import { commit, emptyLedger, getCommit, makeSecret, propose, proposalStatus, verifyReadBack } from "../src/engine/ledger.js";
import type { CommitInput, ProposalInput } from "../src/engine/schemas.js";

const input: ProposalInput = {
  city: "chicago", fy: 2026, source: { fundCode: "0100", departmentCode: "27" },
  target: { fundCode: "0100", departmentCode: "41" }, amount: "250000.00",
  justification: "Move Corporate Fund appropriations from Finance to Public Health in the simulation.", proposerId: "analyst", proposerRole: "Budget Analyst",
};

function setup(city: City = "chicago", fy = 2026, snapshot: Snapshot = snapshotFor(city, fy)) {
  const state = emptyLedger();
  const secret = makeSecret();
  const funds = reconcile(city, snapshot).funds;
  const proposal = (changes: Partial<ProposalInput> = {}) => propose(state, secret, { ...input, city, fy, ...changes }, funds, snapshot);
  const approve = (authorization: CommitInput) => commit(state, secret, authorization, "2026-12-07T23:00:00.000Z");
  const staged = async (changes: Partial<ProposalInput> = {}) => {
    const outcome = await proposal(changes);
    assert.equal(outcome.status, "AWAITING_APPROVAL");
    return (fields: Omit<CommitInput, "proposalId" | "approvalToken">): CommitInput =>
      ({ proposalId: outcome.proposalId!, approvalToken: outcome.approvalToken!, ...fields });
  };
  return { state, proposal, approve, staged };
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
    assert.ok(outcome.violations?.some((violation) => violation.code === code), code);
  }
  const enterprise = await proposal({
    source: { fundCode: "0740", departmentCode: "85" }, target: { fundCode: "0740", departmentCode: "38" },
  });
  assert.equal(enterprise.status, "AWAITING_APPROVAL");
});

test("unreconciled controls block proposals", async () => {
  const snapshot = structuredClone(snapshotFor("chicago", 2026));
  const row = snapshot.detail.find((line) => line[1] === "0100");
  assert.ok(row);
  row[7] += 1;
  const outcome = await setup("chicago", 2026, snapshot).proposal();
  assert.equal(outcome.status, "POLICY_FAILED");
  assert.deepEqual(outcome.violations?.map((violation) => violation.code), ["UNRECONCILED_CONTROL"]);
});

test("Los Angeles cross-department transfers report unverified fund restrictions", async () => {
  const { proposal } = setup("los-angeles", 2025);
  const crossDepartment = await proposal({
    source: { fundCode: "70", departmentCode: "70LVL5" }, target: { fundCode: "38", departmentCode: "38LVL5" }, amount: "15000000",
  });
  assert.equal(crossDepartment.status, "POLICY_FAILED");
  const violation = crossDepartment.violations?.find((check) => check.name === "Fund Restriction Guard");
  assert.equal(violation?.code, "FUND_RESTRICTION_UNVERIFIED");
  assert.match(violation?.detail ?? "", /Los Angeles publishes appropriations by department without fund classification/);
  const sameDepartment = await proposal({ source: { fundCode: "54", departmentCode: "54W" }, target: { fundCode: "54", departmentCode: "54P" } });
  assert.equal(sameDepartment.status, "AWAITING_APPROVAL");
});

test("threshold edges require the named approval tiers with city officer titles", async () => {
  const { proposal } = setup();
  for (const [amount, gate] of [
    ["4999999.99", "DIRECTOR_APPROVAL_REQUIRED"], ["5000000", "DUAL_APPROVAL_REQUIRED"],
    ["25000000", "DUAL_APPROVAL_REQUIRED"], ["25000000.01", "COUNCIL_ORDINANCE_REQUIRED"],
  ]) {
    const outcome = await proposal({ amount });
    assert.equal(outcome.status, "AWAITING_APPROVAL");
    assert.equal(outcome.authority?.code, gate);
  }
  assert.equal((await proposal({ amount: "10000000" })).authority?.label, "Chief Financial Officer or Budget Director, plus Comptroller");
  assert.equal(roleLabel("CONTROLLER", "san-francisco"), "Controller");
  assert.equal(roleLabel("CONTROLLER", "los-angeles"), "Controller");
  assert.match((await proposal({ amount: "40000000" })).authority?.label ?? "", /^City Clerk, attesting an enacted City Council ordinance/);
});

test("dual approval records each approver's own key and commits one exact read-back", async () => {
  const { approve, staged, state } = setup();
  const approval = await staged({ amount: "15000000.01" });
  const first = approval({ approverId: "cfo", approverRole: "CHIEF_FINANCIAL_OFFICER", idempotencyKey: "approval-one" });
  await assert.rejects(approve({ ...first, approvalToken: "0".repeat(64) }), { code: "INVALID_APPROVAL_TOKEN" });
  await assert.rejects(approve({ ...first, approverId: "ANALYST" }), { code: "SEPARATION_OF_DUTIES" });
  await assert.rejects(approve({ ...first, approverRole: "FINANCE_OFFICER" }), { code: "APPROVER_ROLE_NOT_AUTHORIZED" });
  const recorded = await approve(first);
  assert.equal(recorded.status, "AWAITING_APPROVAL");
  assert.deepEqual(recorded.status === "AWAITING_APPROVAL" && recorded.remaining, [["CONTROLLER"]]);
  assert.equal((await approve(first)).status, "AWAITING_APPROVAL");
  assert.deepEqual(state.adjustments, {});
  await assert.rejects(approve({ ...first, approverRole: "CONTROLLER" }), { code: "IDEMPOTENCY_CONFLICT" });
  await assert.rejects(approve({ ...first, approverRole: "CONTROLLER", idempotencyKey: "approval-two" }), { code: "SEPARATION_OF_DUTIES" });
  await assert.rejects(approve({ ...first, approverId: "budget-director", approverRole: "BUDGET_DIRECTOR", idempotencyKey: "approval-two" }),
    { code: "ROLE_ALREADY_APPROVED" });
  const final = approval({ approverId: "comptroller", approverRole: "CONTROLLER", idempotencyKey: "approval-two" });
  await assert.rejects(approve({ ...final, idempotencyKey: "approval-one" }), { code: "IDEMPOTENCY_CONFLICT" });
  const committed = await approve(final);
  assert.equal(committed.status, "COMMITTED");
  const replay = await approve(final);
  assert.equal(replay.status, "REPLAYED_IDEMPOTENT");
  assert.ok(replay.status === "REPLAYED_IDEMPOTENT" && committed.status === "COMMITTED");
  assert.deepEqual(replay.receipt, committed.receipt);
  assert.equal((await approve(first)).status, "REPLAYED_IDEMPOTENT");
  assert.deepEqual(replay.receipt.approvals.map((entry) => entry.idempotencyKey), ["approval-one", "approval-two"]);
  assert.equal(replay.receipt.readBack.netChangeCents, "0");
  assert.equal(BigInt(replay.receipt.balances.source.beforeCents) - BigInt(replay.receipt.balances.source.afterCents), 1500000001n);
  assert.equal(getCommit(state, "approval-two"), committed.receipt);
  assert.equal(getCommit(state, "approval-one"), undefined);
  await assert.rejects(approve(approval({ approverId: "late", approverRole: "CONTROLLER", idempotencyKey: "approval-three" })), { code: "ALREADY_COMMITTED" });
});

test("proposal status reports pending approvals and the committed receipt", async () => {
  const { approve, staged, state } = setup();
  const approval = await staged({ amount: "10000000" });
  const first = approval({ approverId: "cfo", approverRole: "CHIEF_FINANCIAL_OFFICER", idempotencyKey: "one" });
  await approve(first);
  const pending = proposalStatus(state, first.proposalId);
  assert.equal(pending.status, "AWAITING_APPROVAL");
  assert.deepEqual(pending.approvals, [{ approverId: "cfo", approverRole: "CHIEF_FINANCIAL_OFFICER", ordinanceReference: undefined }]);
  assert.deepEqual(pending.remaining, [["CONTROLLER"]]);
  const done = await approve(approval({ approverId: "comptroller", approverRole: "CONTROLLER", idempotencyKey: "two" }));
  const status = proposalStatus(state, first.proposalId);
  assert.equal(status.status, "COMMITTED");
  assert.ok(status.status === "COMMITTED" && done.status === "COMMITTED");
  assert.deepEqual(status.receipt, done.receipt);
  assert.throws(() => proposalStatus(state, `p-${"0".repeat(64)}`), { code: "PROPOSAL_NOT_FOUND", httpStatus: 404 });
});

test("unknown proposals and cross-proposal keys are rejected", async () => {
  const { approve, staged } = setup();
  const first = await staged();
  const second = await staged();
  await assert.rejects(approve({ ...first({ approverId: "fo", approverRole: "FINANCE_OFFICER", idempotencyKey: "k" }), proposalId: `p-${"a".repeat(64)}` }),
    { code: "PROPOSAL_NOT_FOUND", httpStatus: 404 });
  assert.equal((await approve(first({ approverId: "fo", approverRole: "FINANCE_OFFICER", idempotencyKey: "shared" }))).status, "COMMITTED");
  await assert.rejects(approve(second({ approverId: "fo", approverRole: "FINANCE_OFFICER", idempotencyKey: "shared" })), { code: "IDEMPOTENCY_CONFLICT" });
});

test("ordinance tiers require a well-formed enacted ordinance number", async () => {
  const { approve, staged } = setup();
  const approval = await staged({ amount: "40000000" });
  const clerk = approval({ approverId: "city-clerk", approverRole: "CITY_COUNCIL", idempotencyKey: "ordinance-check" });
  await assert.rejects(approve(clerk), { code: "COUNCIL_ORDINANCE_REQUIRED" });
  for (const ordinanceReference of ["x", "ordinance", "#2026", "O2026-1042; DROP", "1".repeat(42)]) {
    await assert.rejects(approve({ ...clerk, ordinanceReference }), { code: "INVALID_ORDINANCE_REFERENCE", httpStatus: 400 }, ordinanceReference);
  }
  assert.equal((await approve({ ...clerk, ordinanceReference: "Ord. 2026-042" })).status, "COMMITTED");
  const other = (await staged({ amount: "30000000" }))({ approverId: "city-clerk", approverRole: "CITY_COUNCIL", idempotencyKey: "second", ordinanceReference: "O2026-1042" });
  assert.equal((await approve(other)).status, "COMMITTED");
});

test("San Francisco ordinance transfers need the Clerk of the Board", async () => {
  const { approve, staged } = setup("san-francisco", 2026);
  const approval = await staged({
    source: { fundCode: "GEN_FUND~10000", departmentCode: "HSA" }, target: { fundCode: "GEN_FUND~10000", departmentCode: "DPH" }, amount: "40000000",
  });
  const council = approval({ approverId: "clerk", approverRole: "CITY_COUNCIL", idempotencyKey: "sf", ordinanceReference: "250-26" });
  await assert.rejects(approve(council), { code: "APPROVER_ROLE_NOT_AUTHORIZED" });
  const board = await approve({ ...council, approverRole: "BOARD_OF_SUPERVISORS" });
  assert.equal(board.status, "COMMITTED");
  assert.ok(board.status === "COMMITTED");
  assert.equal(board.receipt.approvals[0].ordinanceReference, "250-26");
});

test("commit recalculates availability after another amendment spends the source", async () => {
  const { approve, staged } = setup();
  const first = await staged({ amount: "70000000" });
  const second = await staged({ amount: "70000000" });
  const clerk = { approverId: "city-clerk", approverRole: "CITY_COUNCIL" as const, ordinanceReference: "O2026-1042" };
  await approve(first({ ...clerk, idempotencyKey: "first" }));
  await assert.rejects(approve(second({ ...clerk, idempotencyKey: "second" })), { code: "INSUFFICIENT_APPROPRIATION" });
});

test("read-back verification checks persisted balances against every receipt", async () => {
  const { approve, staged, state } = setup();
  const officer = { approverId: "fo", approverRole: "FINANCE_OFFICER" as const };
  const first = await approve((await staged({ amount: "100.00" }))({ ...officer, idempotencyKey: "a" }));
  const second = await approve((await staged({ amount: "250.00" }))({ ...officer, idempotencyKey: "b" }));
  assert.ok(first.status === "COMMITTED" && second.status === "COMMITTED");
  assert.equal(await verifyReadBack(first.receipt, state), first.receipt);
  assert.equal(await verifyReadBack(second.receipt, state), second.receipt);

  const tampered = structuredClone(state);
  const [sourceKey] = Object.keys(tampered.adjustments);
  tampered.adjustments[sourceKey] = (BigInt(tampered.adjustments[sourceKey]) + 1n).toString();
  await assert.rejects(verifyReadBack(first.receipt, tampered), { code: "READ_BACK_MISMATCH" });
  await assert.rejects(verifyReadBack({ ...first.receipt, readBackHash: "0".repeat(64) }, state), { code: "READ_BACK_MISMATCH" });
  const forged = structuredClone(first.receipt);
  forged.readBack.sourceCents = forged.balances.source.afterCents = (BigInt(forged.balances.source.afterCents) - 1n).toString();
  await assert.rejects(verifyReadBack(forged, state), { code: "READ_BACK_MISMATCH" });
  await assert.rejects(verifyReadBack(first.receipt, emptyLedger()), { code: "READ_BACK_MISMATCH" });
});
