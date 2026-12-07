import { cities } from "../data/socrata.mjs";
import { formatMoney, fundClasses } from "../engine/domain.js";
import type { Anomaly } from "../engine/audit.js";
import type { City, Fund } from "../engine/domain.js";
import type { commit, propose, Receipt } from "../engine/ledger.js";
import type { CommitInput, ProposalInput } from "../engine/schemas.js";
import type { Audit } from "../export.js";
import { escape } from "./markup.js";

const byId = <T = HTMLElement>(id: string) => document.getElementById(id) as unknown as T;
const select = (id: string) => byId<HTMLSelectElement>(id);
const button = (id: string) => byId<HTMLButtonElement>(id);
const set = (id: string, value: string | number) => { byId(id).textContent = String(value); };
const show = (id: string, visible: boolean) => { byId(id).hidden = !visible; };
const named = <T = HTMLInputElement>(form: HTMLFormElement, name: string) => form.elements.namedItem(name) as unknown as T;

const cityInput = select("city");
const yearInput = select("fy");
const priorInput = select("prior");
const thresholdInput = byId<HTMLInputElement>("threshold");
const proposalForm = byId<HTMLFormElement>("proposal-form");
const approvalForm = byId<HTMLFormElement>("approval-form");
const fields = byId<HTMLFieldSetElement>("approval-fields");
const roleInput = named<HTMLSelectElement>(approvalForm, "approverRole");
const keyInput = named(approvalForm, "idempotencyKey");
const originalRoles = [...roleInput.options].map((option) => [option.value, option.text] as const);
const retryStorageKey = "muni-pending-approval";

type Proposed = Awaited<ReturnType<typeof propose>>;
type Approved = Extract<Proposed, { status: "AWAITING_APPROVAL" }>;
type Outcome = Awaited<ReturnType<typeof commit>>;

let report: Audit;
let proposal: Approved | undefined;
let pending: CommitInput | undefined;
let page = 0;
let liveMode = false;
let loadSequence = 0;
let proposing = false;
let committing = false;

const presets = {
  legal: { fund: "0100", department: "27", amount: "250000.00", justification: "Reallocate Corporate Fund appropriations from Finance to Public Health." },
  restricted: { fund: "0740", department: "85", amount: "15000000.00", justification: "Test a proposed O’Hare Airport Fund transfer to the Corporate Fund." },
  ordinance: { fund: "0100", department: "27", amount: "40000000.00", justification: "Test an ordinance-sized Corporate Fund reallocation from Finance to Public Health." },
};

const typeNames: Record<Anomaly["type"], string> = {
  MATERIAL_SURGE: "Material surge", MATERIAL_CUT: "Material cut",
  NEW_DEPARTMENT_OR_FUND: "New", DROPPED_DEPARTMENT_OR_FUND: "Dropped",
  ZERO_OR_NEGATIVE_APPROPRIATION: "Zero / negative",
};

function option(value: string | number, label: string | number = value) {
  return `<option value="${escape(value)}">${escape(label)}</option>`;
}

function years() {
  return Object.keys(cities[cityInput.value as City].ids).map(Number).sort((a, b) => b - a);
}

function configureYears(keep = false) {
  const available = years();
  const previous = Number(yearInput.value);
  yearInput.innerHTML = available.map((year) => option(year, `FY ${year}`)).join("");
  if (keep && available.includes(previous)) yearInput.value = String(previous);
  configurePrior();
}

function configurePrior() {
  const earlier = years().filter((year) => year < Number(yearInput.value));
  priorInput.innerHTML = earlier.length ? earlier.map((year) => option(year, `FY ${year}`)).join("") : option("", "No earlier snapshot");
  priorInput.disabled = !earlier.length;
}

function amountCell(value: string | null, label: string) {
  return `<td class="num" data-label="${label}">${value === null ? "—" : formatMoney(value)}</td>`;
}

function percentage(value: string | null) {
  return value === null ? "—" : formatMoney(value).replace("$", "").concat("%");
}

function totalSort(a: Fund, b: Fund) {
  return BigInt(a.controlCents) > BigInt(b.controlCents) ? -1 : BigInt(a.controlCents) < BigInt(b.controlCents) ? 1 : 0;
}

function schedule(data: Audit) {
  const departmentScope = data.provenance.scope === "department";
  const classGroups = fundClasses.map((type) => ({
    type, funds: data.funds.filter((fund) => fund.fundClass === type).sort(totalSort),
  })).filter(({ funds }) => funds.length > 0);
  return classGroups.map(({ type, funds }, index) => {
    const total = funds.reduce((sum, fund) => sum + BigInt(fund.controlCents), 0n);
    const rows = funds.map((fund) => `
      <details class="fund-detail">
        <summary><span class="code">${escape(fund.code)}</span><span class="summary-name">${escape(fund.name)}</span>
          <span class="fund-status ${fund.status === "RECONCILED" ? "pass" : "fail"}">${fund.status}</span>
          <span class="group-total num">${formatMoney(fund.controlCents)}</span></summary>
        <div class="fund-meta">
          <span class="restriction">${fund.restriction.replaceAll("_", " ")}</span>
          <span>Control ${formatMoney(fund.controlCents)}</span><span>Rollup ${formatMoney(fund.rolledUpCents)}</span>
          <span>Variance ${formatMoney(fund.varianceCents)}</span><span>${fund.rolledUpLines.toLocaleString()} source records</span>
        </div>
        <table class="table">
          <thead><tr><th>${departmentScope ? "Subdepartment" : "Department"}</th><th>Code</th><th class="num">Appropriation</th><th class="num">Records</th></tr></thead>
          <tbody>${fund.departments.map((line) => `<tr>
            <td data-label="${departmentScope ? "Subdepartment" : "Department"}"><span class="line-name">${escape(line.name)}</span>
              ${line.groups.length ? `<small class="line-group">${escape(line.groups.join(" / "))}</small>` : ""}</td>
            <td data-label="Code" class="code">${escape(line.code)}</td>${amountCell(line.totalCents, "Appropriation")}
            <td class="num" data-label="Records">${line.lines.toLocaleString()}</td>
          </tr>`).join("")}</tbody>
        </table>
      </details>`).join("");
    const label = departmentScope ? "Department controls" : type;
    return `<details class="fund-class"${index === 0 ? " open" : ""}>
      <summary><span class="summary-name">${label}</span><span class="group-count">${funds.length} ${departmentScope ? "departments" : "funds"}</span>
        <span class="group-total num">${formatMoney(total)}</span></summary>${rows}
    </details>`;
  }).join("");
}

function renderAnomalies() {
  if (!report) return;
  const filter = select("anomaly-type").value;
  const filtered = report.anomalies.filter((record) => !filter || record.type === filter);
  const pageSize = 12;
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  page = Math.min(page, pages - 1);
  set("variance-count", `${filtered.length.toLocaleString()} results`);
  show("pagination", pages > 1);
  button("previous").disabled = page === 0;
  button("next").disabled = page >= pages - 1;
  set("page-count", `${page + 1} / ${pages}`);
  if (!filtered.length) {
    byId("anomaly-list").innerHTML = `<p class="section-note">${report.priorFy ? "No results for the selected filter." : "This fiscal year has no earlier bundled comparison."}</p>`;
    return;
  }
  const rows = filtered.slice(page * pageSize, (page + 1) * pageSize).map((item) => {
    const name = item.departmentName ?? item.fundName;
    const code = item.departmentCode ? `${item.fundCode} / ${item.departmentCode}` : item.fundCode;
    const context = item.departmentName ? `${item.fundName} · ${code}` : code;
    return `<tr><td data-label="Appropriation"><span class="line-name">${escape(name)}</span><span class="code">${escape(context)}</span></td>
      <td data-label="Anomaly">${typeNames[item.type]}</td>
      ${amountCell(item.priorCents, "Prior FY")}${amountCell(item.currentCents, "Current FY")}${amountCell(item.deltaCents, "Δ USD")}
      <td class="num" data-label="Δ %">${percentage(item.deltaBasisPoints)}</td></tr>`;
  });
  byId("anomaly-list").innerHTML = `<table class="table"><thead><tr>
    <th>Appropriation</th><th>Anomaly</th><th class="num">FY ${report.priorFy}</th><th class="num">FY ${report.fy}</th>
    <th class="num">Δ USD</th><th class="num">Δ %</th></tr></thead><tbody>${rows.join("")}</tbody></table>`;
}

function populateDepartments(side: "source" | "target") {
  const fund = report.funds.find((record) => record.code === select(`${side}-fund`).value);
  select(`${side}-dept`).innerHTML = (fund?.departments ?? []).map((line) =>
    option(line.code, `${line.code} · ${line.name} · ${formatMoney(line.totalCents)}`)).join("");
}

function configureAccounts() {
  const departmentScope = report.provenance.scope === "department";
  for (const side of ["source", "target"] as const) {
    const fundInput = select(`${side}-fund`);
    const selected = fundInput.value;
    byId(`${side}-group-label`).querySelector("span")!.textContent =
      `${side} ${departmentScope ? "department" : "fund"}`;
    byId(`${side}-line-label`).querySelector("span")!.textContent =
      `${side} ${departmentScope ? "subdepartment" : "department"}`;
    fundInput.innerHTML = [...report.funds].sort(totalSort).map((fund) => option(fund.code, `${fund.code} · ${fund.name}`)).join("");
    if (report.funds.some((fund) => fund.code === selected)) fundInput.value = selected;
    populateDepartments(side);
  }
}

function render(data: Audit, params: URLSearchParams) {
  const changedBudget = !report || data.city !== report.city || data.fy !== report.fy;
  report = data;
  const cityName = cities[data.city].name;
  const departmentScope = data.provenance.scope === "department";
  const group = departmentScope ? "Department" : "Fund";
  set("city-title", cityName);
  set("fiscal-label", `FY ${data.fy} ${departmentScope ? "appropriations" : "operating appropriations"}`);
  set("total", formatMoney(data.citywide.controlCents));
  set("rollup-kpi-label", group + " rollup");
  set("reconciliation", `${data.reconciled}/${data.funds.length} RECONCILED`);
  const clean = data.citywide.status === "RECONCILED";
  byId("reconciliation").className = clean ? "pass" : "fail";
  set("drift", `${formatMoney(data.citywide.varianceCents)} drift${clean ? "" : " · control variance"}`);
  set("material", data.anomalies.filter((item) => item.type === "MATERIAL_SURGE" || item.type === "MATERIAL_CUT").length.toLocaleString());
  set("material-period", data.priorFy ? `FY ${data.fy} vs FY ${data.priorFy}` : "No earlier snapshot");
  set("ledger-title", group + " rollup ledger");
  set("ledger-count", `${data.funds.length} control totals`);
  set("source", data.provenance.datasetId);
  byId<HTMLAnchorElement>("source").href = data.provenance.datasetUrl;
  byId<HTMLAnchorElement>("endpoint").href = data.provenance.endpoint;
  set("source-mode", data.mode === "live" ? "Live Socrata" : data.mode === "snapshot-fallback" ? "Snapshot fallback" : "Verified snapshot");
  set("fetched", data.provenance.fetchedAt);
  byId<HTMLTimeElement>("fetched").dateTime = data.provenance.fetchedAt;
  show("prior-source", !!data.priorProvenance);
  show("prior-fetched", !!data.priorProvenance);
  if (data.priorProvenance) {
    set("prior-source", `Prior source · ${data.priorProvenance.datasetId}`);
    byId<HTMLAnchorElement>("prior-source").href = data.priorProvenance.endpoint;
    set("prior-fetched", data.priorProvenance.fetchedAt);
    byId<HTMLTimeElement>("prior-fetched").dateTime = data.priorProvenance.fetchedAt;
  }
  set("refresh-status", data.fallbackReason ?? "");
  show("scope-note", departmentScope);
  set("scope-note", departmentScope ? "Los Angeles publishes department and subdepartment codes in this dataset. Fund classification and restrictions are unverified." : "");
  if (changedBudget || byId("schedule").dataset.mode !== data.mode) {
    byId("schedule").innerHTML = schedule(data);
    byId("schedule").dataset.mode = data.mode;
  }
  if (changedBudget) {
    configureAccounts();
    if (!pending) resetProposal();
  }
  for (const link of document.querySelectorAll<HTMLAnchorElement>("[data-export]")) {
    link.href = `/api/export?${params}&format=${link.dataset.export}`;
  }
  page = 0;
  renderAnomalies();
}

async function loadAudit(live: boolean) {
  const sequence = ++loadSequence;
  const city = cityInput.value;
  const fy = yearInput.value;
  const priorFy = priorInput.value;
  const params = new URLSearchParams({ city, fy, threshold: thresholdInput.value, live: live ? "1" : "0" });
  if (priorFy) params.set("priorFy", priorFy);
  button("live").disabled = true;
  button("propose").disabled = true;
  set("refresh-status", live ? "Querying Socrata…" : "Reading bundled snapshot…");
  try {
    const response = await fetch(`/api/audit?${params}`);
    if (!response.ok) {
      const error = await response.json() as { message?: string };
      throw new Error(error.message ?? "Could not load audit.");
    }
    const data = await response.json() as Audit;
    if (sequence === loadSequence) render(data, params);
    return data;
  } catch (error) {
    if (sequence === loadSequence) set("refresh-status", error instanceof Error ? error.message : "Could not load audit.");
    return undefined;
  } finally {
    if (sequence === loadSequence) {
      button("live").disabled = false;
      button("propose").disabled = proposing || !report || report.city !== city || String(report.fy) !== fy || !!pending;
    }
  }
}

function resetProposal() {
  proposal = undefined;
  fields.disabled = true;
  set("gate", "DRAFT");
  byId("gate").className = "";
  set("policies", "");
  set("approval-status", "");
  set("approval-instructions", "An eligible proposal opens this gate.");
  show("receipt-panel", false);
}

function configureRoles(roles: string[][]) {
  const allowed = roles.flat();
  roleInput.innerHTML = originalRoles.filter(([role]) => allowed.includes(role)).map(([value, name]) => option(value, name)).join("");
}

async function post<Result>(path: string, payload: object) {
  const response = await fetch(`/api/amendments/${path}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
  });
  const data = await response.json() as Result & { message?: string };
  return { response, data };
}

async function submitProposal() {
  if (proposing || pending || !report || !proposalForm.reportValidity()) return;
  proposing = true;
  button("propose").disabled = true;
  resetProposal();
  const input: ProposalInput = {
    city: report.city, fy: report.fy,
    source: { fundCode: select("source-fund").value, departmentCode: select("source-dept").value },
    target: { fundCode: select("target-fund").value, departmentCode: select("target-dept").value },
    amount: named(proposalForm, "amount").value, proposerId: named(proposalForm, "proposerId").value,
    proposerRole: named(proposalForm, "proposerRole").value, justification: named<HTMLTextAreaElement>(proposalForm, "justification").value,
  };
  try {
    const { response, data } = await post<Proposed>("propose", input);
    if (!response.ok) throw new Error(data.message);
    if (report.city !== input.city || report.fy !== input.fy) return;
    const outcome = data;
    set("gate", outcome.status.replaceAll("_", " "));
    byId("gate").className = outcome.status === "POLICY_FAILED" ? "fail" : "";
    byId("policies").innerHTML = `<ul class="policies">${outcome.checks.map((check) =>
      `<li><div><strong>${escape(check.name)}</strong><span class="${check.status === "BLOCKED" ? "fail" : check.status === "PASS" ? "pass" : ""}">${check.status}</span></div>
      <p>${check.code ? `<span class="code">${escape(check.code)}</span> · ` : ""}${escape(check.detail)}</p></li>`).join("")}</ul>`;
    if (outcome.status === "AWAITING_APPROVAL") {
      proposal = outcome;
      fields.disabled = false;
      approvalForm.reset();
      keyInput.value = crypto.randomUUID();
      keyInput.readOnly = false;
      configureRoles(outcome.authority.roles);
      const council = outcome.authority.code === "COUNCIL_ORDINANCE_REQUIRED";
      show("ordinance", council);
      named(approvalForm, "ordinanceReference").disabled = !council;
      named(approvalForm, "ordinanceReference").required = council;
      set("approval-instructions", outcome.authority.label + ".");
    }
  } catch (error) {
    set("policies", error instanceof Error ? error.message : "Could not validate the proposal.");
  } finally {
    proposing = false;
    button("propose").disabled = !!pending;
  }
}

function remember(input?: CommitInput) {
  pending = input;
  try {
    if (input) sessionStorage.setItem(retryStorageKey, JSON.stringify(input));
    else sessionStorage.removeItem(retryStorageKey);
  } catch {
    // The current tab can still retry when storage is unavailable.
  }
  button("propose").disabled = !!pending;
}

function showRetry(message: string) {
  fields.disabled = true;
  set("gate", "RETRY REQUIRED");
  set("approval-status", message);
  show("receipt-panel", true);
  show("retry", true);
  set("receipt", "The response was lost. Retry the original approval to verify the ledger.");
}

function renderReceipt(receipt: Receipt, status: string) {
  show("receipt-panel", true);
  show("retry", false);
  const { source, target } = receipt.balances;
  const balance = (item: typeof source) => `${escape(item.fundCode)} / ${escape(item.departmentCode)} · ${formatMoney(item.beforeCents)} to ${formatMoney(item.afterCents)}`;
  byId("receipt").innerHTML = `<p class="pass code">${escape(status)}</p><dl>
    <dt>Commit</dt><dd>${escape(receipt.commitId)}</dd>
    <dt>Source</dt><dd>${balance(source)}</dd>
    <dt>Target</dt><dd>${balance(target)}</dd>
    <dt>Net change</dt><dd>${formatMoney(receipt.readBack.netChangeCents)}</dd>
    <dt>Read-back SHA-256</dt><dd>${escape(receipt.readBackHash)}</dd>
  </dl>`;
}

async function submitApproval(input: CommitInput) {
  if (committing) return;
  committing = true;
  remember(input);
  button("commit").disabled = true;
  button("retry").disabled = true;
  try {
    const { response, data } = await post<Outcome>("commit", input);
    if (response.status === 504 || response.status >= 500) {
      showRetry(data.message ?? "The ledger response did not complete.");
      return;
    }
    remember();
    if (!response.ok) {
      set("approval-status", data.message ?? "Approval failed.");
      fields.disabled = !proposal;
      show("retry", false);
      if (!proposal) set("receipt", data.message ?? "Approval failed.");
      return;
    }
    const outcome = data;
    if (outcome.status === "AWAITING_APPROVAL") {
      set("gate", "AWAITING APPROVAL");
      set("approval-status", "First approval recorded. A second approver must continue with this key.");
      configureRoles(outcome.remaining);
      named(approvalForm, "approverId").value = "";
      keyInput.readOnly = true;
      fields.disabled = false;
      return;
    }
    fields.disabled = true;
    set("gate", outcome.status);
    byId("gate").className = "pass";
    set("approval-status", "Ledger read-back verified.");
    renderReceipt(outcome.receipt, outcome.status);
  } catch {
    showRetry("The connection closed before the approval response was received.");
  } finally {
    committing = false;
    button("commit").disabled = false;
    button("retry").disabled = false;
  }
}

cityInput.addEventListener("change", () => { configureYears(); liveMode = false; void loadAudit(false); });
yearInput.addEventListener("change", () => { configurePrior(); liveMode = false; void loadAudit(false); });
priorInput.addEventListener("change", () => void loadAudit(liveMode));
thresholdInput.addEventListener("change", () => { if (thresholdInput.reportValidity()) void loadAudit(liveMode); });
button("live").addEventListener("click", () => { liveMode = true; void loadAudit(true); });
select("anomaly-type").addEventListener("change", () => { page = 0; renderAnomalies(); });
button("previous").addEventListener("click", () => { page--; renderAnomalies(); });
button("next").addEventListener("click", () => { page++; renderAnomalies(); });
for (const side of ["source", "target"] as const) select(`${side}-fund`).addEventListener("change", () => populateDepartments(side));

for (const control of document.querySelectorAll<HTMLButtonElement>("[data-preset]")) {
  control.addEventListener("click", async () => {
    if (pending || proposing) return;
    cityInput.value = "chicago";
    configureYears(true);
    if (!report || report.city !== "chicago" || report.fy !== Number(yearInput.value)) {
      liveMode = false;
      if (!await loadAudit(false)) return;
    }
    const preset = presets[control.dataset.preset as keyof typeof presets];
    select("source-fund").value = preset.fund;
    populateDepartments("source");
    select("source-dept").value = preset.department;
    select("target-fund").value = "0100";
    populateDepartments("target");
    select("target-dept").value = "41";
    named(proposalForm, "amount").value = preset.amount;
    named(proposalForm, "proposerId").value ||= "budget-analyst";
    named(proposalForm, "proposerRole").value ||= "Budget Analyst";
    named<HTMLTextAreaElement>(proposalForm, "justification").value = preset.justification;
    await submitProposal();
  });
}

proposalForm.addEventListener("submit", (event) => { event.preventDefault(); void submitProposal(); });
approvalForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (!proposal || pending) return;
  const ordinance = named(approvalForm, "ordinanceReference");
  void submitApproval({
    proposalId: proposal.proposalId, approvalToken: proposal.approvalToken,
    approverId: named(approvalForm, "approverId").value, approverRole: roleInput.value as CommitInput["approverRole"],
    idempotencyKey: keyInput.value, simulatePostCommitTimeout: named(approvalForm, "simulatePostCommitTimeout").checked,
    ...(ordinance.disabled ? {} : { ordinanceReference: ordinance.value }),
  });
});
button("retry").addEventListener("click", () => { if (pending) void submitApproval(pending); });
configureYears();
try {
  const saved = sessionStorage.getItem(retryStorageKey);
  if (saved) {
    pending = JSON.parse(saved);
    showRetry("An approval in this tab still needs a ledger read-back.");
  }
} catch {
  // The current tab remains usable when storage is unavailable.
}
void loadAudit(false);
