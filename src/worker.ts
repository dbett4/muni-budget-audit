import { z } from "zod";
import type { Env } from "./amendments.js";
import { audit, supportedCities } from "./data/service.js";
import type { Receipt } from "./engine/ledger.js";
import { LedgerError } from "./engine/ledger.js";
import { exportAudit } from "./export.js";
import { auditParams, httpError, json, readJson, sessionHeader, tokenPattern } from "./http.js";
import { page } from "./ui/page.js";

export { Amendments } from "./amendments.js";
declare const __CLIENT_JS__: string;
declare const __STYLES__: string;

const cookieName = "muni_ledger";
const exportFormat = z.enum(["csv", "json", "md"]);
const contentTypes = { csv: "text/csv", json: "application/json", md: "text/markdown" };

interface Credential {
  token: string;
  source: "body" | "header" | "cookie";
}

function asset(body: string, type: string) {
  return new Response(body, { headers: { "Content-Type": type, "Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff" } });
}

function cookie(url: URL, token: string, maxAge: number) {
  return `${cookieName}=${token}; Path=/api; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${url.protocol === "https:" ? "; Secure" : ""}`;
}

function credential(request: Request, ledgerState?: unknown): Credential | undefined {
  if (ledgerState !== undefined) {
    if (typeof ledgerState !== "string") throw new LedgerError("INVALID_LEDGER_STATE", "Supply a valid ledger capability.", 403);
    return { token: ledgerState, source: "body" };
  }
  const header = request.headers.get(sessionHeader);
  if (header !== null) return { token: header, source: "header" };
  const stored = new RegExp(`(?:^|;\\s*)${cookieName}=([^;]+)`).exec(request.headers.get("Cookie") ?? "")?.[1];
  return stored ? { token: stored, source: "cookie" } : undefined;
}

async function callLedger(env: Env, path: string, token: string | undefined, payload?: Record<string, unknown>) {
  try {
    const matches = token === undefined ? undefined : tokenPattern.exec(token);
    if (token !== undefined && !matches) throw new LedgerError("INVALID_LEDGER_STATE", "Supply a valid ledger capability.", 403);
    if (!matches && path !== "/propose") throw new LedgerError("LEDGER_STATE_REQUIRED", "Supply the ledger capability from the proposal.", 403);
    let id: DurableObjectId;
    try {
      id = matches ? env.AMENDMENTS.idFromString(matches[1]) : env.AMENDMENTS.newUniqueId();
    } catch {
      throw new LedgerError("INVALID_LEDGER_STATE", "Supply a valid ledger capability.", 403);
    }
    return await env.AMENDMENTS.get(id).fetch("https://amendments.internal" + path, {
      method: payload ? "POST" : "GET",
      headers: { ...(token ? { [sessionHeader]: token } : {}), ...(payload ? { "Content-Type": "application/json" } : {}) },
      body: payload ? JSON.stringify(payload) : undefined,
    });
  } catch (error) {
    return httpError(error);
  }
}

async function rejectedCapability(response: Response) {
  if (response.status !== 403) return false;
  const body: unknown = await response.clone().json();
  return z.object({ code: z.literal("INVALID_LEDGER_STATE") }).safeParse(body).success;
}

function withCookie(response: Response, value: string) {
  const copy = new Response(response.body, response);
  copy.headers.set("Set-Cookie", value);
  return copy;
}

async function propose(request: Request, env: Env, url: URL, payload: Record<string, unknown>) {
  const { ledgerState, ...fields } = payload;
  const presented = credential(request, ledgerState);
  let response = await callLedger(env, "/propose", presented?.token, fields);
  if (presented?.source === "cookie" && await rejectedCapability(response)) response = await callLedger(env, "/propose", undefined, fields);
  if (!response.ok) return response;
  const answer = z.looseObject({ ledgerState: z.string().optional() }).parse(await response.json());
  const browser = request.headers.has("Origin") || request.headers.has("Sec-Fetch-Site");
  const exposeToken = presented ? presented.source !== "cookie" : !browser;
  const { ledgerState: issued, ...result } = answer;
  const reply = json(exposeToken ? answer : result);
  if (issued) reply.headers.set("Set-Cookie", cookie(url, issued, 86400));
  return reply;
}

async function ledgerRoute(request: Request, env: Env, url: URL, path: string, payload?: Record<string, unknown>) {
  const { ledgerState, ...fields } = payload ?? {};
  const presented = credential(request, ledgerState);
  const response = await callLedger(env, path, presented?.token, payload && fields);
  return presented?.source === "cookie" && await rejectedCapability(response) ? withCookie(response, cookie(url, "", 0)) : response;
}

async function exportPackage(request: Request, env: Env, url: URL) {
  const format = exportFormat.parse(url.searchParams.get("format") ?? "json");
  const { city, fy, prior, threshold, live } = auditParams(url);
  const report = await audit(city, fy, prior, threshold, live);
  const presented = credential(request);
  let receipts: Receipt[] = [];
  let clearCookie = false;
  if (presented) {
    const response = await callLedger(env, "/receipts", presented.token);
    if (presented.source === "cookie" && await rejectedCapability(response)) clearCookie = true;
    else if (!response.ok) return response;
    else receipts = (await response.json<{ receipts: Receipt[] }>()).receipts.filter((receipt) => receipt.city === city && receipt.fy === fy);
  }
  const reply = new Response(exportAudit(report, receipts, format), { headers: {
    "Content-Type": `${contentTypes[format]}; charset=utf-8`,
    "Content-Disposition": `attachment; filename="${city}-fy${fy}-budget-audit.${format}"`,
    "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
  } });
  if (clearCookie) reply.headers.set("Set-Cookie", cookie(url, "", 0));
  return reply;
}

async function serve(request: Request, env: Env, method: string): Promise<Response> {
  const url = new URL(request.url);
  const { pathname } = url;
  if (method === "POST" && ["/api/amendments/propose", "/api/amendments/commit"].includes(pathname)) {
    const origin = request.headers.get("Origin");
    if (origin && origin !== url.origin) throw new LedgerError("ORIGIN_MISMATCH", "Use the audit application's origin.", 403);
    const payload = z.record(z.string(), z.unknown()).parse(await readJson(request));
    return pathname.endsWith("/propose") ? propose(request, env, url, payload) : ledgerRoute(request, env, url, "/commit", payload);
  }
  if (method !== "GET") {
    const reply = json({ code: "METHOD_NOT_ALLOWED", message: "Use GET or HEAD for audits and POST for amendments." }, 405);
    reply.headers.set("Allow", "GET, HEAD, POST");
    return reply;
  }
  if (pathname === "/") {
    const initial = await audit("chicago", 2026, 2025, 1500n);
    return new Response(page(initial), { headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=300",
      "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    } });
  }
  if (pathname === "/assets/app.js") return asset(__CLIENT_JS__, "text/javascript; charset=utf-8");
  if (pathname === "/assets/app.css") return asset(__STYLES__, "text/css; charset=utf-8");
  if (pathname === "/api/health") return json({ status: "ok", version: "1.0.0", supportedCities });
  const proposalId = /^\/api\/amendments\/proposals\/(p-[0-9a-f]{64})$/.exec(pathname)?.[1];
  if (proposalId) return ledgerRoute(request, env, url, `/proposals/${proposalId}`);
  if (pathname === "/api/audit") {
    const { city, fy, prior, threshold, live } = auditParams(url);
    return json(await audit(city, fy, prior, threshold, live));
  }
  if (pathname === "/api/export") return exportPackage(request, env, url);
  return json({ code: "NOT_FOUND", message: "No route matches this request." }, 404);
}

export default {
  async fetch(request: Request, env: Env) {
    const head = request.method === "HEAD";
    let response: Response;
    try {
      response = await serve(request, env, head ? "GET" : request.method);
    } catch (error) {
      response = httpError(error);
    }
    return head ? new Response(null, response) : response;
  },
};
