import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { proposalInput, approvalInput } from "./fixtures.mjs";

test("the compiled stdio MCP server runs all five tools, gates human approval and replays a lost receipt", async () => {
  const client = new Client({ name: "integration-test", version: "1.0.0" }, { capabilities: { elicitation: { form: {} } } });
  const transport = new StdioClientTransport({ command: process.execPath, args: ["dist/mcp/server.js"], stderr: "pipe" });
  let confirmations = 0;
  let accept = false;
  client.setRequestHandler(ElicitRequestSchema, ({ params }) => {
    confirmations++;
    assert.match(params.message, /\$250,000\.03/);
    return accept ? { action: "accept", content: { approve: true } } : { action: "decline" };
  });

  await client.connect(transport);
  const call = (name, args) => client.callTool({ name, arguments: args });
  try {
    const advertised = await client.listTools();
    assert.deepEqual(advertised.tools.map((tool) => tool.name), [
      "list_municipal_funds", "reconcile_fund_rollups", "detect_budget_anomalies", "propose_budget_amendment", "commit_approved_amendment",
    ]);
    const listed = await call("list_municipal_funds", { city: "chicago", fy: 2026 });
    assert.equal(listed.structuredContent.funds.find((fund) => fund.code === "0740").restriction, "LEGALLY_RESTRICTED");
    const rollup = await call("reconcile_fund_rollups", { city: "san-francisco", fy: 2026 });
    assert.equal(rollup.structuredContent.citywide.varianceCents, "0");
    assert.equal(rollup.structuredContent.provenance.datasetId, "xdgd-c79v");
    const diff = await call("detect_budget_anomalies", { city: "los-angeles", fy: 2025, priorFy: 2024, threshold: 15.01 });
    assert.ok(diff.structuredContent.anomalies.length > 0);
    assert.equal(diff.structuredContent.threshold, 15.01);
    const invalid = await call("propose_budget_amendment", { ...proposalInput, source: { fundCode: "0740", departmentCode: "85" } });
    assert.equal(invalid.structuredContent.status, "POLICY_FAILED");
    assert.equal(invalid.structuredContent.violations[0].code, "CROSS_FUND_RESTRICTION_VIOLATION");
    const valid = await call("propose_budget_amendment", proposalInput);
    assert.equal(valid.structuredContent.status, "AWAITING_APPROVAL");
    const approval = approvalInput(valid.structuredContent);
    const denied = await call("commit_approved_amendment", approval);
    assert.equal(denied.structuredContent.code, "HUMAN_APPROVAL_NOT_GRANTED");

    accept = true;
    const timeout = await call("commit_approved_amendment", approval);
    assert.equal(timeout.isError, true);
    assert.equal(timeout.structuredContent.httpStatus, 504);
    const retry = await call("commit_approved_amendment", approval);
    assert.equal(retry.structuredContent.status, "REPLAYED_IDEMPOTENT");
    assert.equal(confirmations, 2);
    const { receipt } = retry.structuredContent;
    assert.match(receipt.readBackHash, /^[0-9a-f]{64}$/);
    assert.equal(receipt.readBack.netChangeCents, "0");
    assert.equal(BigInt(receipt.balances.source.beforeCents) - BigInt(receipt.balances.source.afterCents), 25000003n);
    const repeated = await call("commit_approved_amendment", approval);
    assert.equal(repeated.structuredContent.receipt.commitId, receipt.commitId);
  } finally {
    await client.close();
  }
});

async function connect(capabilities, onElicit) {
  const client = new Client({ name: "integration-test", version: "1.0.0" }, { capabilities });
  if (onElicit) client.setRequestHandler(ElicitRequestSchema, onElicit);
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["dist/mcp/server.js"], stderr: "pipe" }));
  return { client, call: (name, args) => client.callTool({ name, arguments: args }) };
}

test("MCP tools report invalid arguments, missing comparisons and hosts without human confirmation", async () => {
  const { client, call } = await connect({});
  try {
    const listed = await call("list_municipal_funds", {});
    assert.deepEqual(listed.structuredContent.supportedCities.map((city) => city.id), ["chicago", "san-francisco", "los-angeles"]);
    assert.equal((await call("list_municipal_funds", { fy: 2026 })).isError, true);
    assert.equal((await call("list_municipal_funds", { city: "springfield" })).isError, true);
    const comparison = await call("detect_budget_anomalies", { city: "chicago", fy: 2024 });
    assert.equal(comparison.structuredContent.code, "COMPARISON_UNAVAILABLE");
    const proposed = await call("propose_budget_amendment", proposalInput);
    const unavailable = await call("commit_approved_amendment", approvalInput(proposed.structuredContent, { simulatePostCommitTimeout: false }));
    assert.equal(unavailable.isError, true);
    assert.equal(unavailable.structuredContent.code, "HUMAN_CONFIRMATION_UNAVAILABLE");
  } finally {
    await client.close();
  }
});

test("MCP approval requires approve: true and keeps the ledger usable while a human decides", async () => {
  const messages = [];
  let answer = { approve: false };
  let concurrent;
  const { client, call } = await connect({ elicitation: { form: {} } }, async ({ params }) => {
    messages.push(params.message);
    if (messages.length === 2) concurrent = await call("propose_budget_amendment", { ...proposalInput, amount: "100.00" });
    return { action: "accept", content: answer };
  });
  try {
    const proposed = await call("propose_budget_amendment", { ...proposalInput, amount: "10000000.00" });
    assert.equal(proposed.structuredContent.authority.code, "DUAL_APPROVAL_REQUIRED");
    const first = approvalInput(proposed.structuredContent, { approverId: "cfo", approverRole: "CHIEF_FINANCIAL_OFFICER", idempotencyKey: "first", simulatePostCommitTimeout: false });
    assert.equal((await call("commit_approved_amendment", first)).structuredContent.code, "HUMAN_APPROVAL_NOT_GRANTED");
    answer = { approve: true };
    const recorded = await call("commit_approved_amendment", first);
    assert.equal(recorded.structuredContent.status, "AWAITING_APPROVAL");
    assert.deepEqual(recorded.structuredContent.remaining, [["CONTROLLER"]]);
    assert.equal(concurrent.structuredContent.status, "AWAITING_APPROVAL");
    const second = { ...first, approverId: "comptroller", approverRole: "CONTROLLER", idempotencyKey: "second" };
    const committed = await call("commit_approved_amendment", second);
    assert.equal(committed.structuredContent.status, "COMMITTED");
    assert.deepEqual(committed.structuredContent.receipt.approvals.map((approval) => approval.approverRole), ["CHIEF_FINANCIAL_OFFICER", "CONTROLLER"]);
    assert.match(messages.at(-1), /Comptroller, self-declared/);
    assert.equal((await call("commit_approved_amendment", first)).structuredContent.status, "REPLAYED_IDEMPOTENT");
    assert.equal(messages.length, 3);
  } finally {
    await client.close();
  }
});
