/// <reference types="@cloudflare/workers-types" />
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

function asset(body: string, type: string) {
  return new Response(body, { headers: { "Content-Type": type, "Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff" } });
}

function capability(request: Request) {
  const cookie = /(?:^|;\s*)muni_ledger=([^;]+)/.exec(request.headers.get("Cookie") ?? "")?.[1];
  return request.headers.get(sessionHeader) ?? cookie;
}

function callLedger(env: Env, request: Request, path: string, payload?: Record<string, unknown>) {
  const { ledgerState, ...fields } = payload ?? {};
  if (ledgerState !== undefined && typeof ledgerState !== "string") throw new LedgerError("INVALID_LEDGER_STATE", "Supply a valid ledger capability.", 403);
  const token = ledgerState ?? capability(request);
  const matches = token && tokenPattern.exec(token);
  if (token !== undefined && !matches) throw new LedgerError("INVALID_LEDGER_STATE", "Supply a valid ledger capability.", 403);
  if (!matches && path !== "/propose") throw new LedgerError("LEDGER_STATE_REQUIRED", "Supply the ledger capability from the proposal.", 403);
  const id = matches ? env.AMENDMENTS.idFromString(matches[1]) : env.AMENDMENTS.newUniqueId();
  return env.AMENDMENTS.get(id).fetch("https://amendments.internal" + path, {
    method: payload ? "POST" : "GET",
    headers: { ...(token ? { [sessionHeader]: token } : {}), ...(payload ? { "Content-Type": "application/json" } : {}) },
    body: payload ? JSON.stringify(fields) : undefined,
  });
}

async function serve(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const { pathname } = url;
  if (request.method === "POST" && ["/api/amendments/propose", "/api/amendments/commit"].includes(pathname)) {
    const origin = request.headers.get("Origin");
    if (origin && origin !== url.origin) throw new LedgerError("ORIGIN_MISMATCH", "Use the audit application's origin.", 403);
    const payload = z.record(z.string(), z.unknown()).parse(await readJson(request));
    const ledgerResponse = await callLedger(env, request, pathname.endsWith("/propose") ? "/propose" : "/commit", payload);
    if (pathname.endsWith("/commit") || !ledgerResponse.ok) return ledgerResponse;
    const answer = await ledgerResponse.json<{ ledgerState?: string }>();
    const response = json(answer);
    if (answer.ledgerState) {
      response.headers.set("Set-Cookie", `muni_ledger=${answer.ledgerState}; Path=/api; HttpOnly; SameSite=Strict${url.protocol === "https:" ? "; Secure" : ""}`);
    }
    return response;
  }
  if (request.method !== "GET") return json({ code: "METHOD_NOT_ALLOWED", message: "Use GET for audits and POST for amendments." }, 405);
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
  if (pathname === "/api/audit" || pathname === "/api/export") {
    const { city, fy, prior, threshold, live } = auditParams(url);
    const report = await audit(city, fy, prior, threshold, live);
    if (pathname === "/api/audit") return json(report);
    const format = z.enum(["csv", "json", "md"]).parse(url.searchParams.get("format") ?? "json");
    const receipts: Receipt[] = [];
    if (capability(request)) {
      const response = await callLedger(env, request, "/receipts");
      if (!response.ok) return response;
      const result = await response.json<{ receipts: Receipt[] }>();
      receipts.push(...result.receipts.filter((receipt) => receipt.city === city && receipt.fy === fy));
    }
    return new Response(exportAudit(report, receipts, format), { headers: {
      "Content-Type": { csv: "text/csv", json: "application/json", md: "text/markdown" }[format] + "; charset=utf-8",
      "Content-Disposition": `attachment; filename="${city}-fy${fy}-budget-audit.${format}"`,
      "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
    } });
  }
  return json({ code: "NOT_FOUND", message: "No route matches this request." }, 404);
}

export default {
  async fetch(request: Request, env: Env) {
    try {
      return await serve(request, env);
    } catch (error) {
      return httpError(error);
    }
  },
};
