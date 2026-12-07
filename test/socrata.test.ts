import assert from "node:assert/strict";
import { test } from "node:test";
import { sourceFor } from "../src/data/cities.js";
import { audit, snapshotFor, supportedCities } from "../src/data/service.js";
import { fetchSnapshot, SocrataError } from "../src/data/socrata.js";
import type { FetchOptions } from "../src/data/socrata.js";
import type { City } from "../src/engine/domain.js";

type Fetcher = NonNullable<FetchOptions["fetcher"]>;
type Name = "detail" | "control" | "citywide";

function dollars(cents: string) {
  const value = BigInt(cents);
  const abs = value < 0n ? -value : value;
  return `${value < 0n ? "-" : ""}${abs / 100n}.${String(abs % 100n).padStart(2, "0")}`;
}

function chicagoRows(): Record<Name, Record<string, string>[]> {
  const snapshot = snapshotFor("chicago", 2026);
  return {
    detail: snapshot.detail.map(([fund_type, fund_code, fund_description, department_number, department_description, , total, lines]) =>
      ({ fund_type, fund_code, fund_description, department_number, department_description, total: dollars(total), lines: String(lines) })),
    control: snapshot.control.map(([fund_type, fund_code, fund_description, total, lines]) =>
      ({ fund_type, fund_code, fund_description, total: dollars(total), lines: String(lines) })),
    citywide: [{ total: dollars(snapshot.citywide[0]), lines: String(snapshot.citywide[1]) }],
  };
}

function nameOf(city: City, fy: number, url: string): Name {
  const queries = sourceFor(city, fy)!.queries;
  const name = (["detail", "control", "citywide"] as const).find((key) => queries[key] === url);
  assert.ok(name, url);
  return name;
}

function server(respond: (name: Name, attempt: number, signal: AbortSignal) => Response | Promise<Response>, city: City = "chicago", fy = 2026) {
  const calls: Name[] = [];
  const signals: Partial<Record<Name, AbortSignal>> = {};
  const fetcher: Fetcher = async (url, init) => {
    const name = nameOf(city, fy, url);
    calls.push(name);
    signals[name] = init.signal;
    return respond(name, calls.filter((call) => call === name).length, init.signal);
  };
  return { fetcher, calls, signals };
}

function memoryCache() {
  const entries = new Map<string, string>();
  return {
    entries,
    match: async (key: string) => entries.has(key) ? new Response(entries.get(key)) : undefined,
    put: async (key: string, response: Response) => { entries.set(key, await response.text()); },
  };
}

test("bundled snapshots record the live client's SoQL, with data.sfgov.org redirecting to data.sf.gov", () => {
  for (const { id, fiscalYears } of supportedCities) {
    for (const fy of fiscalYears) {
      const snapshot = snapshotFor(id, fy);
      const live = JSON.parse(JSON.stringify(sourceFor(id, fy)).replaceAll("data.sfgov.org", "data.sf.gov"));
      assert.deepEqual(live, {
        datasetId: snapshot.datasetId, datasetUrl: snapshot.datasetUrl, endpoint: snapshot.endpoint, scope: snapshot.scope, queries: snapshot.queries,
      });
    }
  }
  assert.equal(sourceFor("chicago", 2023), undefined);
});

test("fetchSnapshot parses detail, control and citywide rows into the bundled shape", async () => {
  const rows = chicagoRows();
  const { fetcher, calls } = server((name) => Response.json(rows[name]));
  const snapshot = await fetchSnapshot("chicago", 2026, { fetcher, backoffMs: 0 });
  const bundled = snapshotFor("chicago", 2026);
  assert.deepEqual(calls.sort(), ["citywide", "control", "detail"]);
  assert.deepEqual(snapshot.detail, bundled.detail);
  assert.deepEqual(snapshot.control, bundled.control);
  assert.deepEqual(snapshot.citywide, bundled.citywide);
  assert.notEqual(snapshot.fetchedAt, bundled.fetchedAt);
});

test("transient 5xx responses retry twice with backoff before succeeding", async () => {
  const rows = chicagoRows();
  const { fetcher, calls } = server((name, attempt) =>
    name === "control" && attempt < 3 ? new Response("busy", { status: attempt === 1 ? 502 : 503 }) : Response.json(rows[name]));
  const snapshot = await fetchSnapshot("chicago", 2026, { fetcher, backoffMs: 1 });
  assert.equal(snapshot.control.length, 45);
  assert.equal(calls.filter((name) => name === "control").length, 3);
});

test("an exhausted 5xx retry names the query and aborts sibling requests", async () => {
  const { fetcher, calls, signals } = server((name, _attempt, signal) => name === "control"
    ? new Response("unavailable", { status: 503 })
    : new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })));
  await assert.rejects(fetchSnapshot("chicago", 2026, { fetcher, backoffMs: 1 }),
    (error) => error instanceof SocrataError && error.message === "Chicago FY2026 control query returned HTTP 503");
  assert.equal(calls.filter((name) => name === "control").length, 3);
  assert.equal(signals.detail?.aborted, true);
  assert.equal(signals.citywide?.aborted, true);
});

test("non-transient HTTP errors fail immediately", async () => {
  const { fetcher, calls } = server((name, _attempt, signal) => name === "detail"
    ? new Response("missing", { status: 404 })
    : new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })), "san-francisco", 2026);
  await assert.rejects(fetchSnapshot("san-francisco", 2026, { fetcher, backoffMs: 1 }), { message: "San Francisco FY2026 detail query returned HTTP 404" });
  assert.equal(calls.filter((name) => name === "detail").length, 1);
});

test("a 5000-row aggregate is rejected as possibly truncated", async () => {
  const rows = chicagoRows();
  const full = Array.from({ length: 5000 }, () => rows.detail[0]);
  const { fetcher } = server((name) => Response.json(name === "detail" ? full : rows[name]));
  await assert.rejects(fetchSnapshot("chicago", 2026, { fetcher, backoffMs: 0 }), { message: "Chicago FY2026 detail query hit the 5000-row limit and may be truncated" });
});

test("timeouts surface as a named failure", async () => {
  const { fetcher } = server((_name, _attempt, signal) =>
    new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })));
  await assert.rejects(fetchSnapshot("chicago", 2026, { fetcher, timeout: 20 }), { message: /^Chicago FY2026 (detail|control|citywide) query timed out after 20 ms$/ });
});

test("rows without codes fall back to resolved names", async () => {
  const { fetcher } = server((name) => Response.json({
    detail: [
      { department_name: "Police", subdepartment_name: "Patrol", total: "10.00", lines: "1" },
      { total: "5.50", lines: "2" },
    ],
    control: [{ department_name: "Police", total: "10.00", lines: "1" }, { total: "5.50", lines: "2" }],
    citywide: [{ total: "15.50", lines: "3" }],
  }[name]), "los-angeles", 2025);
  const snapshot = await fetchSnapshot("los-angeles", 2025, { fetcher, backoffMs: 0 });
  assert.deepEqual(snapshot.detail, [
    ["", "name:Police", "Police", "name:Patrol", "Patrol", "", "1000", 1],
    ["", "name:Unspecified department", "Unspecified department", "name:Unspecified subdepartment", "Unspecified subdepartment", "", "550", 2],
  ]);
  assert.deepEqual(snapshot.citywide, ["1550", 3]);
});

test("invalid totals and multi-row citywide aggregates are rejected", async () => {
  const rows = chicagoRows();
  const bad = server((name) => Response.json(name === "citywide" ? [{ total: "1.001", lines: "1" }] : rows[name]));
  await assert.rejects(fetchSnapshot("chicago", 2026, { fetcher: bad.fetcher }), { message: /^Chicago FY2026 returned invalid data: Invalid exact-cent amount/ });
  const doubled = server((name) => Response.json(name === "citywide" ? [...rows.citywide, ...rows.citywide] : rows[name]));
  await assert.rejects(fetchSnapshot("chicago", 2026, { fetcher: doubled.fetcher }), { message: "Chicago FY2026 citywide query returned 2 rows instead of 1" });
});

test("successful snapshots are cached and reused without new Socrata requests", async () => {
  const rows = chicagoRows();
  const cache = memoryCache();
  const { fetcher, calls } = server((name) => Response.json(rows[name]));
  const first = await fetchSnapshot("chicago", 2026, { fetcher, cache });
  const second = await fetchSnapshot("chicago", 2026, { fetcher, cache });
  assert.equal(calls.length, 3);
  assert.deepEqual(second, first);
  assert.deepEqual([...cache.entries.keys()], ["https://data.cityofchicago.org/resource/6694-f78c.json?snapshot=2026"]);
  const failing = server(() => new Response("down", { status: 500 }));
  await assert.rejects(fetchSnapshot("chicago", 2025, { fetcher: failing.fetcher, cache, backoffMs: 0 }));
  assert.equal(cache.entries.size, 1);
});

test("audit falls back to bundled snapshots with the Socrata failure detail", async () => {
  const failing = server((name) => name === "control" ? new Response("busy", { status: 503 }) : Response.json(chicagoRows()[name]));
  const report = await audit("chicago", 2026, undefined, 1500n, true,
    (city, fy, { signal }) => fetchSnapshot(city, fy, { signal, fetcher: failing.fetcher, backoffMs: 0 }));
  assert.equal(report.mode, "snapshot-fallback");
  assert.equal(report.fallbackReason, "Chicago FY2026 control query returned HTTP 503; showing bundled verified snapshots");
});
