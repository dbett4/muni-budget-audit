export const cities = {
  chicago: { name: "Chicago", host: "data.cityofchicago.org", ids: { 2026: "6694-f78c", 2025: "t59y-fr3k", 2024: "x394-e874" }, amount: "_ordinance_amount_", fund: ["fund_type", "fund_code", "fund_description"], row: ["department_number", "department_description"] },
  "san-francisco": { name: "San Francisco", host: "data.sfgov.org", ids: { 2026: "xdgd-c79v", 2025: "xdgd-c79v", 2024: "xdgd-c79v" }, amount: "budget", fund: ["fund_type", "fund_code", "fund"], row: ["organization_group", "department_code", "department"], filter: " AND revenue_or_spending='Spending'" },
  "los-angeles": { name: "Los Angeles", host: "data.lacity.org", ids: { 2025: "5242-pnmt", 2024: "5242-pnmt", 2023: "5242-pnmt" }, amount: "appropriation", fund: ["dept_code", "department_name"], row: ["subdept_code", "subdepartment_name"], filter: "" },
};

export function parseCents(value) {
  const parsed = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(String(value));
  if (!parsed || /[1-9]/.test(parsed[3]?.slice(2) ?? "")) throw new Error(`Invalid exact-cent amount: ${value}`);
  const [, sign, dollars, fraction = ""] = parsed;
  return (BigInt(dollars) * 100n + BigInt(fraction.slice(0, 2).padEnd(2, "0"))) * (sign === "-" ? -1n : 1n);
}

export function sourceFor(city, fy) {
  const config = cities[city];
  const datasetId = config?.ids[fy];
  if (!datasetId) throw new Error("Unsupported city or fiscal year");
  const endpoint = `https://${config.host}/resource/${datasetId}.json`;
  const datasetUrl = `https://${config.host}/d/${datasetId}`;
  const where = "filter" in config ? `fiscal_year='${fy}'${config.filter}` : undefined;
  const query = (fields) => {
    const select = [...fields, `sum(${config.amount}) as total`, "count(*) as lines"].join(",");
    const params = new URLSearchParams({ $select: select, $limit: "5000" });
    if (where) params.set("$where", where);
    if (fields.length) {
      params.set("$group", fields.join(","));
      params.set("$order", fields.join(","));
    }
    return `${endpoint}?${params}`;
  };
  return { datasetId, datasetUrl, endpoint, scope: city === "los-angeles" ? "department" : "fund", queries: {
    detail: query([...config.fund, ...config.row]), control: query(config.fund), citywide: query([]),
  } };
}

function groupFields(city, row) {
  if (city === "los-angeles") {
    return ["", row.dept_code ?? `name:${row.department_name}`, row.department_name ?? "Unspecified department"];
  }
  const [type, code, name] = cities[city].fund.map((key) => row[key]);
  return [type ?? "", code ?? `name:${name}`, name ?? "Unspecified fund"];
}

function departmentFields(city, row) {
  if (city === "los-angeles") {
    return [row.subdept_code ?? `name:${row.subdepartment_name}`, row.subdepartment_name ?? "Unspecified subdepartment", ""];
  }
  if (city === "chicago") {
    return [row.department_number ?? `name:${row.department_description}`, row.department_description ?? "Unspecified department", ""];
  }
  return [row.department_code ?? `name:${row.department}`, row.department ?? "Unspecified department", row.organization_group ?? ""];
}

function measure(row) {
  const lines = Number(row.lines);
  if (!Number.isSafeInteger(lines) || lines <= 0) throw new Error("Invalid source line count");
  return [parseCents(row.total).toString(), lines];
}

export async function fetchSnapshot(city, fy, { fetcher = fetch, timeout = 12000 } = {}) {
  const source = sourceFor(city, fy);
  const get = async (url) => {
    const response = await fetcher(url, {
      headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0 (compatible; MuniBudgetAudit/1.0; +https://davebettner.com)" },
      signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok) throw new Error(`Socrata returned HTTP ${response.status}`);
    const data = await response.json();
    if (!Array.isArray(data) || !data.length || data.length >= 5000) throw new Error("Socrata returned an empty or truncated aggregate");
    return data;
  };
  const [detail, control, citywide] = await Promise.all(Object.values(source.queries).map(get));
  if (citywide.length !== 1) throw new Error("Expected one citywide control row");
  return {
    ...source,
    fetchedAt: new Date().toISOString(),
    citywide: measure(citywide[0]),
    control: control.map((row) => [...groupFields(city, row), ...measure(row)]),
    detail: detail.map((row) => [...groupFields(city, row), ...departmentFields(city, row), ...measure(row)]),
  };
}
