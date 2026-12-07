import { anomalies, reconcile } from "../engine/audit.js";
import type { City, Snapshot } from "../engine/domain.js";
import { LedgerError } from "../engine/ledger.js";
import { cities, fiscalYears } from "./cities.js";
import { allOrAbort, fetchSnapshot } from "./socrata.js";
import { snapshots } from "./snapshots.js";

type Loader = (city: City, fy: number, options: { signal: AbortSignal }) => Promise<Snapshot>;

export const supportedCities = (Object.keys(cities) as City[]).map((id) => ({ id, name: cities[id].name, fiscalYears: fiscalYears(id) }));

export function snapshotFor(city: City, fy: number): Snapshot {
  const snapshot = snapshots[city]?.[fy];
  if (!snapshot) throw new LedgerError("INVALID_FISCAL_YEAR", "Unsupported fiscal year for the selected city.", 400);
  return snapshot;
}

export function priorYear(city: City, fy: number) {
  return fiscalYears(city).find((year) => year < fy);
}

export async function audit(city: City, fy: number, priorFy: number | undefined, thresholdBps: bigint, live = false,
  load: Loader = fetchSnapshot) {
  if (priorFy !== undefined && priorFy >= fy) {
    throw new LedgerError("INVALID_COMPARISON", "The comparison year must precede the selected fiscal year.", 400);
  }
  const years = priorFy === undefined ? [fy] : [fy, priorFy];
  let used = years.map((year) => snapshotFor(city, year));
  let mode: "snapshot" | "live" | "snapshot-fallback" = "snapshot";
  let fallbackReason: string | undefined;

  if (live) {
    try {
      used = await allOrAbort(years.map((year) => (signal: AbortSignal) => load(city, year, { signal })));
      mode = "live";
    } catch (error) {
      mode = "snapshot-fallback";
      fallbackReason = `${error instanceof Error ? error.message : String(error)}; showing bundled verified snapshots`;
    }
  }

  const current = reconcile(city, used[0]);
  const comparison = used[1] && reconcile(city, used[1]);
  return {
    city, fy, priorFy: priorFy ?? null, thresholdBasisPoints: thresholdBps.toString(), mode, fallbackReason,
    ...current, priorProvenance: comparison?.provenance ?? null,
    anomalies: comparison ? anomalies(current.funds, comparison.funds, thresholdBps) : [],
  };
}
