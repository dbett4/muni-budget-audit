import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { test } from "node:test";
import { Miniflare } from "miniflare";
import { bindings, exports as workerExports } from "cf/config";
import { approvalInput, proposalInput } from "./fixtures.mjs";

const url = "http://muni.test";

function runtime(persist) {
  return new Miniflare({
    ...(persist ? { resourcePersistencePath: persist } : {}),
    workers: [{
      config: {
        name: "muni-budget-audit",
        compatibilityDate: "2026-11-01",
        manifest: {
          mainModule: "worker.js",
          modules: {
            "worker.js": { type: "esm", contents: readFileSync("dist/worker.js", "utf8") },
          },
        },
        env: {
          AMENDMENTS: bindings.durableObject({ worker: "muni-budget-audit", exportName: "Amendments" }),
        },
        exports: {
          Amendments: workerExports.durableObject({ storage: "sqlite" }),
        },
      },
    }],
  });
}

function post(mf, path, input, state) {
  return mf.dispatchFetch(url + "/api/amendments/" + path, {
    method: "POST", headers: { "Content-Type": "application/json", ...(state ? { "X-Ledger-State": state } : {}) },
    body: JSON.stringify(input),
  });
}

test("Worker serves HTML with the embedded audit, security headers, HEAD, assets and input validation", async () => {
  const mf = runtime(false);
  try {
    const page = await mf.dispatchFetch(url);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("Content-Security-Policy"), /default-src 'self'; script-src 'self'.*frame-ancestors 'none'/);
    assert.equal(page.headers.get("Referrer-Policy"), "no-referrer");
    assert.equal(page.headers.get("X-Content-Type-Options"), "nosniff");
    const html = await page.text();
    assert.match(html, /MUNI BUDGET AUDIT[\s\S]*\$18,668,568,460\.00[\s\S]*Amendment workbench/);
    const embedded = JSON.parse(/<script type="application\/json" id="initial-audit">([^<]*)<\/script>/.exec(html)[1]);
    assert.equal(embedded.city, "chicago");
    assert.equal(embedded.priorFy, 2025);
    const head = await mf.dispatchFetch(url, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.match(head.headers.get("Content-Type"), /text\/html/);
    assert.equal(await head.text(), "");
    const headHealth = await mf.dispatchFetch(url + "/api/health", { method: "HEAD" });
    assert.equal(headHealth.status, 200);
    assert.equal(await headHealth.text(), "");
    const script = await mf.dispatchFetch(url + "/assets/app.js");
    assert.equal(script.status, 200);
    assert.match(await script.text(), /api\/audit/);
    const css = await mf.dispatchFetch(url + "/assets/app.css");
    assert.match(css.headers.get("Content-Type"), /^text\/css/);
    assert.match(await css.text(), /--tm-gold/);
    const health = await (await mf.dispatchFetch(url + "/api/health")).json();
    assert.deepEqual(health.supportedCities.map((city) => city.id), ["chicago", "san-francisco", "los-angeles"]);
    const audit = await (await mf.dispatchFetch(url + "/api/audit?city=los-angeles&fy=2025&priorFy=2024&threshold=15.01&live=0")).json();
    assert.equal(audit.provenance.scope, "department");
    assert.equal(audit.provenance.datasetId, "5242-pnmt");
    assert.equal(audit.thresholdBasisPoints, "1501");
    assert.equal(audit.citywide.varianceCents, "0");
    assert.ok(audit.anomalies.length > 0);
    assert.equal((await mf.dispatchFetch(url + "/api/audit?city=chicago&fy=2023")).status, 400);
    assert.equal((await mf.dispatchFetch(url + "/api/audit?city=chicago&fy=2025&priorFy=2026")).status, 400);
    assert.equal((await (await mf.dispatchFetch(url + "/api/audit?threshold=1e2")).json()).code, "INVALID_THRESHOLD");
    const badFormat = await (await mf.dispatchFetch(url + "/api/export?fy=1999&format=xml")).json();
    assert.equal(badFormat.code, "INVALID_INPUT");
    assert.match(badFormat.message, /request/);
    assert.equal((await mf.dispatchFetch(url + "/nope")).status, 404);
    const put = await mf.dispatchFetch(url, { method: "PUT" });
    assert.equal(put.status, 405);
    assert.equal(put.headers.get("Allow"), "GET, HEAD, POST");
  } finally {
    await mf.dispose();
  }
});

test("amendment endpoints reject cross-origin, non-JSON, malformed and oversized bodies", async () => {
  const mf = runtime(false);
  const send = (body, headers) => mf.dispatchFetch(url + "/api/amendments/propose", { method: "POST", headers, body });
  try {
    const crossOrigin = await send(JSON.stringify(proposalInput), { "Content-Type": "application/json", Origin: "https://evil.test" });
    assert.equal(crossOrigin.status, 403);
    assert.equal((await crossOrigin.json()).code, "ORIGIN_MISMATCH");
    assert.equal((await send(JSON.stringify(proposalInput), { "Content-Type": "text/plain" })).status, 415);
    assert.equal((await send("{nope", { "Content-Type": "application/json" })).status, 400);
    assert.equal((await send(JSON.stringify({ ...proposalInput, justification: "x".repeat(9000) }), { "Content-Type": "application/json" })).status, 413);
    assert.equal((await send(JSON.stringify({ ...proposalInput, amount: "12.345" }), { "Content-Type": "application/json" })).status, 400);
  } finally {
    await mf.dispose();
  }
});

test("browser cookie sessions hide the capability, resume dual approval, and recover from stale cookies", async () => {
  const mf = runtime(false);
  const browser = (cookie) => ({ "Content-Type": "application/json", Origin: url, ...(cookie ? { Cookie: cookie } : {}) });
  const send = (path, body, cookie) => mf.dispatchFetch(url + "/api/amendments/" + path, { method: "POST", headers: browser(cookie), body: JSON.stringify(body) });
  const status = (id, cookie) => mf.dispatchFetch(url + "/api/amendments/proposals/" + id, { headers: cookie ? { Cookie: cookie } : {} });
  try {
    const proposed = await send("propose", { ...proposalInput, amount: "10000000.00" });
    assert.equal(proposed.status, 200);
    const setCookie = proposed.headers.get("Set-Cookie");
    assert.match(setCookie, /^muni_ledger=[0-9a-f]{64}\.[0-9a-f]{64}; Path=\/api; Max-Age=86400; HttpOnly; SameSite=Strict$/);
    const cookie = setCookie.split(";")[0];
    const proposal = await proposed.json();
    assert.equal(proposal.ledgerState, undefined);
    assert.equal(proposal.authority.code, "DUAL_APPROVAL_REQUIRED");

    const base = { proposalId: proposal.proposalId, approvalToken: proposal.approvalToken };
    const first = await (await send("commit", { ...base, approverId: "cfo", approverRole: "CHIEF_FINANCIAL_OFFICER", idempotencyKey: "approval-1" }, cookie)).json();
    assert.equal(first.status, "AWAITING_APPROVAL");
    assert.deepEqual(first.remaining, [["CONTROLLER"]]);
    const resumed = await (await status(proposal.proposalId, cookie)).json();
    assert.equal(resumed.status, "AWAITING_APPROVAL");
    assert.equal(resumed.approvals.length, 1);
    assert.match(resumed.authority.label, /Comptroller/);
    assert.equal((await (await status(proposal.proposalId)).json()).code, "LEDGER_STATE_REQUIRED");
    assert.equal((await (await status("p-" + "0".repeat(64), cookie)).json()).code, "PROPOSAL_NOT_FOUND");

    const second = await (await send("commit", { ...base, approverId: "comptroller", approverRole: "CONTROLLER", idempotencyKey: "approval-2" }, cookie)).json();
    assert.equal(second.status, "COMMITTED");
    assert.equal(second.receipt.approvals.length, 2);
    const committed = await (await status(proposal.proposalId, cookie)).json();
    assert.equal(committed.status, "COMMITTED");
    assert.deepEqual(committed.receipt, second.receipt);
    const exported = await (await mf.dispatchFetch(url + "/api/export?city=chicago&fy=2026&format=json", { headers: { Cookie: cookie } })).json();
    assert.equal(exported.receipts.length, 1);

    const stale = cookie.slice(0, -1) + (cookie.endsWith("e") ? "f" : "e");
    for (const presented of [stale, `muni_ledger=${"a".repeat(64)}.${"b".repeat(64)}`, "muni_ledger=garbage"]) {
      const fresh = await send("propose", proposalInput, presented);
      assert.equal(fresh.status, 200, presented);
      assert.equal((await fresh.json()).ledgerState, undefined);
      const reissued = fresh.headers.get("Set-Cookie").split(";")[0];
      assert.notEqual(reissued, presented);
      assert.notEqual(reissued, cookie);
    }
    const rejected = await send("commit", { ...base, approverId: "comptroller", approverRole: "CONTROLLER", idempotencyKey: "approval-2" }, stale);
    assert.equal(rejected.status, 403);
    assert.match(rejected.headers.get("Set-Cookie"), /^muni_ledger=; Path=\/api; Max-Age=0;/);
    const staleExport = await mf.dispatchFetch(url + "/api/export?city=chicago&fy=2026&format=json", { headers: { Cookie: stale } });
    assert.equal(staleExport.status, 200);
    assert.deepEqual((await staleExport.json()).receipts, []);
    assert.match(staleExport.headers.get("Set-Cookie"), /Max-Age=0/);
  } finally {
    await mf.dispose();
  }
});

test("a timed-out Worker commit survives runtime restart and concurrent exact replays", async () => {
  const persist = await mkdtemp(".cache/worker-db-");
  let mf = runtime(persist);
  try {
    const blocked = await post(mf, "propose", { ...proposalInput, source: { fundCode: "0740", departmentCode: "85" } });
    assert.equal((await blocked.json()).violations[0].code, "CROSS_FUND_RESTRICTION_VIOLATION");

    const proposed = await post(mf, "propose", proposalInput);
    assert.equal(proposed.status, 200);
    assert.match(proposed.headers.get("Set-Cookie"), /HttpOnly; SameSite=Strict/);
    const { ledgerState, ...proposal } = await proposed.json();
    assert.equal(proposal.status, "AWAITING_APPROVAL");
    assert.match(proposal.proposalHash, /^[0-9a-f]{64}$/);
    const input = approvalInput(proposal);
    assert.equal((await post(mf, "commit", input)).status, 403);
    const badToken = ledgerState.slice(0, -1) + (ledgerState.endsWith("e") ? "f" : "e");
    assert.equal((await post(mf, "commit", input, badToken)).status, 403);
    assert.equal((await post(mf, "commit", { ...input, approverId: "BUDGET-ANALYST" }, ledgerState)).status, 403);
    const timeout = await post(mf, "commit", input, ledgerState);
    assert.equal(timeout.status, 504);
    assert.equal((await timeout.json()).receipt, undefined);
    await mf.dispose();

    mf = runtime(persist);
    const exportsUrl = url + "/api/export?city=chicago&fy=2026";
    const exportedBeforeRetry = await mf.dispatchFetch(exportsUrl + "&format=json", { headers: { "X-Ledger-State": ledgerState } });
    assert.equal(exportedBeforeRetry.status, 200);
    const pack = await exportedBeforeRetry.json();
    assert.equal(pack.receipts.length, 1);
    const replies = await Promise.all(Array.from({ length: 3 }, () => post(mf, "commit", input, ledgerState)));
    for (const reply of replies) {
      assert.equal(reply.status, 200);
      const { status, receipt } = await reply.json();
      assert.equal(status, "REPLAYED_IDEMPOTENT");
      assert.deepEqual(receipt, pack.receipts[0]);
      assert.match(receipt.readBackHash, /^[0-9a-f]{64}$/);
      assert.equal(BigInt(receipt.balances.source.beforeCents) - BigInt(receipt.balances.source.afterCents), 25000003n);
      assert.equal(BigInt(receipt.balances.target.afterCents) - BigInt(receipt.balances.target.beforeCents), 25000003n);
    }

    const conflictingKey = await post(mf, "commit", { ...input, idempotencyKey: "different" }, ledgerState);
    assert.equal((await conflictingKey.json()).code, "ALREADY_COMMITTED");
    const csv = await (await mf.dispatchFetch(exportsUrl + "&format=csv", { headers: { "X-Ledger-State": ledgerState } })).text();
    const md = await (await mf.dispatchFetch(exportsUrl + "&format=md", { headers: { "X-Ledger-State": ledgerState } })).text();
    assert.match(csv, /"Control schedule"/);
    assert.match(csv, /"YoY anomaly register"/);
    assert.ok(csv.includes(pack.receipts[0].readBackHash));
    assert.match(md, /## Amendment receipts/);
    assert.ok(md.includes(pack.receipts[0].commitId));
    const anonymous = await (await mf.dispatchFetch(exportsUrl)).json();
    assert.deepEqual(anonymous.receipts, []);
  } finally {
    await mf.dispose();
    await rm(persist, { recursive: true, force: true });
  }
});
