import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { fiscalYears } from "../src/data/cities.js";
import { audit, priorYear, snapshotFor, supportedCities } from "../src/data/service.js";
import { reconcile } from "../src/engine/audit.js";
import { roleLabel } from "../src/engine/authority.js";
import { formatMoney } from "../src/engine/domain.js";
import { commit, emptyLedger, LedgerError, makeSecret, propose, validateApproval } from "../src/engine/ledger.js";
import { citySchema, commitSchema, proposalSchema, thresholdBasisPoints, thresholdSchema, yearSchema } from "../src/engine/schemas.js";

const server = new McpServer({ name: "muni-budget-audit", version: "1.0.0" }, {
  instructions: "Read public municipal budgets. Propose a reallocation in a local simulation ledger. Approvers declare their own IDs and roles. The policy enforces distinct IDs and authorized roles but does not authenticate them. A separate human confirmation in the MCP host authorizes each approval.",
});
const ledger = emptyLedger();
const secret = makeSecret();
const selection = { city: citySchema, fy: yearSchema };
let queue: Promise<unknown> = Promise.resolve();

function result(data: Record<string, unknown>, isError = false) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }], structuredContent: data, isError };
}

function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}

function guarded<Input>(fn: (input: Input) => Promise<ReturnType<typeof result>>) {
  return async (input: Input) => {
    try {
      return await fn(input);
    } catch (error) {
      const code = error instanceof LedgerError ? error.code : "REQUEST_FAILED";
      return result({ code, message: error instanceof Error ? error.message : "Audit request failed." }, true);
    }
  };
}

const reads = { readOnlyHint: true, openWorldHint: true };

server.registerTool("list_municipal_funds", {
  description: "List supported cities and fiscal years. Optionally list appropriation control groups for one city and fiscal year. Los Angeles publishes department controls.",
  inputSchema: z.strictObject({ city: citySchema.optional(), fy: yearSchema.optional() }).refine((args) => !!args.city || args.fy === undefined, "Select a city with a fiscal year"),
  annotations: reads,
}, guarded(async ({ city, fy }) => {
  if (!city) return result({ supportedCities });
  const year = fy ?? fiscalYears(city)[0];
  const report = reconcile(city, snapshotFor(city, year));
  const funds = report.funds.map(({ departments, ...fund }) => ({ ...fund, totalAppropriationCents: fund.controlCents, departmentCount: departments.length }));
  return result({ city, fy: year, supportedCities, funds, provenance: report.provenance });
}));

server.registerTool("reconcile_fund_rollups", {
  description: "Reconcile appropriation detail against independently queried control and citywide totals using exact integer cents.",
  inputSchema: z.strictObject({ ...selection, live: z.boolean().optional() }), annotations: reads,
}, guarded(async ({ city, fy, live }) => result(await audit(city, fy, undefined, 1500n, live))));

server.registerTool("detect_budget_anomalies", {
  description: "Return year-over-year anomalies by fund/control and detail line, with source provenance and a configurable threshold percentage.",
  inputSchema: z.strictObject({ ...selection, priorFy: yearSchema.optional(), threshold: thresholdSchema.optional(), live: z.boolean().optional() }),
  annotations: reads,
}, guarded(async ({ city, fy, priorFy, threshold = 15, live }) => {
  const prior = priorFy ?? priorYear(city, fy);
  if (prior === undefined) throw new LedgerError("COMPARISON_UNAVAILABLE", "The selected year has no bundled earlier fiscal year.", 400);
  const report = await audit(city, fy, prior, thresholdBasisPoints(String(threshold)), live);
  return result({
    city, fy, priorFy: prior, anomalies: report.anomalies, threshold,
    provenance: report.provenance, priorProvenance: report.priorProvenance,
    mode: report.mode, fallbackReason: report.fallbackReason,
  });
}));

server.registerTool("propose_budget_amendment", {
  description: "Run the deterministic amendment rules. An eligible proposal returns an approval token and waits for a separate human approval.",
  inputSchema: proposalSchema, annotations: { destructiveHint: false, openWorldHint: false },
}, guarded((input) => exclusive(async () => {
  const snapshot = snapshotFor(input.city, input.fy);
  return result(await propose(ledger, secret, input, reconcile(input.city, snapshot).funds, snapshot));
})));

server.registerTool("commit_approved_amendment", {
  description: "Submit one approval through an MCP host confirmation. Dual approval takes two calls with distinct approvers and idempotency keys. Retry a simulated 504 with the same proposal, approver and idempotency key to retrieve the original receipt.",
  inputSchema: commitSchema, annotations: { idempotentHint: true, destructiveHint: false, openWorldHint: false },
}, guarded(async (input) => {
  const { proposal, replay } = await exclusive(() => validateApproval(ledger, secret, input));
  if (!replay) {
    if (!server.server.getClientCapabilities()?.elicitation) {
      throw new LedgerError("HUMAN_CONFIRMATION_UNAVAILABLE", "Connect with an MCP host that supports human form elicitation.", 403);
    }
    const { city, fy, source, target, justification } = proposal.input;
    const confirmation = await server.server.elicitInput({
      mode: "form",
      message: `Approve ${formatMoney(proposal.amountCents)} in the ${city} FY${fy} simulation ledger. Debit ${source.fundCode} / ${source.departmentCode}. Credit ${target.fundCode} / ${target.departmentCode}. Approver: ${input.approverId} (${roleLabel(input.approverRole, city)}, self-declared). Justification: ${justification}`,
      requestedSchema: {
        type: "object",
        properties: { approve: { type: "boolean", title: "I approve this amendment", default: false } },
        required: ["approve"],
      },
    });
    if (confirmation.action !== "accept" || confirmation.content?.approve !== true) {
      throw new LedgerError("HUMAN_APPROVAL_NOT_GRANTED", "The host did not return explicit human approval.", 403);
    }
  }
  return exclusive(async () => {
    const outcome = await commit(ledger, secret, input, new Date().toISOString());
    if (outcome.status === "COMMITTED" && input.simulatePostCommitTimeout) {
      return result({ code: "SIMULATED_POST_COMMIT_504", httpStatus: 504, message: "Retry with the original approval and idempotency key." }, true);
    }
    return result(outcome);
  });
}));

await server.connect(new StdioServerTransport());
