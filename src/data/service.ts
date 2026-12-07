import { anomalies, reconcile } from "../engine/audit.js";
import type { City, Snapshot } from "../engine/domain.js";
import { cities, fetchSnapshot } from "./socrata.mjs";
import { snapshots } from "./snapshots.js";

export const supportedCities = (Object.keys(cities) as City[]).map((id) => ({
  id, name: cities[id].name, fiscalYears: Object.keys(cities[id].ids).map(Number).sort((a, b) => b - a),
}));

export function snapshotFor(city: City, fy: number): Snapshot {
  const snapshot = snapshots[city]?.[fy];
  if (!snapshot) throw new Error("Unsupported fiscal year for the selected city");
  return snapshot;
}

export function priorYear(city: City, fy: number) {
  const years = supportedCities.find((entry) => entry.id === city)!.fiscalYears;
  return years.find((year) => year < fy);
}

export async function audit(city: City, fy: number, priorFy: number | undefined, thresholdBps: bigint, live = false,
  load: typeof fetchSnapshot = fetchSnapshot) {
  if (priorFy !== undefined && priorFy >= fy) throw new Error("The comparison year must precede the selected fiscal year");

  const required = [snapshotFor(city, fy), ...(priorFy === undefined ? [] : [snapshotFor(city, priorFy)])];
  let used = required;
  let mode: "snapshot" | "live" | "snapshot-fallback" = "snapshot";
  let fallbackReason: string | undefined;

  if (live) {
    try {
      const refreshed = await Promise.all([load(city, fy), ...(priorFy === undefined ? [] : [load(city, priorFy)])]);
      used = refreshed as unknown as Snapshot[];
      mode = "live";
    } catch (error) {
      mode = "snapshot-fallback";
      fallbackReason = "The Socrata refresh could not complete. The verified bundled snapshots are shown.";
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
