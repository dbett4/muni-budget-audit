import assert from "node:assert/strict";
import { test } from "node:test";
import { audit, snapshotFor, supportedCities } from "../src/data/service.js";
import { anomalies, reconcile } from "../src/engine/audit.js";
import { formatMoney, formatPercent, parseCents } from "../src/engine/domain.js";
import type { City } from "../src/engine/domain.js";
import { thresholdBasisPoints } from "../src/engine/schemas.js";

const expected: Record<string, [string, number]> = {
  "chicago/2026": ["1866856846000", 45], "chicago/2025": ["1884206198000", 42], "chicago/2024": ["1834110500000", 463],
  "san-francisco/2026": ["1599086052300", 296], "san-francisco/2025": ["1591787015200", 292], "san-francisco/2024": ["1463171554800", 287],
  "los-angeles/2025": ["1289740832900", 57], "los-angeles/2024": ["1314546283300", 57], "los-angeles/2023": ["1175504841500", 57],
};

test("Socrata numbers parse exactly and excess fractional precision is rejected", () => {
  assert.equal(parseCents("90071992547409930.01") + parseCents("0.00"), 9007199254740993001n);
  assert.equal(parseCents("-0.1000"), -10n);
  assert.equal(parseCents("+021.2"), 2120n);
  assert.throws(() => parseCents("1.001"));
  assert.throws(() => parseCents("1e3"));
  assert.equal(formatMoney("-100000000001"), "-$1,000,000,000.01");
  assert.equal(formatPercent("-1501"), "-15.01%");
  assert.equal(formatPercent(123456n), "1,234.56%");
});

test("materiality thresholds parse into exact basis points", () => {
  assert.equal(thresholdBasisPoints("15"), 1500n);
  assert.equal(thresholdBasisPoints("15.01"), 1501n);
  assert.equal(thresholdBasisPoints("0.29"), 29n);
  assert.equal(thresholdBasisPoints("10000"), 1000000n);
  for (const invalid of ["10000.01", "1e2", "-1", "", "15.001", "NaN"]) {
    assert.throws(() => thresholdBasisPoints(invalid), { code: "INVALID_THRESHOLD" });
  }
});

for (const { id, fiscalYears } of supportedCities) {
  for (const fy of fiscalYears) {
    test(`${id} FY${fy} reconciles every independent control and citywide total`, async () => {
      const report = await audit(id, fy, undefined, 1500n);
      const [total, controls] = expected[`${id}/${fy}`];
      assert.equal(report.citywide.controlCents, total);
      assert.equal(report.citywide.rolledUpCents, total);
      assert.equal(report.citywide.fundControlCents, total);
      assert.equal(report.citywide.varianceCents, "0");
      assert.equal(report.citywide.status, "RECONCILED");
      assert.equal(report.reconciled, controls);
      assert.equal(report.funds.length, controls);
      assert.ok(report.funds.every((fund) => fund.varianceCents === "0" && fund.controlLines === fund.rolledUpLines));
      assert.ok(report.provenance.queries.citywide && report.provenance.fetchedAt);
    });
  }
}

test("unsupported years and inverted comparisons raise typed ledger errors", async () => {
  assert.throws(() => snapshotFor("chicago", 2023), { code: "INVALID_FISCAL_YEAR", httpStatus: 400 });
  await assert.rejects(audit("chicago", 2025, 2026, 1500n), { code: "INVALID_COMPARISON", httpStatus: 400 });
});

test("controls flag missing source rows even at zero variance", () => {
  const snapshot = structuredClone(snapshotFor("chicago", 2026));
  snapshot.detail[0][7] -= 1;
  const result = reconcile("chicago", snapshot);
  assert.equal(result.citywide.varianceCents, "0");
  assert.equal(result.citywide.status, "VARIANCE");
  assert.equal(result.funds.find((fund) => fund.code === snapshot.detail[0][1])?.status, "VARIANCE");
});

test("live refresh uses queried aggregates and falls back with the exact failure", async () => {
  const load = async (_city: City, fy: number) => {
    const snapshot = structuredClone(snapshotFor("chicago", fy));
    snapshot.fetchedAt = "2026-12-07T23:05:00.000Z";
    return snapshot;
  };
  const live = await audit("chicago", 2026, 2025, 1500n, true, load);
  assert.equal(live.mode, "live");
  assert.equal(live.provenance.fetchedAt, "2026-12-07T23:05:00.000Z");
  let currentAborted = false;
  const failed = await audit("chicago", 2026, 2025, 1500n, true, async (city, fy, { signal }) => {
    if (fy === 2025) throw new Error("Chicago FY2025 detail query returned HTTP 429");
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    currentAborted = signal.aborted;
    return load(city, fy);
  });
  assert.equal(currentAborted, true);
  assert.equal(failed.mode, "snapshot-fallback");
  assert.equal(failed.fallbackReason, "Chicago FY2025 detail query returned HTTP 429; showing bundled verified snapshots");
  assert.equal(failed.provenance.fetchedAt, snapshotFor("chicago", 2026).fetchedAt);
  assert.equal(failed.priorProvenance?.fetchedAt, snapshotFor("chicago", 2025).fetchedAt);
});

test("YoY identifies every anomaly category and uses a strict materiality boundary", async () => {
  const report = await audit("chicago", 2026, 2025, 1500n);
  assert.deepEqual([...new Set(report.anomalies.map((row) => row.type))].sort(), [
    "DROPPED_DEPARTMENT_OR_FUND", "MATERIAL_CUT", "MATERIAL_SURGE", "NEW_DEPARTMENT_OR_FUND",
  ]);
  const sfReport = await audit("san-francisco", 2026, 2025, 1500n);
  assert.deepEqual([...new Set(sfReport.anomalies.map((row) => row.type))].sort(), [
    "DROPPED_DEPARTMENT_OR_FUND", "MATERIAL_CUT", "MATERIAL_SURGE", "NEW_DEPARTMENT_OR_FUND", "ZERO_OR_NEGATIVE_APPROPRIATION",
  ]);
  const fund = report.funds[0];
  const at = (cents: string) => [{ ...fund, rolledUpCents: cents, departments: [] }];
  assert.equal(anomalies(at("115"), at("100"), 1500n).length, 0);
  assert.equal(anomalies(at("85"), at("100"), 1500n).length, 0);
  assert.equal(anomalies(at("116"), at("100"), 1500n)[0].type, "MATERIAL_SURGE");
  assert.equal(anomalies(at("84"), at("100"), 1500n)[0].type, "MATERIAL_CUT");
  assert.equal(anomalies(at("-84"), at("-100"), 1500n)[0].type, "MATERIAL_SURGE");
  assert.ok(anomalies(at("0"), at("100"), 1500n).some((row) => row.type === "ZERO_OR_NEGATIVE_APPROPRIATION"));
  assert.ok(anomalies(at("-50"), at("100"), 1500n).some((row) => row.type === "ZERO_OR_NEGATIVE_APPROPRIATION"));
});
