import type { audit } from "./data/service.js";
import type { Receipt } from "./engine/ledger.js";
import { cities } from "./data/cities.js";
import { formatMoney, formatPercent } from "./engine/domain.js";

export type Audit = Awaited<ReturnType<typeof audit>>;

function csvValue(value: unknown) {
  let text = String(value ?? "");
  if (typeof value === "string" && /^[\s]*[=+@-]/.test(text) && !/^-?\d+(?:\.\d+)?$/.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

function mdValue(value: unknown) {
  return String(value ?? "—").replace(/[&<>]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[char]!))
    .replace(/[\\|`*_\[\]]/g, "\\$&").replace(/[\r\n]+/g, " ");
}

export function exportAudit(report: Audit, receipts: Receipt[], format: "csv" | "json" | "md") {
  const data = { ...report, receipts };
  if (format === "json") return JSON.stringify(data, null, 2);
  const scope = report.provenance.scope;
  const schedule = report.funds.map((fund) => [
    fund.code, fund.name, fund.fundClass, fund.restriction, fund.controlCents, fund.rolledUpCents, fund.varianceCents, fund.status,
  ]);
  const anomalyRows = report.anomalies.map((item) => [
    item.type, item.fundCode, item.departmentCode, item.priorCents, item.currentCents, item.deltaCents, item.deltaBasisPoints,
  ]);
  const receiptRows = receipts.map((receipt) => [
    receipt.commitId, receipt.proposalId, receipt.proposalHash, receipt.idempotencyKey, receipt.committedAt,
    receipt.amountCents, receipt.balances.source.fundCode, receipt.balances.source.departmentCode,
    receipt.balances.source.beforeCents, receipt.balances.source.afterCents, receipt.balances.target.fundCode,
    receipt.balances.target.departmentCode, receipt.balances.target.beforeCents, receipt.balances.target.afterCents,
    receipt.readBack.netChangeCents, receipt.readBackHash, receipt.proposerId, receipt.proposerRole,
    JSON.stringify(receipt.approvals), receipt.justification, receipt.dataset.datasetId, receipt.dataset.endpoint, receipt.dataset.fetchedAt,
  ]);
  const sections = [
    { name: "Provenance", columns: ["Fiscal year", "Dataset", "Endpoint", "Fetched UTC", "Detail query", "Control query", "Citywide query"],
      rows: [[report.fy, report.provenance.datasetId, report.provenance.endpoint, report.provenance.fetchedAt,
        report.provenance.queries.detail, report.provenance.queries.control, report.provenance.queries.citywide],
      ...(report.priorProvenance ? [[report.priorFy, report.priorProvenance.datasetId, report.priorProvenance.endpoint,
        report.priorProvenance.fetchedAt, report.priorProvenance.queries.detail, report.priorProvenance.queries.control,
        report.priorProvenance.queries.citywide]] : [])] },
    { name: "Citywide", columns: ["Control cents", "Rolled up cents", "Variance cents", "Status"],
      rows: [[report.citywide.controlCents, report.citywide.rolledUpCents, report.citywide.varianceCents, report.citywide.status]] },
    { name: "Control schedule", columns: [`${scope} code`, "Name", "Class", "Restriction", "Control cents", "Rolled up cents", "Variance cents", "Status"], rows: schedule },
    { name: "Appropriation detail", columns: ["Control code", "Line code", "Name", "Total cents", "Source records", "Organization groups"],
      rows: report.funds.flatMap((fund) => fund.departments.map((line) => [fund.code, line.code, line.name, line.totalCents, line.lines, line.groups.join(" / ")])) },
    { name: "YoY anomaly register", columns: ["Type", "Control code", "Line code", "Prior cents", "Current cents", "Delta cents", "Basis points"], rows: anomalyRows },
    { name: "Amendment receipts", columns: ["Commit ID", "Proposal ID", "Proposal hash", "Idempotency key", "Committed UTC",
      "Transfer cents", "Source control", "Source line", "Source before cents", "Source after cents",
      "Target control", "Target line", "Target before cents", "Target after cents", "Net change cents", "Read-back SHA-256",
      "Proposer ID", "Proposer role", "Approvals", "Justification", "Dataset", "Endpoint", "Snapshot UTC"], rows: receiptRows },
  ];
  if (format === "csv") {
    const columns = [...new Set(sections.flatMap((section) => section.columns))];
    const encode = (row: unknown[]) => row.map(csvValue).join(",");
    const rows = sections.flatMap(({ name, columns: fields, rows }) => rows.map((row) => {
      const values = new Map(fields.map((field, index) => [field, row[index]]));
      return encode([name, ...columns.map((column) => values.get(column))]);
    }));
    return [encode(["Section", ...columns]), ...rows].join("\r\n") + "\r\n";
  }
  const tableRow = (row: unknown[]) => "| " + row.map(mdValue).join(" | ") + " |";
  return `# ${mdValue(cities[report.city].name)} FY${report.fy} municipal budget audit\n\nCitywide appropriation ${formatMoney(report.citywide.controlCents)}. Scope: ${scope}. YoY materiality: ${formatPercent(report.thresholdBasisPoints)}.\n` +
    sections.map(({ name, columns, rows }) => `\n## ${name}\n\n` +
      [tableRow(columns), tableRow(columns.map(() => "---")), ...rows.map(tableRow)].join("\n") + "\n").join("");
}
