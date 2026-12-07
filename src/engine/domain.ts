export const fundClasses = [
  "General Fund", "Enterprise / Utility", "Grants", "Debt Service", "Pension / Trust",
  "Capital / Special Revenue", "Fund classification unavailable",
] as const;

export type FundClass = typeof fundClasses[number];
export type City = "chicago" | "san-francisco" | "los-angeles";
export type Scope = "fund" | "department";
export type Cents = string;
export type Restriction = "UNRESTRICTED" | "LEGALLY_RESTRICTED" | "UNVERIFIED";

export interface Snapshot {
  datasetId: string;
  datasetUrl: string;
  endpoint: string;
  fetchedAt: string;
  scope: Scope;
  queries: { detail: string; control: string; citywide: string };
  citywide: [Cents, number];
  control: [string, string, string, Cents, number][];
  detail: [string, string, string, string, string, string, Cents, number][];
}

export interface Department {
  code: string;
  name: string;
  totalCents: Cents;
  lines: number;
  groups: string[];
}

export interface Fund {
  code: string;
  name: string;
  sourceTypes: string[];
  fundClass: FundClass;
  restriction: Restriction;
  controlCents: Cents;
  rolledUpCents: Cents;
  varianceCents: Cents;
  controlLines: number;
  rolledUpLines: number;
  status: "RECONCILED" | "VARIANCE";
  departments: Department[];
}

export function formatMoney(cents: Cents | bigint): string {
  const amount = BigInt(cents);
  const abs = amount < 0n ? -amount : amount;
  return `${amount < 0n ? "-" : ""}$${(abs / 100n).toLocaleString("en-US")}.${String(abs % 100n).padStart(2, "0")}`;
}
