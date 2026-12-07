import { parseCents } from "../data/socrata.mjs";
import type { Cents, Fund, Snapshot } from "./domain.js";
import type { ApprovalRole, CommitInput, ProposalInput } from "./schemas.js";

const encoder = new TextEncoder();
const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), (n) => n.toString(16).padStart(2, "0")).join("");
const unhex = (value: string) => Uint8Array.from(value.match(/.{2}/g) ?? [], (n) => Number.parseInt(n, 16));
export const hash = async (data: unknown) => hex(await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(data))));
export const makeSecret = () => hex(crypto.getRandomValues(new Uint8Array(32)).buffer);
const hmacKey = (secret: string) => crypto.subtle.importKey("raw", unhex(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
export const sign = async (secret: string, value: string) =>
  hex(await crypto.subtle.sign("HMAC", await hmacKey(secret), encoder.encode(value)));
export const verifySignature = async (secret: string, value: string, signature: string) =>
  /^[0-9a-f]{64}$/.test(signature) && crypto.subtle.verify("HMAC", await hmacKey(secret), unhex(signature), encoder.encode(value));

const names: Record<ApprovalRole, string> = {
  DEPARTMENT_BUDGET_DIRECTOR: "Department Budget Director", FINANCE_OFFICER: "Finance Officer",
  CHIEF_FINANCIAL_OFFICER: "Chief Financial Officer", BUDGET_DIRECTOR: "Budget Director", CONTROLLER: "Controller",
  CITY_COUNCIL: "City Council", BOARD_OF_SUPERVISORS: "Board of Supervisors",
};
export const approvalRoleLabels = names;

function authority(amount: bigint, city: ProposalInput["city"]) {
  if (amount > 2_500_000_000n) {
    const roles: ApprovalRole[][] = [[city === "san-francisco" ? "BOARD_OF_SUPERVISORS" : "CITY_COUNCIL"]];
    return { code: "COUNCIL_ORDINANCE_REQUIRED" as const, roles, label: `${names[roles[0][0]]} ordinance and reference` };
  }
  if (amount >= 500_000_000n) {
    const roles: ApprovalRole[][] = [["CHIEF_FINANCIAL_OFFICER", "BUDGET_DIRECTOR"], ["CONTROLLER"]];
    return { code: "DUAL_APPROVAL_REQUIRED" as const, roles, label: "Chief Financial Officer or Budget Director, plus Controller" };
  }
  const roles: ApprovalRole[][] = [["DEPARTMENT_BUDGET_DIRECTOR", "FINANCE_OFFICER"]];
  return { code: "DIRECTOR_APPROVAL_REQUIRED" as const, roles, label: "Department Budget Director or Finance Officer" };
}

const proposerKey = (id: string) => id.toLowerCase();
const accountKey = (input: ProposalInput, account: ProposalInput["source"]) =>
  JSON.stringify([input.city, input.fy, account.fundCode, account.departmentCode]);

interface Check {
  name: string;
  status: "PASS" | "BLOCKED" | "REQUIRED";
  code?: string;
  detail: string;
}

interface Approval {
  approverId: string;
  approverRole: ApprovalRole;
  ordinanceReference?: string;
}
interface Proposal {
  proposalId: string;
  proposalHash: string;
  input: ProposalInput;
  amountCents: Cents;
  sourceBaseCents: Cents;
  targetBaseCents: Cents;
  provenance: { datasetId: string; endpoint: string; fetchedAt: string };
  authority: ReturnType<typeof authority>;
  approvals: Approval[];
  idempotencyKey?: string;
  commitId?: string;
}
interface Balances {
  source: { fundCode: string; departmentCode: string; beforeCents: Cents; afterCents: Cents };
  target: { fundCode: string; departmentCode: string; beforeCents: Cents; afterCents: Cents };
}
interface ReadBack {
  sourceCents: Cents;
  targetCents: Cents;
  netChangeCents: Cents;
}
type ReceiptBody = {
  commitId: string;
  proposalId: string;
  proposalHash: string;
  idempotencyKey: string;
  committedAt: string;
  city: ProposalInput["city"];
  fy: ProposalInput["fy"];
  dataset: Proposal["provenance"];
  proposerId: string;
  proposerRole: string;
  justification: string;
  approvals: Approval[];
  amountCents: Cents;
  balances: Balances;
  readBack: ReadBack;
};
export interface Receipt extends ReceiptBody {
  readBackHash: string;
}

export interface LedgerState {
  proposals: Record<string, Proposal>;
  adjustments: Record<string, Cents>;
  commits: Record<string, Receipt>;
}

export const emptyLedger = (): LedgerState => ({ proposals: {}, adjustments: {}, commits: {} });

export class LedgerError extends Error {
  constructor(public code: string, message: string, public httpStatus = 409) {
    super(message);
  }
}

function currentBalance(state: LedgerState, key: string, baseline: Cents) {
  return BigInt(baseline) + BigInt(state.adjustments[key] ?? "0");
}

export async function propose(state: LedgerState, secret: string, input: ProposalInput,
  funds: Fund[], snapshot: Snapshot) {
  const sourceFund = funds.find((fund) => fund.code === input.source.fundCode);
  const targetFund = funds.find((fund) => fund.code === input.target.fundCode);
  const source = sourceFund?.departments.find((department) => department.code === input.source.departmentCode);
  const target = targetFund?.departments.find((department) => department.code === input.target.departmentCode);
  const sourceKey = accountKey(input, input.source);
  const targetKey = accountKey(input, input.target);
  const amount = parseCents(input.amount);
  const available = source ? currentBalance(state, sourceKey, source.totalCents) : 0n;
  const crossFund = sourceFund && targetFund && sourceFund.code !== targetFund.code;
  const restriction = crossFund && (sourceFund.restriction !== "UNRESTRICTED" || targetFund.restriction === "UNVERIFIED");
  const invalid = !source || !target ? ["ACCOUNT_NOT_FOUND", "Select an existing source and target appropriation."]
    : sourceFund?.status !== "RECONCILED" || targetFund?.status !== "RECONCILED" ? ["UNRECONCILED_CONTROL", "Both source and target controls must reconcile."]
    : sourceKey === targetKey ? ["SAME_ACCOUNT", "Select two distinct appropriations."]
    : amount <= 0n ? ["NON_POSITIVE_TRANSFER", "Enter a positive transfer amount."]
    : amount > available ? ["INSUFFICIENT_APPROPRIATION", "The transfer exceeds the source appropriation."] : undefined;
  const gate = authority(amount, input.city);
  const checks: Check[] = [
    invalid ? { name: "Balanced Budget", status: "BLOCKED", code: invalid[0], detail: invalid[1] }
      : { name: "Balanced Budget", status: "PASS", detail: "The debit and credit net to $0.00." },
    restriction
      ? { name: "Fund Restriction Guard", status: "BLOCKED", code: "CROSS_FUND_RESTRICTION_VIOLATION",
          detail: "The modeled municipal restriction blocks transfers out of a restricted fund or across controls with unverified fund restrictions." }
      : { name: "Fund Restriction Guard", status: "PASS", detail: "The modeled fund restriction allows the selected account pairing." },
    { name: "Authority Threshold", status: "REQUIRED", code: gate.code, detail: gate.label },
    { name: "Human Approval", status: "REQUIRED", detail: "Use an approver ID distinct from the proposer. Dual approval requires two distinct approvers." },
  ];
  if (!source || !target || invalid || restriction) {
    return { status: "POLICY_FAILED" as const, checks, violations: checks.filter((check) => check.status === "BLOCKED") };
  }

  const provenance = { datasetId: snapshot.datasetId, endpoint: snapshot.endpoint, fetchedAt: snapshot.fetchedAt };
  const proposalHash = await hash([input, amount.toString(), source.totalCents, target.totalCents, provenance]);
  const proposalId = `p-${await hash([crypto.randomUUID(), proposalHash])}`;
  const proposal = {
    proposalId, proposalHash, input, amountCents: amount.toString(), sourceBaseCents: source.totalCents,
    targetBaseCents: target.totalCents, provenance, authority: gate, approvals: [],
  };
  state.proposals[proposalId] = proposal;
  return {
    status: "AWAITING_APPROVAL" as const, checks, proposalId, proposalHash, authority: gate,
    approvalToken: await sign(secret, `approval:${proposalId}:${proposalHash}`), provenance,
  };
}

function requestKey(value: string) {
  return `k:${value}`;
}

function sameApprover(approval: Approval, input: CommitInput) {
  return proposerKey(approval.approverId) === proposerKey(input.approverId) &&
    approval.approverRole === input.approverRole && approval.ordinanceReference === input.ordinanceReference;
}

export async function validateApproval(state: LedgerState, secret: string, input: CommitInput) {
  const proposal = state.proposals[input.proposalId];
  if (!proposal) throw new LedgerError("PROPOSAL_NOT_FOUND", "Proposal not found in this ledger.", 404);
  if (!await verifySignature(secret, `approval:${proposal.proposalId}:${proposal.proposalHash}`, input.approvalToken)) {
    throw new LedgerError("INVALID_APPROVAL_TOKEN", "The approval token does not match this proposal.", 403);
  }
  if (proposerKey(input.approverId) === proposerKey(proposal.input.proposerId)) {
    throw new LedgerError("SEPARATION_OF_DUTIES", "The proposer cannot approve their own amendment.", 403);
  }
  const key = requestKey(input.idempotencyKey);
  const receipt = state.commits[key];
  if (receipt && (receipt.proposalId !== input.proposalId || !sameApprover(receipt.approvals.at(-1)!, input))) {
    throw new LedgerError("IDEMPOTENCY_CONFLICT", "This key identifies a different approval or proposal.");
  }
  if (proposal.commitId && !receipt) throw new LedgerError("ALREADY_COMMITTED", "Retry using the original idempotency key.");
  if (proposal.idempotencyKey && proposal.idempotencyKey !== input.idempotencyKey) {
    throw new LedgerError("IDEMPOTENCY_CONFLICT", "Use the key reserved by the first approval.");
  }
  if (Object.values(state.proposals).some((value) => value !== proposal && value.idempotencyKey === input.idempotencyKey)) {
    throw new LedgerError("IDEMPOTENCY_CONFLICT", "This key is reserved by a different proposal.");
  }
  const role = proposal.authority.roles.find((roles) => roles.includes(input.approverRole));
  if (!role) throw new LedgerError("APPROVER_ROLE_NOT_AUTHORIZED", "This role cannot approve the indicated authority tier.", 403);
  if (proposal.authority.code === "COUNCIL_ORDINANCE_REQUIRED" && !input.ordinanceReference) {
    throw new LedgerError("COUNCIL_ORDINANCE_REQUIRED", "Supply the council ordinance reference.", 403);
  }
  const previous = proposal.approvals.find((approval) => proposerKey(approval.approverId) === proposerKey(input.approverId));
  if (previous && !sameApprover(previous, input)) throw new LedgerError("SEPARATION_OF_DUTIES", "Use a distinct approver for each authority.", 403);
  if (!previous && proposal.approvals.some((approval) => role.includes(approval.approverRole))) {
    throw new LedgerError("ROLE_ALREADY_APPROVED", "An approver in this authority group already approved. Use a remaining approval role.", 409);
  }
  return { proposal, receipt, needsConfirmation: !previous && !receipt };
}

export async function verifyReadBack(receipt: Receipt) {
  const { readBackHash, ...payload } = receipt;
  const { source, target } = payload.balances;
  const debit = BigInt(source.beforeCents) - BigInt(source.afterCents);
  const credit = BigInt(target.afterCents) - BigInt(target.beforeCents);
  if (debit !== BigInt(receipt.amountCents) || credit !== debit ||
    payload.readBack.sourceCents !== source.afterCents || payload.readBack.targetCents !== target.afterCents ||
    payload.readBack.netChangeCents !== "0" || await hash(payload) !== readBackHash) {
    throw new LedgerError("READ_BACK_MISMATCH", "Stored balances or receipt hash did not verify.", 500);
  }
  return receipt;
}

export async function commit(state: LedgerState, secret: string, input: CommitInput, committedAt: string) {
  const { proposal, receipt } = await validateApproval(state, secret, input);
  if (receipt) return { status: "REPLAYED_IDEMPOTENT" as const, receipt: await verifyReadBack(receipt) };

  const approvals = [...proposal.approvals];
  if (!approvals.some((approval) => sameApprover(approval, input))) {
    approvals.push({ approverId: input.approverId, approverRole: input.approverRole, ordinanceReference: input.ordinanceReference });
  }
  const remaining = proposal.authority.roles.filter((roles) => !approvals.some((approval) => roles.includes(approval.approverRole)));
  if (remaining.length) {
    proposal.approvals = approvals;
    proposal.idempotencyKey = input.idempotencyKey;
    return { status: "AWAITING_APPROVAL" as const, proposalId: proposal.proposalId, approvals, remaining };
  }

  const amount = BigInt(proposal.amountCents);
  const source = accountKey(proposal.input, proposal.input.source);
  const target = accountKey(proposal.input, proposal.input.target);
  const beforeSource = currentBalance(state, source, proposal.sourceBaseCents);
  const beforeTarget = currentBalance(state, target, proposal.targetBaseCents);
  if (amount > beforeSource) throw new LedgerError("INSUFFICIENT_APPROPRIATION", "The available source balance changed after proposal.");

  const nextSource = (beforeSource - amount).toString();
  const nextTarget = (beforeTarget + amount).toString();
  const balances = {
    source: { ...proposal.input.source, beforeCents: beforeSource.toString(), afterCents: nextSource },
    target: { ...proposal.input.target, beforeCents: beforeTarget.toString(), afterCents: nextTarget },
  };
  const nextAdjustments = {
    ...state.adjustments,
    [source]: (BigInt(nextSource) - BigInt(proposal.sourceBaseCents)).toString(),
    [target]: (BigInt(nextTarget) - BigInt(proposal.targetBaseCents)).toString(),
  };
  const sourceReadBack = BigInt(proposal.sourceBaseCents) + BigInt(nextAdjustments[source]);
  const targetReadBack = BigInt(proposal.targetBaseCents) + BigInt(nextAdjustments[target]);
  const readBack = {
    sourceCents: sourceReadBack.toString(), targetCents: targetReadBack.toString(),
    netChangeCents: (sourceReadBack + targetReadBack - beforeSource - beforeTarget).toString(),
  };
  const commitId = `c-${await hash([proposal.proposalId, input.idempotencyKey])}`;
  const body = {
    commitId, proposalId: proposal.proposalId, proposalHash: proposal.proposalHash, idempotencyKey: input.idempotencyKey,
    committedAt, city: proposal.input.city, fy: proposal.input.fy, dataset: proposal.provenance,
    proposerId: proposal.input.proposerId, proposerRole: proposal.input.proposerRole,
    justification: proposal.input.justification, approvals, amountCents: proposal.amountCents, balances, readBack,
  };
  const saved = await verifyReadBack({ ...body, readBackHash: await hash(body) });
  state.adjustments = nextAdjustments;
  state.commits[requestKey(input.idempotencyKey)] = saved;
  proposal.approvals = approvals;
  proposal.idempotencyKey = input.idempotencyKey;
  proposal.commitId = commitId;
  return { status: "COMMITTED" as const, receipt: saved };
}
