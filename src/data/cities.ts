import type { City, Snapshot } from "../engine/domain.js";

interface CityConfig {
  name: string;
  host: string;
  ids: Record<number, string>;
  amount: string;
  fund: string[];
  row: string[];
  where?: (fy: number) => string;
}

export const cities: Record<City, CityConfig> = {
  chicago: {
    name: "Chicago", host: "data.cityofchicago.org", ids: { 2026: "6694-f78c", 2025: "t59y-fr3k", 2024: "x394-e874" },
    amount: "_ordinance_amount_", fund: ["fund_type", "fund_code", "fund_description"], row: ["department_number", "department_description"],
  },
  "san-francisco": {
    name: "San Francisco", host: "data.sfgov.org", ids: { 2026: "xdgd-c79v", 2025: "xdgd-c79v", 2024: "xdgd-c79v" },
    amount: "budget", fund: ["fund_type", "fund_code", "fund"], row: ["organization_group", "department_code", "department"],
    where: (fy) => `fiscal_year='${fy}' AND revenue_or_spending='Spending'`,
  },
  "los-angeles": {
    name: "Los Angeles", host: "data.lacity.org", ids: { 2025: "5242-pnmt", 2024: "5242-pnmt", 2023: "5242-pnmt" },
    amount: "appropriation", fund: ["dept_code", "department_name"], row: ["subdept_code", "subdepartment_name"],
    where: (fy) => `fiscal_year='${fy}'`,
  },
};

export function fiscalYears(city: City): number[] {
  return Object.keys(cities[city].ids).map(Number).sort((a, b) => b - a);
}

type Source = Pick<Snapshot, "datasetId" | "datasetUrl" | "endpoint" | "scope" | "queries">;

export function sourceFor(city: City, fy: number): Source | undefined {
  const config = cities[city];
  const datasetId = config.ids[fy];
  if (!datasetId) return undefined;
  const endpoint = `https://${config.host}/resource/${datasetId}.json`;
  const query = (fields: string[]) => {
    const params = new URLSearchParams({ $select: [...fields, `sum(${config.amount}) as total`, "count(*) as lines"].join(","), $limit: "5000" });
    if (config.where) params.set("$where", config.where(fy));
    if (fields.length) {
      params.set("$group", fields.join(","));
      params.set("$order", fields.join(","));
    }
    return `${endpoint}?${params}`;
  };
  return {
    datasetId, datasetUrl: `https://${config.host}/d/${datasetId}`, endpoint, scope: city === "los-angeles" ? "department" : "fund",
    queries: { detail: query([...config.fund, ...config.row]), control: query(config.fund), citywide: query([]) },
  };
}
