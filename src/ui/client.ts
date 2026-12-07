import { cities, fiscalYears } from "../data/cities.js";
import { approvalRoles, roleLabel } from "../engine/authority.js";
import type { ApprovalRole } from "../engine/authority.js";
import type { Anomaly } from "../engine/audit.js";
import { formatMoney, formatPercent, fundClasses } from "../engine/domain.js";
import type { City, Fund } from "../engine/domain.js";
import type { commit, propose, Receipt } from "../engine/ledger.js";
import type { CommitInput, ProposalInput } from "../engine/schemas.js";
import type { Audit } from "../export.js";
import { escape, plural } from "./markup.js";

type Proposed = Awaited<ReturnType<typeof propose>>;
type Outcome = Awaited<ReturnType<typeof commit>>;
type View = Extract<Outcome, { status: "AWAITING_APPROVAL" }>;
type Status = View | { status: "COMMITTED"; receipt: Receipt };
type Account = ProposalInput["source"];
type PresetId = "reallocation" | "dual" | "restricted" | "ordinance";

interface Active {
  proposalId: string;
  approvalToken: string;
  city: City;
  fy: number;
  authority: View["authority"];
  approvals: View["approvals"];
  remaining: ApprovalRole[][];
}

interface Preset {
  source: Account;
  target: Account;
  amount: string;
  justification: string;
}

function element<T>(id: string, type: new () => T): T {
  const found = document.getElementById(id);
  if (!(found instanceof type)) throw new Error(`The page is missing #${id}.`);
  return found;
}

function field<T>(form: HTMLFormElement, name: string, type: new () => T): T {
  const found = form.elements.namedItem(name);
  if (!(found instanceof type)) throw new Error(`The form is missing ${name}.`);
  return found;
}

const proposalForm = element("proposal-form", HTMLFormElement);
const approvalForm = element("approval-form", HTMLFormElement);
const ui = {
  city: element("city", HTMLSelectElement), fy: element("fy", HTMLSelectElement), prior: element("prior", HTMLSelectElement),
  threshold: element("threshold", HTMLInputElement), anomalyType: element("anomaly-type", HTMLSelectElement),
  live: element("live", HTMLButtonElement), previous: element("previous", HTMLButtonElement), next: element("next", HTMLButtonElement),
  propose: element("propose", HTMLButtonElement), commit: element("commit", HTMLButtonElement), retry: element("retry", HTMLButtonElement),
  sourceFund: element("source-fund", HTMLSelectElement), sourceDept: element("source-dept", HTMLSelectElement),
  targetFund: element("target-fund", HTMLSelectElement), targetDept: element("target-dept", HTMLSelectElement),
  amount: field(proposalForm, "amount", HTMLInputElement), proposerId: field(proposalForm, "proposerId", HTMLInputElement),
  proposerRole: field(proposalForm, "proposerRole", HTMLInputElement), justification: field(proposalForm, "justification", HTMLTextAreaElement),
  approvalFields: element("approval-fields", HTMLFieldSetElement), approverId: field(approvalForm, "approverId", HTMLInputElement),
  role: field(approvalForm, "approverRole", HTMLSelectElement), key: field(approvalForm, "idempotencyKey", HTMLInputElement),
  ordinance: field(approvalForm, "ordinanceReference", HTMLInputElement), simulate: field(approvalForm, "simulatePostCommitTimeout", HTMLInputElement),
};
const presetButtons = [...document.querySelectorAll("[data-preset]")].filter((node) => node instanceof HTMLButtonElement);
const accounts = { source: [ui.sourceFund, ui.sourceDept], target: [ui.targetFund, ui.targetDept] } as const;
const pendingKey = "muni-pending-approval";
const activeKey = "muni-active-proposal";

const state: {
  report?: Audit;
  active?: Active;
  pending?: CommitInput;
  loading: boolean;
  action: "idle" | "proposing" | "committing";
  liveMode: boolean;
  page: number;
  loadSequence: number;
  presetSequence: number;
} = { loading: false, action: "idle", liveMode: false, page: 0, loadSequence: 0, presetSequence: 0 };

const presets: Record<City, Record<PresetId, Preset>> = {
  chicago: {
    reallocation: { source: { fundCode: "0100", departmentCode: "27" }, target: { fundCode: "0100", departmentCode: "41" }, amount: "250000.00",
      justification: "Move Corporate Fund appropriation from the Department of Finance to Public Health." },
    dual: { source: { fundCode: "0100", departmentCode: "27" }, target: { fundCode: "0100", departmentCode: "41" }, amount: "10000000.00",
      justification: "Move $10M of Corporate Fund appropriation from Finance to Public Health. This tier needs a CFO or Budget Director and the Comptroller." },
    restricted: { source: { fundCode: "0740", departmentCode: "85" }, target: { fundCode: "0100", departmentCode: "41" }, amount: "15000000.00",
      justification: "Test a transfer from the O'Hare Airport Fund into the Corporate Fund." },
    ordinance: { source: { fundCode: "0100", departmentCode: "27" }, target: { fundCode: "0100", departmentCode: "41" }, amount: "40000000.00",
      justification: "Test a Corporate Fund reallocation above the $25M modeled tier, which needs an enacted ordinance." },
  },
  "san-francisco": {
    reallocation: { source: { fundCode: "GEN_FUND~10000", departmentCode: "HSA" }, target: { fundCode: "GEN_FUND~10000", departmentCode: "DPH" }, amount: "250000.00",
      justification: "Move General Fund appropriation from the Human Services Agency to Public Health." },
    dual: { source: { fundCode: "GEN_FUND~10000", departmentCode: "HSA" }, target: { fundCode: "GEN_FUND~10000", departmentCode: "DPH" }, amount: "10000000.00",
      justification: "Move $10M of General Fund appropriation from Human Services to Public Health. This tier needs a CFO or Budget Director and the Controller." },
    restricted: { source: { fundCode: "ENT_FUND~SFIA_OP", departmentCode: "AIR" }, target: { fundCode: "GEN_FUND~10000", departmentCode: "DPH" }, amount: "15000000.00",
      justification: "Test a transfer from the SFIA Operating Fund, an Airport enterprise fund, into the General Fund." },
    ordinance: { source: { fundCode: "GEN_FUND~10000", departmentCode: "HSA" }, target: { fundCode: "GEN_FUND~10000", departmentCode: "DPH" }, amount: "40000000.00",
      justification: "Test a General Fund reallocation above the $25M modeled tier, which needs an enacted ordinance." },
  },
  "los-angeles": {
    reallocation: { source: { fundCode: "54", departmentCode: "54W" }, target: { fundCode: "54", departmentCode: "54P" }, amount: "250000.00",
      justification: "Move appropriation between two subdepartments of the Capital and Technology Improvement Expenditure Program." },
    dual: { source: { fundCode: "54", departmentCode: "54W" }, target: { fundCode: "54", departmentCode: "54P" }, amount: "10000000.00",
      justification: "Move $10M between Capital and Technology Improvement subdepartments. This tier needs a CFO or Budget Director and the Controller." },
    restricted: { source: { fundCode: "70", departmentCode: "70LVL5" }, target: { fundCode: "38", departmentCode: "38LVL5" }, amount: "15000000.00",
      justification: "Test a cross-department transfer from Police to Fire, where the dataset does not publish fund classification." },
    ordinance: { source: { fundCode: "54", departmentCode: "54W" }, target: { fundCode: "54", departmentCode: "54P" }, amount: "40000000.00",
      justification: "Test a Capital and Technology Improvement reallocation above the $25M modeled tier, which needs an enacted ordinance." },
  },
};

const typeNames: Record<Anomaly["type"], string> = {
  MATERIAL_SURGE: "Material surge", MATERIAL_CUT: "Material cut",
  NEW_DEPARTMENT_OR_FUND: "New", DROPPED_DEPARTMENT_OR_FUND: "Dropped",
  ZERO_OR_NEGATIVE_APPROPRIATION: "Zero / negative",
};

function node(id: string) {
  return element(id, HTMLElement);
}

function text(id: string, value: string | number) {
  node(id).textContent = String(value);
}

function show(id: string, visible: boolean) {
  node(id).hidden = !visible;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCity(value: unknown): value is City {
  return typeof value === "string" && Object.hasOwn(cities, value);
}

function isRole(value: unknown): value is ApprovalRole {
  return approvalRoles.some((role) => role === value);
}

function isAudit(value: unknown): value is Audit {
  return isRecord(value) && isCity(value.city) && typeof value.fy === "number" && Array.isArray(value.funds) &&
    Array.isArray(value.anomalies) && isRecord(value.citywide) && isRecord(value.provenance);
}

function isReceipt(value: unknown): value is Receipt {
  return isRecord(value) && typeof value.commitId === "string" && typeof value.readBackHash === "string" &&
    isRecord(value.balances) && isRecord(value.balances.source) && isRecord(value.balances.target) && isRecord(value.readBack);
}

function isView(value: Record<string, unknown>): value is View {
  return value.status === "AWAITING_APPROVAL" && typeof value.proposalId === "string" && isCity(value.city) &&
    typeof value.fy === "number" && isRecord(value.authority) && Array.isArray(value.authority.roles) &&
    Array.isArray(value.approvals) && Array.isArray(value.remaining);
}

function isStatus(value: unknown): value is Status {
  if (!isRecord(value)) return false;
  return isView(value) || ((value.status === "COMMITTED" || value.status === "REPLAYED_IDEMPOTENT") && isReceipt(value.receipt));
}

function isProposed(value: unknown): value is Proposed {
  if (!isRecord(value) || !Array.isArray(value.checks)) return false;
  return value.status === "POLICY_FAILED" || (value.status === "AWAITING_APPROVAL" && typeof value.proposalId === "string" &&
    typeof value.approvalToken === "string" && isRecord(value.authority) && Array.isArray(value.authority.roles));
}

function isCommitInput(value: unknown): value is CommitInput {
  return isRecord(value) && typeof value.proposalId === "string" && /^p-[0-9a-f]{64}$/.test(value.proposalId) &&
    typeof value.approvalToken === "string" && /^[0-9a-f]{64}$/.test(value.approvalToken) &&
    typeof value.approverId === "string" && isRole(value.approverRole) && typeof value.idempotencyKey === "string" &&
    (value.ordinanceReference === undefined || typeof value.ordinanceReference === "string") &&
    (value.simulatePostCommitTimeout === undefined || typeof value.simulatePostCommitTimeout === "boolean");
}

function isSavedProposal(value: unknown): value is Pick<Active, "proposalId" | "approvalToken" | "city" | "fy"> {
  return isRecord(value) && typeof value.proposalId === "string" && /^p-[0-9a-f]{64}$/.test(value.proposalId) &&
    typeof value.approvalToken === "string" && /^[0-9a-f]{64}$/.test(value.approvalToken) &&
    isCity(value.city) && typeof value.fy === "number" && fiscalYears(value.city).includes(value.fy);
}

function errorMessage(data: unknown, fallback: string) {
  return isRecord(data) && typeof data.message === "string" ? data.message : fallback;
}

function readStored(key: string): unknown {
  try {
    const raw = sessionStorage.getItem(key);
    return raw === null ? undefined : JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function store(key: string, value: unknown) {
  try {
    if (value === undefined) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    return;
  }
}

async function request(path: string, init?: RequestInit) {
  const response = await fetch(path, init);
  const data: unknown = await response.json().catch(() => undefined);
  return { response, data };
}

function post(path: "propose" | "commit", payload: object) {
  return request(`/api/amendments/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
}

function option(value: string | number, label: string | number = value) {
  return `<option value="${escape(value)}">${escape(label)}</option>`;
}

function selectedCity(): City {
  return isCity(ui.city.value) ? ui.city.value : "chicago";
}

function configureYears(keepYear?: number) {
  const available = fiscalYears(selectedCity());
  ui.fy.innerHTML = available.map((year) => option(year, `FY ${year}`)).join("");
  if (keepYear !== undefined && available.includes(keepYear)) ui.fy.value = String(keepYear);
  configurePrior();
}

function configurePrior() {
  const earlier = fiscalYears(selectedCity()).filter((year) => year < Number(ui.fy.value));
  ui.prior.innerHTML = earlier.length ? earlier.map((year) => option(year, `FY ${year}`)).join("") : option("", "No earlier snapshot");
  ui.prior.disabled = !earlier.length;
}

function configurePresets() {
  const city = selectedCity();
  for (const button of presetButtons) {
    if (button.dataset.preset === "restricted") {
      button.textContent = city === "los-angeles" ? "Blocked unverified-fund transfer" : "Blocked restricted-fund transfer";
    }
  }
}

function syncControls() {
  const { active, pending, loading, action, report } = state;
  const idle = action === "idle";
  ui.live.disabled = loading;
  ui.propose.disabled = loading || !idle || !!pending || !report;
  for (const button of presetButtons) button.disabled = !idle || !!pending;
  ui.approvalFields.disabled = !active || !idle || !!pending;
  ui.retry.disabled = !idle;
  const dual = active?.authority.code === "DUAL_APPROVAL_REQUIRED";
  ui.commit.textContent = !dual ? "Approve & commit" : active.approvals.length ? "Approve & commit (2 of 2)" : "Record approval 1 of 2";
}

function setGate(label: string, detail: string, tone: "" | "pass" | "fail" = "") {
  text("gate", label);
  node("gate").className = tone;
  text("gate-detail", detail);
}

function amountCell(value: string | null, label: string) {
  return `<td class="num" data-label="${label}">${value === null ? "—" : formatMoney(value)}</td>`;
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
          <span>Variance ${formatMoney(fund.varianceCents)}</span><span>${plural(fund.rolledUpLines, "source record")}</span>
        </div>
        <table class="table">
          <thead><tr><th>${departmentScope ? "Subdepartment" : "Department"}</th><th>Code</th><th class="num">Appropriation</th><th class="num">Records</th></tr></thead>
          <tbody>${fund.departments.map((line) => `<tr>
            <td data-label="${departmentScope ? "Subdepartment" : "Department"}"><span class="line-name">${escape(line.name)}</span>
              ${line.groups.length ? `<small class="line-group">${escape(line.groups.join(" / "))}</small>` : ""}</td>
            <td data-label="Code" class="code">${escape(line.code)}</td>${amountCell(line.totalCents, "Appropriation")}
            <td class="num" data-label="Records">${line.lines.toLocaleString("en-US")}</td>
          </tr>`).join("")}</tbody>
        </table>
      </details>`).join("");
    const label = departmentScope ? "Department controls" : type;
    const count = departmentScope ? plural(funds.length, "department") : plural(funds.length, "fund");
    return `<details class="fund-class"${index === 0 ? " open" : ""}>
      <summary><span class="summary-name">${label}</span><span class="group-count">${count}</span>
        <span class="group-total num">${formatMoney(total)}</span></summary>${rows}
    </details>`;
  }).join("");
}

function renderAnomalies() {
  const report = state.report;
  if (!report) return;
  const filter = ui.anomalyType.value;
  const filtered = report.anomalies.filter((record) => !filter || record.type === filter);
  const pageSize = 12;
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  state.page = Math.min(Math.max(state.page, 0), pages - 1);
  text("variance-count", plural(filtered.length, "result"));
  show("pagination", pages > 1);
  ui.previous.disabled = state.page === 0;
  ui.next.disabled = state.page >= pages - 1;
  text("page-count", `${state.page + 1} / ${pages}`);
  if (!filtered.length) {
    node("anomaly-list").innerHTML = `<p class="section-note">${report.priorFy ? "No results for the selected filter." : "This fiscal year has no earlier bundled comparison."}</p>`;
    return;
  }
  const rows = filtered.slice(state.page * pageSize, (state.page + 1) * pageSize).map((item) => {
    const name = item.departmentName ?? item.fundName;
    const code = item.departmentCode ? `${item.fundCode} / ${item.departmentCode}` : item.fundCode;
    const context = item.departmentName ? `${item.fundName} · ${code}` : code;
    return `<tr><td data-label="Appropriation"><span class="line-name">${escape(name)}</span><span class="code">${escape(context)}</span></td>
      <td data-label="Anomaly">${typeNames[item.type]}</td>
      ${amountCell(item.priorCents, "Prior FY")}${amountCell(item.currentCents, "Current FY")}${amountCell(item.deltaCents, "Δ USD")}
      <td class="num" data-label="Δ %">${item.deltaBasisPoints === null ? "—" : formatPercent(item.deltaBasisPoints)}</td></tr>`;
  });
  node("anomaly-list").innerHTML = `<table class="table"><thead><tr>
    <th>Appropriation</th><th>Anomaly</th><th class="num">FY ${report.priorFy}</th><th class="num">FY ${report.fy}</th>
    <th class="num">Δ USD</th><th class="num">Δ %</th></tr></thead><tbody>${rows.join("")}</tbody></table>`;
}

function populateDepartments(side: keyof typeof accounts) {
  const [fundInput, lineInput] = accounts[side];
  const fund = state.report?.funds.find((record) => record.code === fundInput.value);
  lineInput.innerHTML = (fund?.departments ?? []).map((line) =>
    option(line.code, `${line.code} · ${line.name} · ${formatMoney(line.totalCents)}`)).join("");
}

function configureAccounts(report: Audit) {
  const departmentScope = report.provenance.scope === "department";
  for (const side of ["source", "target"] as const) {
    const [fundInput] = accounts[side];
    const selected = fundInput.value;
    text(`${side}-group-label-text`, `${side} ${departmentScope ? "department" : "fund"}`);
    text(`${side}-line-label-text`, `${side} ${departmentScope ? "subdepartment" : "department"}`);
    fundInput.innerHTML = [...report.funds].sort(totalSort).map((fund) => option(fund.code, `${fund.code} · ${fund.name}`)).join("");
    if (report.funds.some((fund) => fund.code === selected)) fundInput.value = selected;
    populateDepartments(side);
  }
}

function auditParams(live: boolean) {
  const params = new URLSearchParams({ city: selectedCity(), fy: ui.fy.value, threshold: ui.threshold.value, live: live ? "1" : "0" });
  if (ui.prior.value) params.set("priorFy", ui.prior.value);
  return params;
}

function render(data: Audit, params: URLSearchParams) {
  const changedBudget = !state.report || data.city !== state.report.city || data.fy !== state.report.fy;
  state.report = data;
  const cityName = cities[data.city].name;
  const departmentScope = data.provenance.scope === "department";
  const group = departmentScope ? "Department" : "Fund";
  const clean = data.citywide.status === "RECONCILED";
  text("city-title", cityName);
  text("fiscal-label", `FY ${data.fy} ${departmentScope ? "appropriations" : "operating appropriations"}`);
  text("total", formatMoney(data.citywide.controlCents));
  text("rollup-kpi-label", `${group} rollup`);
  text("reconciliation", `${data.reconciled}/${data.funds.length} RECONCILED`);
  node("reconciliation").className = clean ? "pass" : "fail";
  text("drift", `${formatMoney(data.citywide.varianceCents)} drift${clean ? "" : " · control variance"}`);
  text("material", data.anomalies.filter((item) => item.type === "MATERIAL_SURGE" || item.type === "MATERIAL_CUT").length.toLocaleString("en-US"));
  text("material-period", data.priorFy ? `FY ${data.fy} vs FY ${data.priorFy}` : "No earlier snapshot");
  text("ledger-title", `${group} rollup ledger`);
  text("ledger-count", plural(data.funds.length, "control total"));
  text("source", data.provenance.datasetId);
  element("source", HTMLAnchorElement).href = data.provenance.datasetUrl;
  element("endpoint", HTMLAnchorElement).href = data.provenance.endpoint;
  text("source-mode", data.mode === "live" ? "Live Socrata" : data.mode === "snapshot-fallback" ? "Snapshot fallback" : "Verified snapshot");
  text("fetched", data.provenance.fetchedAt);
  element("fetched", HTMLTimeElement).dateTime = data.provenance.fetchedAt;
  show("prior-source", !!data.priorProvenance);
  show("prior-fetched", !!data.priorProvenance);
  if (data.priorProvenance) {
    text("prior-source", `Prior source · ${data.priorProvenance.datasetId}`);
    element("prior-source", HTMLAnchorElement).href = data.priorProvenance.datasetUrl;
    text("prior-fetched", data.priorProvenance.fetchedAt);
    element("prior-fetched", HTMLTimeElement).dateTime = data.priorProvenance.fetchedAt;
  }
  text("refresh-status", data.fallbackReason ?? "");
  show("scope-note", departmentScope);
  text("scope-note", departmentScope ? "Los Angeles publishes department and subdepartment codes in this dataset. Fund classification and restrictions are unverified." : "");
  text("workbench-basis", `Policy checks and balances use the bundled ${cityName} FY ${data.fy} snapshot, even after a live refresh.`);
  const scheduleNode = node("schedule");
  if (changedBudget || scheduleNode.dataset.mode !== data.mode) {
    scheduleNode.innerHTML = schedule(data);
    scheduleNode.dataset.mode = data.mode;
  }
  if (changedBudget) {
    configureAccounts(data);
    if (!state.pending && (state.active?.city !== data.city || state.active.fy !== data.fy)) resetProposal();
  }
  for (const link of document.querySelectorAll<HTMLAnchorElement>("[data-export]")) {
    link.href = `/api/export?${params}&format=${link.dataset.export}`;
  }
  state.page = 0;
  renderAnomalies();
  syncControls();
}

async function loadAudit(live: boolean) {
  const sequence = ++state.loadSequence;
  const params = auditParams(live);
  state.loading = true;
  syncControls();
  text("refresh-status", live ? "Querying Socrata…" : "Reading bundled snapshot…");
  try {
    const { response, data } = await request(`/api/audit?${params}`);
    if (!response.ok) throw new Error(errorMessage(data, "Could not load the audit."));
    if (!isAudit(data)) throw new Error("The audit response was not in the expected format.");
    if (sequence !== state.loadSequence) return undefined;
    render(data, params);
    return data;
  } catch (error) {
    if (sequence === state.loadSequence) text("refresh-status", error instanceof Error ? error.message : "Could not load the audit.");
    return undefined;
  } finally {
    if (sequence === state.loadSequence) {
      state.loading = false;
      syncControls();
    }
  }
}

function resetProposal() {
  state.active = undefined;
  store(activeKey, undefined);
  setGate("DRAFT", "Separate approval required");
  text("policies", "");
  text("approval-status", "");
  text("approval-instructions", "Run policy checks to enable approval.");
  show("ordinance", false);
  show("receipt-panel", false);
  syncControls();
}

function describeRoles(groups: ApprovalRole[][], city: City) {
  return groups.map((group) => group.map((role) => roleLabel(role, city)).join(" or ")).join(", then ");
}

function prepareApprovalForm(active: Active) {
  approvalForm.reset();
  ui.key.value = crypto.randomUUID();
  const allowed = active.remaining.flat();
  ui.role.innerHTML = approvalRoles.filter((role) => allowed.includes(role)).map((role) => option(role, roleLabel(role, active.city))).join("");
  const council = active.authority.code === "COUNCIL_ORDINANCE_REQUIRED";
  show("ordinance", council);
  ui.ordinance.disabled = !council;
  ui.ordinance.required = council;
}

function renderActive(active: Active) {
  const signed = active.approvals.map((approval) => `${approval.approverId} (${roleLabel(approval.approverRole, active.city)})`).join(", ");
  const required = describeRoles(active.remaining, active.city);
  if (active.authority.code === "DUAL_APPROVAL_REQUIRED") {
    const step = active.approvals.length + 1;
    setGate(`APPROVAL ${step} OF 2`, signed ? `Signed: ${signed}. Required: ${required}` : `Required: ${required}`);
    text("approval-instructions", signed
      ? `Signed by ${signed}. A second approver records the ${required} approval with a new idempotency key.`
      : `${active.authority.label}. Approver 1 records the first signature, then a second approver commits.`);
  } else {
    setGate("AWAITING APPROVAL", `Required: ${required}`);
    text("approval-instructions", `${active.authority.label}.`);
  }
  syncControls();
}

function activate(active: Active) {
  state.active = active;
  store(activeKey, { proposalId: active.proposalId, approvalToken: active.approvalToken, city: active.city, fy: active.fy });
  prepareApprovalForm(active);
  renderActive(active);
}

function activeFromView(view: View, approvalToken: string): Active {
  return { proposalId: view.proposalId, approvalToken, city: view.city, fy: view.fy, authority: view.authority, approvals: view.approvals, remaining: view.remaining };
}

function renderChecks(checks: Proposed["checks"]) {
  node("policies").innerHTML = `<ul class="policies">${checks.map((check) =>
    `<li><div><strong>${escape(check.name)}</strong><span class="${check.status === "BLOCKED" ? "fail" : check.status === "PASS" ? "pass" : ""}">${check.status}</span></div>
    <p>${check.code ? `<span class="code">${escape(check.code)}</span> · ` : ""}${escape(check.detail)}</p></li>`).join("")}</ul>`;
}

async function submitProposal() {
  const report = state.report;
  if (state.action !== "idle" || state.pending || !report || !proposalForm.reportValidity()) return;
  resetProposal();
  state.action = "proposing";
  syncControls();
  const input: ProposalInput = {
    city: report.city, fy: report.fy,
    source: { fundCode: ui.sourceFund.value, departmentCode: ui.sourceDept.value },
    target: { fundCode: ui.targetFund.value, departmentCode: ui.targetDept.value },
    amount: ui.amount.value, proposerId: ui.proposerId.value, proposerRole: ui.proposerRole.value, justification: ui.justification.value,
  };
  try {
    const { response, data } = await post("propose", input);
    if (!response.ok) throw new Error(errorMessage(data, "Could not validate the proposal."));
    if (!isProposed(data)) throw new Error("The policy check response was not in the expected format.");
    if (state.report?.city !== input.city || state.report.fy !== input.fy) return;
    renderChecks(data.checks);
    if (data.status === "POLICY_FAILED") {
      setGate("POLICY FAILED", "Policy checks blocked this transfer", "fail");
      return;
    }
    activate({
      proposalId: data.proposalId, approvalToken: data.approvalToken, city: input.city, fy: input.fy,
      authority: data.authority, approvals: [], remaining: data.authority.roles,
    });
  } catch (error) {
    text("policies", error instanceof Error ? error.message : "Could not validate the proposal.");
  } finally {
    state.action = "idle";
    syncControls();
  }
}

function remember(input?: CommitInput) {
  state.pending = input;
  store(pendingKey, input);
}

function showRetry(message: string) {
  setGate("RETRY REQUIRED", "The ledger response was lost");
  text("approval-status", message);
  show("receipt-panel", true);
  show("retry", true);
  text("receipt", "The response was lost. Retry the original approval to verify the ledger.");
  syncControls();
}

function renderReceipt(receipt: Receipt, status: string) {
  state.active = undefined;
  store(activeKey, undefined);
  setGate(status.replaceAll("_", " "), "Ledger read-back verified", "pass");
  text("approval-status", "Ledger read-back verified.");
  show("receipt-panel", true);
  show("retry", false);
  const { source, target } = receipt.balances;
  const balance = (item: typeof source) => `${escape(item.fundCode)} / ${escape(item.departmentCode)} · ${formatMoney(item.beforeCents)} to ${formatMoney(item.afterCents)}`;
  node("receipt").innerHTML = `<p class="pass code">${escape(status)}</p><dl>
    <dt>Commit</dt><dd>${escape(receipt.commitId)}</dd>
    <dt>Source</dt><dd>${balance(source)}</dd>
    <dt>Target</dt><dd>${balance(target)}</dd>
    <dt>Net change</dt><dd>${formatMoney(receipt.readBack.netChangeCents)}</dd>
    <dt>Read-back SHA-256</dt><dd>${escape(receipt.readBackHash)}</dd>
  </dl>`;
  syncControls();
}

async function submitApproval(input: CommitInput) {
  if (state.action !== "idle") return;
  state.action = "committing";
  remember(input);
  syncControls();
  try {
    const { response, data } = await post("commit", input);
    if (response.status >= 500 || !isRecord(data)) {
      showRetry(errorMessage(data, "The ledger response did not complete."));
      return;
    }
    remember(undefined);
    show("retry", false);
    if (!response.ok) {
      text("approval-status", errorMessage(data, "Approval failed."));
      if (!state.active) text("receipt", errorMessage(data, "Approval failed."));
      return;
    }
    if (!isStatus(data)) throw new Error("The approval response was not in the expected format.");
    if (data.status !== "AWAITING_APPROVAL") {
      renderReceipt(data.receipt, data.status);
      return;
    }
    const active = activeFromView(data, input.approvalToken);
    activate(active);
    text("approval-status", `Recorded approval by ${input.approverId}. ${describeRoles(active.remaining, active.city)} must approve next.`);
  } catch (error) {
    showRetry(error instanceof Error ? error.message : "The connection closed before the approval response was received.");
  } finally {
    state.action = "idle";
    syncControls();
  }
}

function setAccount(side: keyof typeof accounts, account: Account) {
  const [fundInput, lineInput] = accounts[side];
  fundInput.value = account.fundCode;
  populateDepartments(side);
  lineInput.value = account.departmentCode;
  return fundInput.value === account.fundCode && lineInput.value === account.departmentCode;
}

async function runPreset(id: PresetId) {
  if (state.action !== "idle" || state.pending) return;
  const sequence = ++state.presetSequence;
  const city = selectedCity();
  const fy = Number(ui.fy.value);
  if (state.loading || state.report?.city !== city || state.report.fy !== fy) {
    if (!await loadAudit(state.liveMode)) return;
  }
  if (sequence !== state.presetSequence || state.report?.city !== city || state.report.fy !== fy) return;
  const preset = presets[city][id];
  if (!setAccount("source", preset.source) || !setAccount("target", preset.target)) {
    text("policies", `The preset accounts are not in the ${cities[city].name} FY ${fy} snapshot.`);
    return;
  }
  ui.amount.value = preset.amount;
  ui.proposerId.value ||= "budget-analyst";
  ui.proposerRole.value ||= "Budget Analyst";
  ui.justification.value = preset.justification;
  await submitProposal();
}

async function resume(saved: Pick<Active, "proposalId" | "approvalToken">) {
  const { response, data } = await request(`/api/amendments/proposals/${saved.proposalId}`).catch(() => ({ response: undefined, data: undefined }));
  if (!response?.ok || !isStatus(data)) {
    store(activeKey, undefined);
    text("approval-status", errorMessage(data, "The saved proposal could not be resumed. Run policy checks again."));
    return;
  }
  if (data.status === "AWAITING_APPROVAL") {
    activate(activeFromView(data, saved.approvalToken));
    text("approval-status", "Resumed the saved proposal from the ledger.");
  } else {
    renderReceipt(data.receipt, data.status);
  }
}

function initialAudit() {
  try {
    const parsed: unknown = JSON.parse(node("initial-audit").textContent ?? "");
    return isAudit(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function boot() {
  const saved = readStored(activeKey);
  const savedProposal = isSavedProposal(saved) ? saved : undefined;
  const pending = readStored(pendingKey);
  if (savedProposal) ui.city.value = savedProposal.city;
  configureYears(savedProposal?.fy);
  configurePresets();
  const initial = initialAudit();
  const params = auditParams(false);
  const matchesInitial = initial && initial.city === selectedCity() && String(initial.fy) === ui.fy.value &&
    String(initial.priorFy ?? "") === ui.prior.value && initial.thresholdBasisPoints === "1500";
  if (matchesInitial) render(initial, params);
  else await loadAudit(false);
  if (isCommitInput(pending)) {
    state.pending = pending;
    showRetry("An approval in this tab still needs a ledger read-back.");
  } else if (savedProposal) {
    await resume(savedProposal);
  }
}

ui.city.addEventListener("change", () => { configureYears(); configurePresets(); state.liveMode = false; void loadAudit(false); });
ui.fy.addEventListener("change", () => { configurePrior(); state.liveMode = false; void loadAudit(false); });
ui.prior.addEventListener("change", () => void loadAudit(state.liveMode));
ui.threshold.addEventListener("change", () => { if (ui.threshold.reportValidity()) void loadAudit(state.liveMode); });
ui.live.addEventListener("click", () => { state.liveMode = true; void loadAudit(true); });
ui.anomalyType.addEventListener("change", () => { state.page = 0; renderAnomalies(); });
ui.previous.addEventListener("click", () => { state.page--; renderAnomalies(); });
ui.next.addEventListener("click", () => { state.page++; renderAnomalies(); });
ui.sourceFund.addEventListener("change", () => populateDepartments("source"));
ui.targetFund.addEventListener("change", () => populateDepartments("target"));
for (const button of presetButtons) {
  button.addEventListener("click", () => {
    const id = button.dataset.preset;
    if (id === "reallocation" || id === "dual" || id === "restricted" || id === "ordinance") void runPreset(id);
  });
}
proposalForm.addEventListener("submit", (event) => { event.preventDefault(); void submitProposal(); });
approvalForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const active = state.active;
  if (!active || state.pending || !isRole(ui.role.value)) return;
  void submitApproval({
    proposalId: active.proposalId, approvalToken: active.approvalToken,
    approverId: ui.approverId.value, approverRole: ui.role.value,
    idempotencyKey: ui.key.value, simulatePostCommitTimeout: ui.simulate.checked,
    ...(ui.ordinance.disabled ? {} : { ordinanceReference: ui.ordinance.value }),
  });
});
ui.retry.addEventListener("click", () => { if (state.pending) void submitApproval(state.pending); });
void boot();
