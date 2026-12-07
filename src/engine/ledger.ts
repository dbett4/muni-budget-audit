import { authority, isOrdinanceReference } from "./authority.js";
import type { ApprovalRole, Authority } from "./authority.js";
import { parseCents } from "./domain.js";
import type { Cents, City, Fund, Snapshot } from "./domain.js";
import type { CommitInput, ProposalInput } from "./schemas.js";

const encoder = new TextEncoder();
const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), (n) => n.toString(16).padStart(2, "0")).join("");
const unhex = (value: string) => Uint8Array.from(value.match(/.{2}/g) ?? [], (n) => Number.parseInt(n, 16));
const hash = async (data: unknown) => hex(await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(data))));
export const makeSecret = () => hex(crypto.getRandomValues(new Uint8Array(32)).buffer);
const hmacKey = (secret: string) => crypto.subtle.importKey("raw", unhex(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
export const sign = async (secret: string, value: string) =>
  hex(await crypto.subtle.sign("HMAC", await hmacKey(secret), encoder.encode(value)));
export const verifySignature = async (secret: string, value: string, signature: string) =>
  /^[0-9a-f]{64}$/.test(signature) && crypto.subtle.verify("HMAC", await hmacKey(secret), unhex(signature), encoder.encode(value));

type Account = ProposalInput["source"];
const actorKey = (id: string) => id.toLowerCase();
const accountKey = (city: City, fy: number, account: Account) => JSON.stringify([city, fy, account.fundCode, account.departmentCode]);
const commitKey = (idempotencyKey: string) => `k:${idempotencyKey}`;

interface Check {
  name: string;
  status: "PASS" | "BLOCKED" | "REQUIRED";
  code?: string;
  detail: string;
}

interface Approval {
  approverId: string;
  approverRole: ApprovalRole;
  idempotencyKey: string;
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
  authority: Authority;
  approvals: Approval[];
  commitId?: string;
}

interface Balance extends Account {
  beforeCents: Cents;
  afterCents: Cents;
}

interface ReceiptBody {
  commitId: string;
  proposalId: string;
  proposalHash: string;
  idempotencyKey: string;
  committedAt: string;
  city: City;
  fy: number;
  dataset: Proposal["provenance"];
  proposerId: string;
  proposerRole: string;
  justification: string;
  approvals: Approval[];
  amountCents: Cents;
  balances: { source: Balance; target: Balance };
  readBack: { sourceCents: Cents; targetCents: Cents; netChangeCents: Cents };
}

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

function restrictionCheck(sourceFund: Fund | undefined, targetFund: Fund | undefined): Check {
  const name = "Fund Restriction Guard";
  if (!sourceFund || !targetFund || sourceFund.code === targetFund.code) {
    return { name, status: "PASS", detail: "The modeled fund restriction allows the selected account pairing." };
  }
  if (sourceFund.restriction === "LEGALLY_RESTRICTED") {
    return { name, status: "BLOCKED", code: "CROSS_FUND_RESTRICTION_VIOLATION",
      detail: `The modeled restriction blocks transfers out of ${sourceFund.name}, a ${sourceFund.fundClass} fund, into another fund.` };
  }
  if (sourceFund.restriction === "UNVERIFIED" || targetFund.restriction === "UNVERIFIED") {
    return { name, status: "BLOCKED", code: "FUND_RESTRICTION_UNVERIFIED",
      detail: "Los Angeles publishes appropriations by department without fund classification, so the simulation cannot verify fund restrictions for a cross-department transfer." };
  }
  return { name, status: "PASS", detail: "The modeled fund restriction allows the selected account pairing." };
}

export async function propose(state: LedgerState, secret: string, input: ProposalInput, funds: Fund[], snapshot: Snapshot) {
  const sourceFund = funds.find((fund) => fund.code === input.source.fundCode);
  const targetFund = funds.find((fund) => fund.code === input.target.fundCode);
  const source = sourceFund?.departments.find((department) => department.code === input.source.departmentCode);
  const target = targetFund?.departments.find((department) => department.code === input.target.departmentCode);
  const sourceKey = accountKey(input.city, input.fy, input.source);
  const targetKey = accountKey(input.city, input.fy, input.target);
  const amount = parseCents(input.amount);
  const available = source ? currentBalance(state, sourceKey, source.totalCents) : 0n;
  const invalid = !source || !target ? ["ACCOUNT_NOT_FOUND", "Select an existing source and target appropriation."]
    : sourceFund?.status !== "RECONCILED" || targetFund?.status !== "RECONCILED" ? ["UNRECONCILED_CONTROL", "Both source and target controls must reconcile."]
    : sourceKey === targetKey ? ["SAME_ACCOUNT", "Select two distinct appropriations."]
    : amount <= 0n ? ["NON_POSITIVE_TRANSFER", "Enter a positive transfer amount."]
    : amount > available ? ["INSUFFICIENT_APPROPRIATION", "The transfer exceeds the source appropriation."] : undefined;
  const restriction = restrictionCheck(sourceFund, targetFund);
  const gate = authority(amount, input.city);
  const checks: Check[] = [
    invalid ? { name: "Balanced Budget", status: "BLOCKED", code: invalid[0], detail: invalid[1] }
      : { name: "Balanced Budget", status: "PASS", detail: "The debit and credit net to $0.00." },
    restriction,
    { name: "Authority Threshold", status: "REQUIRED", code: gate.code, detail: gate.label },
    { name: "Human Approval", status: "REQUIRED", detail: "Approvers declare their own IDs and roles. Each approver ID must differ from the proposer and from every other approver." },
  ];
  if (!source || !target || invalid || restriction.status === "BLOCKED") {
    return { status: "POLICY_FAILED" as const, checks, violations: checks.filter((check) => check.status === "BLOCKED") };
  }

  const provenance = { datasetId: snapshot.datasetId, endpoint: snapshot.endpoint, fetchedAt: snapshot.fetchedAt };
  const proposalHash = await hash([input, amount.toString(), source.totalCents, target.totalCents, provenance]);
  const proposalId = `p-${await hash([crypto.randomUUID(), proposalHash])}`;
  state.proposals[proposalId] = {
    proposalId, proposalHash, input, amountCents: amount.toString(), sourceBaseCents: source.totalCents,
    targetBaseCents: target.totalCents, provenance, authority: gate, approvals: [],
  };
  return {
    status: "AWAITING_APPROVAL" as const, checks, proposalId, proposalHash, authority: gate,
    approvalToken: await sign(secret, `approval:${proposalId}:${proposalHash}`), provenance,
  };
}

export function getCommit(state: LedgerState, idempotencyKey: string): Receipt | undefined {
  return state.commits[commitKey(idempotencyKey)];
}

function committedReceipt(state: LedgerState, proposal: Proposal) {
  return proposal.commitId ? Object.values(state.commits).find((receipt) => receipt.commitId === proposal.commitId) : undefined;
}

function remainingRoles(proposal: Proposal, approvals: Approval[]) {
  return proposal.authority.roles.filter((group) => !approvals.some((approval) => group.includes(approval.approverRole)));
}

function view(proposal: Proposal) {
  const { city, fy, source, target } = proposal.input;
  return {
    proposalId: proposal.proposalId, city, fy, amountCents: proposal.amountCents, source, target, authority: proposal.authority,
    approvals: proposal.approvals.map(({ approverId, approverRole, ordinanceReference }) => ({ approverId, approverRole, ordinanceReference })),
    remaining: remainingRoles(proposal, proposal.approvals),
  };
}

export function proposalStatus(state: LedgerState, proposalId: string) {
  const proposal = state.proposals[proposalId];
  if (!proposal) throw new LedgerError("PROPOSAL_NOT_FOUND", "Proposal not found in this ledger.", 404);
  const receipt = committedReceipt(state, proposal);
  return receipt ? { status: "COMMITTED" as const, ...view(proposal), receipt } : { status: "AWAITING_APPROVAL" as const, ...view(proposal) };
}

function sameApproval(approval: Approval, input: CommitInput) {
  return actorKey(approval.approverId) === actorKey(input.approverId) &&
    approval.approverRole === input.approverRole && approval.ordinanceReference === input.ordinanceReference;
}

function findApproval(state: LedgerState, idempotencyKey: string) {
  for (const proposal of Object.values(state.proposals)) {
    const approval = proposal.approvals.find((entry) => entry.idempotencyKey === idempotencyKey);
    if (approval) return { proposal, approval };
  }
  return undefined;
}

export async function validateApproval(state: LedgerState, secret: string, input: CommitInput) {
  const proposal = state.proposals[input.proposalId];
  if (!proposal) throw new LedgerError("PROPOSAL_NOT_FOUND", "Proposal not found in this ledger.", 404);
  if (!await verifySignature(secret, `approval:${proposal.proposalId}:${proposal.proposalHash}`, input.approvalToken)) {
    throw new LedgerError("INVALID_APPROVAL_TOKEN", "The approval token does not match this proposal.", 403);
  }
  if (actorKey(input.approverId) === actorKey(proposal.input.proposerId)) {
    throw new LedgerError("SEPARATION_OF_DUTIES", "The proposer cannot approve their own amendment.", 403);
  }
  const used = findApproval(state, input.idempotencyKey);
  if (used) {
    if (used.proposal !== proposal || !sameApproval(used.approval, input)) {
      throw new LedgerError("IDEMPOTENCY_CONFLICT", "This idempotency key belongs to a different approval or proposal.");
    }
    return { proposal, replay: true };
  }
  if (proposal.commitId) throw new LedgerError("ALREADY_COMMITTED", "This amendment is committed. Retry with the final approval's idempotency key.");
  const group = proposal.authority.roles.find((roles) => roles.includes(input.approverRole));
  if (!group) throw new LedgerError("APPROVER_ROLE_NOT_AUTHORIZED", "This role cannot approve the indicated authority tier.", 403);
  if (input.ordinanceReference !== undefined && !isOrdinanceReference(input.ordinanceReference)) {
    throw new LedgerError("INVALID_ORDINANCE_REFERENCE", "Enter the enacted ordinance number, such as O2026-1042 or Ord. 2026-042.", 400);
  }
  if (proposal.authority.code === "COUNCIL_ORDINANCE_REQUIRED" && !input.ordinanceReference) {
    throw new LedgerError("COUNCIL_ORDINANCE_REQUIRED", "Supply the enacted ordinance number.", 403);
  }
  if (proposal.approvals.some((approval) => actorKey(approval.approverId) === actorKey(input.approverId))) {
    throw new LedgerError("SEPARATION_OF_DUTIES", "Use a distinct approver for each authority.", 403);
  }
  if (proposal.approvals.some((approval) => group.includes(approval.approverRole))) {
    throw new LedgerError("ROLE_ALREADY_APPROVED", "An approver in this authority group already approved. Use a remaining approval role.");
  }
  return { proposal, replay: false };
}

export async function verifyReadBack(receipt: Receipt, state: LedgerState) {
  const mismatch = new LedgerError("READ_BACK_MISMATCH", "Stored balances or receipt hash did not verify.", 500);
  const { readBackHash, ...body } = receipt;
  const { source, target } = body.balances;
  const amount = BigInt(body.amountCents);
  if (BigInt(source.beforeCents) - BigInt(source.afterCents) !== amount || BigInt(target.afterCents) - BigInt(target.beforeCents) !== amount ||
    body.readBack.sourceCents !== source.afterCents || body.readBack.targetCents !== target.afterCents ||
    body.readBack.netChangeCents !== "0" || await hash(body) !== readBackHash) throw mismatch;

  const proposal = state.proposals[receipt.proposalId];
  if (!proposal || getCommit(state, receipt.idempotencyKey)?.readBackHash !== readBackHash) throw mismatch;
  const sourceKey = accountKey(receipt.city, receipt.fy, source);
  const targetKey = accountKey(receipt.city, receipt.fy, target);
  const running = new Map<string, bigint>();
  const move = (key: string, delta: bigint) => running.set(key, (running.get(key) ?? 0n) + delta);
  for (const stored of Object.values(state.commits)) {
    move(accountKey(stored.city, stored.fy, stored.balances.source), -BigInt(stored.amountCents));
    move(accountKey(stored.city, stored.fy, stored.balances.target), BigInt(stored.amountCents));
    if (stored.readBackHash === readBackHash && (
      BigInt(proposal.sourceBaseCents) + (running.get(sourceKey) ?? 0n) !== BigInt(source.afterCents) ||
      BigInt(proposal.targetBaseCents) + (running.get(targetKey) ?? 0n) !== BigInt(target.afterCents))) throw mismatch;
  }
  for (const key of [sourceKey, targetKey]) {
    if ((running.get(key) ?? 0n) !== BigInt(state.adjustments[key] ?? "0")) throw mismatch;
  }
  return receipt;
}

export async function commit(state: LedgerState, secret: string, input: CommitInput, committedAt: string) {
  const { proposal, replay } = await validateApproval(state, secret, input);
  if (replay) {
    const receipt = committedReceipt(state, proposal);
    if (receipt) return { status: "REPLAYED_IDEMPOTENT" as const, receipt: await verifyReadBack(receipt, state) };
    return { status: "AWAITING_APPROVAL" as const, ...view(proposal) };
  }

  const approvals = [...proposal.approvals, {
    approverId: input.approverId, approverRole: input.approverRole, idempotencyKey: input.idempotencyKey,
    ...(input.ordinanceReference === undefined ? {} : { ordinanceReference: input.ordinanceReference }),
  }];
  if (remainingRoles(proposal, approvals).length) {
    proposal.approvals = approvals;
    return { status: "AWAITING_APPROVAL" as const, ...view(proposal) };
  }

  const { city, fy } = proposal.input;
  const amount = BigInt(proposal.amountCents);
  const sourceKey = accountKey(city, fy, proposal.input.source);
  const targetKey = accountKey(city, fy, proposal.input.target);
  const beforeSource = currentBalance(state, sourceKey, proposal.sourceBaseCents);
  const beforeTarget = currentBalance(state, targetKey, proposal.targetBaseCents);
  if (amount > beforeSource) throw new LedgerError("INSUFFICIENT_APPROPRIATION", "The available source balance changed after proposal.");

  const afterSource = beforeSource - amount;
  const afterTarget = beforeTarget + amount;
  const commitId = `c-${await hash([proposal.proposalId, input.idempotencyKey])}`;
  const body: ReceiptBody = {
    commitId, proposalId: proposal.proposalId, proposalHash: proposal.proposalHash, idempotencyKey: input.idempotencyKey,
    committedAt, city, fy, dataset: proposal.provenance,
    proposerId: proposal.input.proposerId, proposerRole: proposal.input.proposerRole,
    justification: proposal.input.justification, approvals, amountCents: proposal.amountCents,
    balances: {
      source: { ...proposal.input.source, beforeCents: beforeSource.toString(), afterCents: afterSource.toString() },
      target: { ...proposal.input.target, beforeCents: beforeTarget.toString(), afterCents: afterTarget.toString() },
    },
    readBack: { sourceCents: afterSource.toString(), targetCents: afterTarget.toString(), netChangeCents: (afterSource + afterTarget - beforeSource - beforeTarget).toString() },
  };
  const receipt = { ...body, readBackHash: await hash(body) };
  state.adjustments = {
    ...state.adjustments,
    [sourceKey]: (afterSource - BigInt(proposal.sourceBaseCents)).toString(),
    [targetKey]: (afterTarget - BigInt(proposal.targetBaseCents)).toString(),
  };
  state.commits[commitKey(input.idempotencyKey)] = receipt;
  proposal.approvals = approvals;
  proposal.commitId = commitId;
  return { status: "COMMITTED" as const, receipt: await verifyReadBack(receipt, state) };
}
