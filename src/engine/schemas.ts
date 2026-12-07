import { z } from "zod";
import { LedgerError } from "./ledger.js";
import { approvalRoles } from "./authority.js";
import { parseCents } from "./domain.js";

const code = z.string().trim().min(1).max(180);
const identity = z.string().trim().min(1).max(100);
const thresholdPattern = /^\d+(?:\.\d{1,2})?$/;
export const citySchema = z.enum(["chicago", "san-francisco", "los-angeles"]);
export const yearSchema = z.number().int().min(2023).max(2026);
export const thresholdSchema = z.number().finite().min(0).max(10000)
  .refine((value) => thresholdPattern.test(String(value)), "Use up to two decimal places");

export function thresholdBasisPoints(value: string): bigint {
  const basisPoints = thresholdPattern.test(value) ? parseCents(value) : -1n;
  if (basisPoints < 0n || basisPoints > 1_000_000n) {
    throw new LedgerError("INVALID_THRESHOLD", "Use a materiality percentage from 0 to 10000 with up to two decimal places.", 400);
  }
  return basisPoints;
}

const account = z.strictObject({ fundCode: code, departmentCode: code });
export const proposalSchema = z.strictObject({
  city: citySchema, fy: yearSchema, source: account, target: account,
  amount: z.string().trim().max(24).regex(/^-?\d+(?:\.\d{1,2})?$/, "Use decimal dollars such as 250000.00"),
  justification: z.string().trim().min(1).max(1000), proposerId: identity, proposerRole: identity,
});

const approvalRoleSchema = z.enum(approvalRoles);

export const commitSchema = z.strictObject({
  proposalId: z.string().regex(/^p-[0-9a-f]{64}$/), approvalToken: z.string().regex(/^[0-9a-f]{64}$/),
  approverId: identity, approverRole: approvalRoleSchema,
  idempotencyKey: z.string().trim().min(1).max(100),
  ordinanceReference: z.string().trim().min(1).max(200).optional(),
  simulatePostCommitTimeout: z.boolean().optional(),
});

export type ProposalInput = z.infer<typeof proposalSchema>;
export type CommitInput = z.infer<typeof commitSchema>;
