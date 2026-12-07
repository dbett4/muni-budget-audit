import type { City, Department, Fund, FundClass, Restriction, Snapshot } from "./domain.js";

function classify(city: City, code: string, name: string, sourceTypes: string[]): [FundClass, Restriction] {
  if (city === "los-angeles") return ["Fund classification unavailable", "UNVERIFIED"];
  const restricted = "LEGALLY_RESTRICTED";
  const unrestricted = "UNRESTRICTED";
  const typed = (pattern: RegExp) => sourceTypes.some((type) => pattern.test(type));
  if (city === "san-francisco") {
    if (typed(/enterprise/i)) return ["Enterprise / Utility", restricted];
    if (typed(/debt service/i)) return ["Debt Service", restricted];
    if (typed(/pension|trust/i)) return ["Pension / Trust", restricted];
    if (typed(/grant/i) || /grant/i.test(name)) return ["Grants", restricted];
    if (sourceTypes.length === 1 && /^general fund$/i.test(sourceTypes[0])) return ["General Fund", unrestricted];
    return ["Capital / Special Revenue", unrestricted];
  }
  if (code === "0100") return ["General Fund", unrestricted];
  if (sourceTypes.includes("GRANTS") || /grant/i.test(name)) return ["Grants", restricted];
  if (/annuity|pension|trust/i.test(name)) return ["Pension / Trust", restricted];
  if (/bond redemption|debt/i.test(name)) return ["Debt Service", restricted];
  if (/airport|\bwater\b|sewer/i.test(name)) return ["Enterprise / Utility", restricted];
  return ["Capital / Special Revenue", unrestricted];
}

export function reconcile(city: City, snapshot: Snapshot) {
  interface Group {
    name: string;
    types: Set<string>;
    control: bigint;
    rollup: bigint;
    controlLines: number;
    rollupLines: number;
    departments: Map<string, Department>;
  }

  const groups = new Map<string, Group>();
  function get(code: string, name: string, type: string) {
    let group = groups.get(code);
    if (!group) {
      group = { name, types: new Set(), control: 0n, rollup: 0n, controlLines: 0, rollupLines: 0, departments: new Map() };
      groups.set(code, group);
    }
    group.types.add(type);
    return group;
  }

  for (const [type, code, name, total, lines] of snapshot.control) {
    const group = get(code, name, type);
    group.control += BigInt(total);
    group.controlLines += lines;
  }

  for (const [type, code, name, departmentCode, departmentName, organization, total, lines] of snapshot.detail) {
    const fund = get(code, name, type);
    const department = fund.departments.get(departmentCode) ?? {
      code: departmentCode, name: departmentName, totalCents: "0", lines: 0, groups: [],
    };
    const cents = BigInt(total);
    department.totalCents = (BigInt(department.totalCents) + cents).toString();
    department.lines += lines;
    if (organization && !department.groups.includes(organization)) department.groups.push(organization);
    fund.departments.set(departmentCode, department);
    fund.rollup += cents;
    fund.rollupLines += lines;
  }

  let controlSum = 0n;
  let total = 0n;
  let controlLines = 0;
  let lines = 0;
  const funds: Fund[] = [...groups].map(([code, group]) => {
    const delta = group.rollup - group.control;
    const sourceTypes = [...group.types].filter(Boolean);
    const [fundClass, restriction] = classify(city, code, group.name, sourceTypes);
    controlSum += group.control;
    total += group.rollup;
    controlLines += group.controlLines;
    lines += group.rollupLines;
    return {
      code, name: group.name, sourceTypes, fundClass, restriction,
      controlCents: group.control.toString(), rolledUpCents: group.rollup.toString(), varianceCents: delta.toString(),
      controlLines: group.controlLines, rolledUpLines: group.rollupLines,
      status: delta === 0n && group.rollupLines === group.controlLines && group.controlLines > 0 ? "RECONCILED" : "VARIANCE",
      departments: [...group.departments.values()],
    };
  });

  const citywideControl = BigInt(snapshot.citywide[0]);
  const varianceCents = total - citywideControl;
  const reconciled = funds.filter((fund) => fund.status === "RECONCILED").length;
  const { control, detail, citywide, ...provenance } = snapshot;
  return {
    provenance, funds, reconciled,
    citywide: {
      controlCents: citywideControl.toString(), fundControlCents: controlSum.toString(),
      rolledUpCents: total.toString(), varianceCents: varianceCents.toString(),
      controlLines: citywide[1], fundControlLines: controlLines, rolledUpLines: lines,
      status: varianceCents === 0n && controlSum === citywideControl && lines === citywide[1]
        && controlLines === citywide[1] && reconciled === funds.length ? "RECONCILED" as const : "VARIANCE" as const,
    },
  };
}

const anomalyTypes = [
  "MATERIAL_SURGE", "MATERIAL_CUT", "NEW_DEPARTMENT_OR_FUND", "DROPPED_DEPARTMENT_OR_FUND", "ZERO_OR_NEGATIVE_APPROPRIATION",
] as const;

export interface Anomaly {
  type: typeof anomalyTypes[number];
  fundCode: string;
  fundName: string;
  departmentCode?: string;
  departmentName?: string;
  currentCents: string | null;
  priorCents: string | null;
  deltaCents: string;
  deltaBasisPoints: string | null;
}

export function anomalies(current: Fund[], prior: Fund[], thresholdBps: bigint): Anomaly[] {
  const result: Anomaly[] = [];
  function compare(group: Pick<Anomaly, "fundCode" | "fundName" | "departmentCode" | "departmentName">,
    now: string | null, then: string | null) {
    const delta = BigInt(now ?? "0") - BigInt(then ?? "0");
    const baseline = BigInt(then ?? "0");
    const denominator = baseline < 0n ? -baseline : baseline;
    const numerator = delta * 10000n;
    const percent = now === null || denominator === 0n ? null : (numerator / denominator).toString();
    const record = { ...group, currentCents: now, priorCents: then, deltaCents: delta.toString(), deltaBasisPoints: percent };
    if (then === null) result.push({ ...record, type: "NEW_DEPARTMENT_OR_FUND" });
    else if (now === null) result.push({ ...record, type: "DROPPED_DEPARTMENT_OR_FUND" });
    else if (denominator > 0n && numerator > denominator * thresholdBps) result.push({ ...record, type: "MATERIAL_SURGE" });
    else if (denominator > 0n && numerator < -denominator * thresholdBps) result.push({ ...record, type: "MATERIAL_CUT" });
    if (now !== null && BigInt(now) <= 0n) result.push({ ...record, type: "ZERO_OR_NEGATIVE_APPROPRIATION" });
  }

  const currentFunds = new Map(current.map((fund) => [fund.code, fund]));
  const priorFunds = new Map(prior.map((fund) => [fund.code, fund]));
  for (const code of new Set([...currentFunds.keys(), ...priorFunds.keys()])) {
    const now = currentFunds.get(code);
    const then = priorFunds.get(code);
    const group = { fundCode: code, fundName: (now ?? then)!.name };
    compare(group, now?.rolledUpCents ?? null, then?.rolledUpCents ?? null);

    const currentDepartments = new Map(now?.departments.map((department) => [department.code, department]));
    const priorDepartments = new Map(then?.departments.map((department) => [department.code, department]));
    for (const departmentCode of new Set([...currentDepartments.keys(), ...priorDepartments.keys()])) {
      const a = currentDepartments.get(departmentCode);
      const b = priorDepartments.get(departmentCode);
      compare({ ...group, departmentCode, departmentName: (a ?? b)!.name }, a?.totalCents ?? null, b?.totalCents ?? null);
    }
  }

  function magnitude(value: Anomaly) {
    const delta = BigInt(value.deltaCents);
    return delta < 0n ? -delta : delta;
  }

  return result.sort((a, b) => magnitude(a) > magnitude(b) ? -1 : magnitude(a) < magnitude(b) ? 1 : 0);
}
