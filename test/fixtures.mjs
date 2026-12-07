export const proposalInput = {
  city: "chicago", fy: 2026,
  source: { fundCode: "0100", departmentCode: "27" },
  target: { fundCode: "0100", departmentCode: "41" },
  amount: "250000.03",
  justification: "Reallocate published Corporate Fund appropriations in the simulation.",
  proposerId: "budget-analyst",
  proposerRole: "Budget Analyst",
};

export function approvalInput(proposal, changes = {}) {
  return {
    proposalId: proposal.proposalId, approvalToken: proposal.approvalToken,
    approverId: "finance-officer", approverRole: "FINANCE_OFFICER", idempotencyKey: "timeout-retry",
    simulatePostCommitTimeout: true, ...changes,
  };
}
