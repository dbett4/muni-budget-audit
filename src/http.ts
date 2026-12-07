import { z } from "zod";
import { LedgerError } from "./engine/ledger.js";
import { citySchema, thresholdSchema } from "./engine/schemas.js";
import { priorYear, snapshotFor, supportedCities } from "./data/service.js";

export const sessionHeader = "X-Ledger-State";
export const tokenPattern = /^([0-9a-f]{64})\.([0-9a-f]{64})$/;

export function json(data: unknown, status = 200) {
  return Response.json(data, {
    status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}

export function httpError(error: unknown) {
  if (error instanceof LedgerError) return json({ code: error.code, message: error.message }, error.httpStatus);
  if (error instanceof z.ZodError) {
    return json({ code: "INVALID_INPUT", message: error.issues.map((issue) => `${issue.path.join(".") || "request"}: ${issue.message}`).join("; ") }, 400);
  }
  console.error(error instanceof Error ? error.name : "Unknown error");
  return json({ code: "INTERNAL_ERROR", message: "The audit request could not be completed." }, 500);
}

export async function readJson(request: Request) {
  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new LedgerError("INVALID_JSON", "Send an application/json request body.", 415);
  }
  const text = await request.text();
  if (text.length > 8192) throw new LedgerError("REQUEST_TOO_LARGE", "Send at most 8 KB of amendment input.", 413);
  try {
    return JSON.parse(text);
  } catch {
    throw new LedgerError("INVALID_JSON", "Send a valid JSON request body.", 400);
  }
}

export function auditParams(url: URL) {
  const q = url.searchParams;
  const city = citySchema.parse(q.get("city") ?? "chicago");
  const latest = supportedCities.find((entry) => entry.id === city)!.fiscalYears[0];
  const fy = fiscalYear(q.get("fy"), latest);
  const prior = q.has("priorFy") ? fiscalYear(q.get("priorFy"), latest) : priorYear(city, fy);
  const limit = thresholdSchema.parse(q.has("threshold") ? Number(q.get("threshold") || NaN) : 15);
  if (q.has("live") && !["0", "1"].includes(q.get("live")!)) throw new LedgerError("INVALID_LIVE_MODE", "Use live=0 or live=1.", 400);
  supportedYear(city, fy);
  if (prior !== undefined) {
    supportedYear(city, prior);
    if (prior >= fy) throw new LedgerError("INVALID_COMPARISON", "The comparison year must precede the selected fiscal year.", 400);
  }
  return { city, fy, prior, threshold: BigInt(Math.round(limit * 100)), live: q.get("live") === "1" };
}

function fiscalYear(value: string | null, fallback: number) {
  if (value === null) return fallback;
  if (!/^\d{4}$/.test(value)) throw new LedgerError("INVALID_FISCAL_YEAR", "Use a supported four-digit fiscal year.", 400);
  return Number(value);
}

export function supportedYear(city: z.infer<typeof citySchema>, fy: number) {
  try {
    return snapshotFor(city, fy);
  } catch {
    throw new LedgerError("INVALID_FISCAL_YEAR", "Unsupported fiscal year for the selected city.", 400);
  }
}
