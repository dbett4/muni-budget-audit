import { z } from "zod";
import { parseCents } from "../engine/domain.js";
import type { Cents, City, Snapshot } from "../engine/domain.js";
import { cities, sourceFor } from "./cities.js";

type Row = Record<string, unknown>;
type Fetcher = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;
interface SnapshotCache {
  match(key: string): Promise<Response | undefined>;
  put(key: string, response: Response): Promise<void>;
}

export interface FetchOptions {
  fetcher?: Fetcher;
  timeout?: number;
  retries?: number;
  backoffMs?: number;
  signal?: AbortSignal;
  cache?: SnapshotCache;
}

const rowsSchema = z.array(z.record(z.string(), z.unknown()));
const snapshotSchema = z.object({
  datasetId: z.string(), datasetUrl: z.string(), endpoint: z.string(), fetchedAt: z.string(),
  scope: z.enum(["fund", "department"]),
  queries: z.object({ detail: z.string(), control: z.string(), citywide: z.string() }),
  citywide: z.tuple([z.string(), z.number()]),
  control: z.array(z.tuple([z.string(), z.string(), z.string(), z.string(), z.number()])),
  detail: z.array(z.tuple([z.string(), z.string(), z.string(), z.string(), z.string(), z.string(), z.string(), z.number()])),
});
const transientStatuses = new Set([500, 502, 503, 504]);
const headers = { Accept: "application/json", "User-Agent": "Mozilla/5.0 (compatible; MuniBudgetAudit/1.0; +https://davebettner.com)" };

export class SocrataError extends Error {}

export async function allOrAbort<T>(tasks: ((signal: AbortSignal) => Promise<T>)[], parent?: AbortSignal): Promise<T[]> {
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  let failure: { error: unknown } | undefined;
  return Promise.all(tasks.map((task) => task(signal).catch((error: unknown) => {
    if (!failure) {
      failure = { error };
      controller.abort(error);
    }
    throw failure.error;
  })));
}

function delay(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(signal.reason);
    }, { once: true });
  });
}

function text(row: Row, key: string) {
  const value = row[key];
  return typeof value === "string" ? value : undefined;
}

function groupFields(city: City, row: Row): [string, string, string] {
  if (city === "los-angeles") {
    const name = text(row, "department_name") ?? "Unspecified department";
    return ["", text(row, "dept_code") ?? `name:${name}`, name];
  }
  const [typeKey, codeKey, nameKey] = cities[city].fund;
  const name = text(row, nameKey) ?? "Unspecified fund";
  return [text(row, typeKey) ?? "", text(row, codeKey) ?? `name:${name}`, name];
}

function departmentFields(city: City, row: Row): [string, string, string] {
  if (city === "los-angeles") {
    const name = text(row, "subdepartment_name") ?? "Unspecified subdepartment";
    return [text(row, "subdept_code") ?? `name:${name}`, name, ""];
  }
  if (city === "chicago") {
    const name = text(row, "department_description") ?? "Unspecified department";
    return [text(row, "department_number") ?? `name:${name}`, name, ""];
  }
  const name = text(row, "department") ?? "Unspecified department";
  return [text(row, "department_code") ?? `name:${name}`, name, text(row, "organization_group") ?? ""];
}

function measure(row: Row): [Cents, number] {
  const total = text(row, "total");
  const lines = Number(row.lines);
  if (total === undefined || !Number.isSafeInteger(lines) || lines <= 0) throw new Error("a row has an invalid total or line count");
  return [parseCents(total).toString(), lines];
}

function describe(error: unknown, label: string, timeout: number) {
  if (error instanceof SocrataError) return error;
  if (error instanceof Error && error.name === "TimeoutError") return new SocrataError(`${label} timed out after ${timeout} ms`);
  return new SocrataError(`${label} failed: ${error instanceof Error ? error.message : String(error)}`);
}

export async function fetchSnapshot(city: City, fy: number, options: FetchOptions = {}): Promise<Snapshot> {
  const { fetcher = fetch, timeout = 12000, retries = 2, backoffMs = 250 } = options;
  const cache = options.cache ?? (typeof caches === "undefined" ? undefined : await caches.open("socrata-snapshots"));
  const source = sourceFor(city, fy);
  const label = `${cities[city].name} FY${fy}`;
  if (!source) throw new SocrataError(`${label} has no Socrata dataset`);
  const cacheKey = `${source.endpoint}?snapshot=${fy}`;
  const cached = await cache?.match(cacheKey);
  if (cached) return snapshotSchema.parse(await cached.json());

  const query = async (name: keyof Snapshot["queries"], signal: AbortSignal) => {
    for (let attempt = 0; ; attempt++) {
      const response = await fetcher(source.queries[name], { headers, signal });
      if (transientStatuses.has(response.status) && attempt < retries) {
        await response.body?.cancel();
        await delay(backoffMs * (attempt + 1) + Math.random() * backoffMs, signal);
        continue;
      }
      if (!response.ok) throw new SocrataError(`${label} ${name} query returned HTTP ${response.status}`);
      const rows = rowsSchema.safeParse(await response.json());
      if (!rows.success || !rows.data.length) throw new SocrataError(`${label} ${name} query returned no aggregate rows`);
      if (rows.data.length >= 5000) throw new SocrataError(`${label} ${name} query hit the 5000-row limit and may be truncated`);
      return rows.data;
    }
  };
  const timer = AbortSignal.timeout(timeout);
  const [detail, control, citywide] = await allOrAbort(
    (["detail", "control", "citywide"] as const).map((name) => (signal: AbortSignal) =>
      query(name, signal).catch((error: unknown) => { throw describe(error, `${label} ${name} query`, timeout); })),
    options.signal ? AbortSignal.any([timer, options.signal]) : timer,
  );
  if (citywide.length !== 1) throw new SocrataError(`${label} citywide query returned ${citywide.length} rows instead of 1`);

  let snapshot: Snapshot;
  try {
    snapshot = {
      ...source,
      fetchedAt: new Date().toISOString(),
      citywide: measure(citywide[0]),
      control: control.map((row) => [...groupFields(city, row), ...measure(row)]),
      detail: detail.map((row) => [...groupFields(city, row), ...departmentFields(city, row), ...measure(row)]),
    };
  } catch (error) {
    throw new SocrataError(`${label} returned invalid data: ${error instanceof Error ? error.message : String(error)}`);
  }
  await cache?.put(cacheKey, Response.json(snapshot, { headers: { "Cache-Control": "public, max-age=900" } }));
  return snapshot;
}
