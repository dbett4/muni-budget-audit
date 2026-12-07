import { z } from "zod";

const code = z.string().trim().min(1).max(180);
const identity = z.string().trim().min(1).max(100);
export const citySchema = z.enum(["chicago", "san-francisco", "los-angeles"]);
export const yearSchema = z.number().int().min(2023).max(2026);
export const thresholdSchema = z.number().finite().min(0).max(10000)
  .refine((value) => /^\d+(?:\.\d{1,2})?$/.test(String(value)), "Use up to two decimal places");

const account = z.strictObject({ fundCode: code, departmentCode: code });
export const proposalSchema = z.strictObject({
  city: citySchema, fy: yearSchema, source: account, target: account,
  amount: z.string().trim().max(24).regex(/^-?\d+(?:\.\d{1,2})?$/, "Use decimal dollars such as 250000.00"),
  justification: z.string().trim().min(1).max(1000), proposerId: identity, proposerRole: identity,
});

export const approvalRoleSchema = z.enum([
  "DEPARTMENT_BUDGET_DIRECTOR", "FINANCE_OFFICER", "CHIEF_FINANCIAL_OFFICER",
  "BUDGET_DIRECTOR", "CONTROLLER", "CITY_COUNCIL", "BOARD_OF_SUPERVISORS",
]);

export const commitSchema = z.strictObject({
  proposalId: z.string().regex(/^p-[0-9a-f]{64}$/), approvalToken: z.string().regex(/^[0-9a-f]{64}$/),
  approverId: identity, approverRole: approvalRoleSchema,
  idempotencyKey: z.string().trim().min(1).max(100),
  ordinanceReference: z.string().trim().min(1).max(200).optional(),
  simulatePostCommitTimeout: z.boolean().optional(),
});

export type ProposalInput = z.infer<typeof proposalSchema>;
export type CommitInput = z.infer<typeof commitSchema>;
export type ApprovalRole = z.infer<typeof approvalRoleSchema>;
