import type { City } from "./domain.js";

export const approvalRoles = [
  "DEPARTMENT_BUDGET_DIRECTOR", "FINANCE_OFFICER", "CHIEF_FINANCIAL_OFFICER",
  "BUDGET_DIRECTOR", "CONTROLLER", "CITY_COUNCIL", "BOARD_OF_SUPERVISORS",
] as const;
export type ApprovalRole = typeof approvalRoles[number];

const genericLabels = {
  DEPARTMENT_BUDGET_DIRECTOR: "Department Budget Director", FINANCE_OFFICER: "Finance Officer",
  CHIEF_FINANCIAL_OFFICER: "Chief Financial Officer", BUDGET_DIRECTOR: "Budget Director",
  CITY_COUNCIL: "City Clerk, attesting an enacted City Council ordinance",
  BOARD_OF_SUPERVISORS: "Clerk of the Board, attesting an enacted Board of Supervisors ordinance",
};

export function roleLabel(role: ApprovalRole, city: City): string {
  if (role === "CONTROLLER") return city === "chicago" ? "Comptroller" : "Controller";
  return genericLabels[role];
}

const singleApprovalLimitCents = 500_000_000n;
const dualApprovalLimitCents = 2_500_000_000n;

export function authority(amount: bigint, city: City) {
  const describe = (roles: ApprovalRole[][]) => roles.map((group) => group.map((role) => roleLabel(role, city)).join(" or ")).join(", plus ");
  if (amount > dualApprovalLimitCents) {
    const roles: ApprovalRole[][] = [[city === "san-francisco" ? "BOARD_OF_SUPERVISORS" : "CITY_COUNCIL"]];
    return { code: "COUNCIL_ORDINANCE_REQUIRED" as const, roles, label: `${describe(roles)}, with the ordinance number` };
  }
  if (amount >= singleApprovalLimitCents) {
    const roles: ApprovalRole[][] = [["CHIEF_FINANCIAL_OFFICER", "BUDGET_DIRECTOR"], ["CONTROLLER"]];
    return { code: "DUAL_APPROVAL_REQUIRED" as const, roles, label: describe(roles) };
  }
  const roles: ApprovalRole[][] = [["DEPARTMENT_BUDGET_DIRECTOR", "FINANCE_OFFICER"]];
  return { code: "DIRECTOR_APPROVAL_REQUIRED" as const, roles, label: describe(roles) };
}

export type Authority = ReturnType<typeof authority>;

export const ordinancePattern = String.raw`(?=.*\d)[A-Za-z0-9][A-Za-z0-9.\-\/# ]{3,40}`;
const ordinance = new RegExp(`^(?:${ordinancePattern})$`);

export function isOrdinanceReference(value: string) {
  return ordinance.test(value);
}
