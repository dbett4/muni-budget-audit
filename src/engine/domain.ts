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

export function parseCents(value: string): bigint {
  const parsed = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(value);
  if (!parsed || /[1-9]/.test(parsed[3]?.slice(2) ?? "")) throw new Error(`Invalid exact-cent amount: ${value}`);
  const [, sign, dollars, fraction = ""] = parsed;
  return (BigInt(dollars) * 100n + BigInt(fraction.slice(0, 2).padEnd(2, "0"))) * (sign === "-" ? -1n : 1n);
}

export function formatFixed2(hundredths: string | bigint, prefix = ""): string {
  const amount = BigInt(hundredths);
  const abs = amount < 0n ? -amount : amount;
  return `${amount < 0n ? "-" : ""}${prefix}${(abs / 100n).toLocaleString("en-US")}.${String(abs % 100n).padStart(2, "0")}`;
}

export function formatMoney(cents: Cents | bigint): string {
  return formatFixed2(cents, "$");
}

export function formatPercent(basisPoints: string | bigint): string {
  return `${formatFixed2(basisPoints)}%`;
}
