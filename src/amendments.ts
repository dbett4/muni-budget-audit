import { DurableObject } from "cloudflare:workers";
import { snapshotFor } from "./data/service.js";
import { reconcile } from "./engine/audit.js";
import { commit, emptyLedger, getCommit, LedgerError, makeSecret, propose, proposalStatus, sign, verifyReadBack, verifySignature } from "./engine/ledger.js";
import type { LedgerState } from "./engine/ledger.js";
import { commitSchema, proposalSchema } from "./engine/schemas.js";
import { httpError, json, readJson, sessionHeader, tokenPattern } from "./http.js";

export interface Env {
  AMENDMENTS: DurableObjectNamespace;
}

interface StoredLedger {
  secret: string;
  state: LedgerState;
}

export class Amendments extends DurableObject<Env> {
  async fetch(request: Request) {
    return this.ctx.blockConcurrencyWhile(async () => {
      try {
        return await this.dispatch(request);
      } catch (error) {
        return httpError(error);
      }
    });
  }

  private async dispatch(request: Request) {
    const { pathname } = new URL(request.url);
    const token = request.headers.get(sessionHeader);
    const id = this.ctx.id.toString();
    const sessionPayload = `ledger:${id}`;
    let ledger = await this.ctx.storage.get<StoredLedger>("ledger");
    if (token) {
      const matches = tokenPattern.exec(token);
      if (!ledger || matches?.[1] !== id || !await verifySignature(ledger.secret, sessionPayload, matches[2])) {
        throw new LedgerError("INVALID_LEDGER_STATE", "This ledger capability is invalid.", 403);
      }
    } else if (ledger || pathname !== "/propose") {
      throw new LedgerError("LEDGER_STATE_REQUIRED", "Supply the ledger capability from the proposal.", 403);
    }
    ledger ??= { secret: makeSecret(), state: emptyLedger() };
    const { state, secret } = ledger;

    if (pathname === "/propose") {
      const input = proposalSchema.parse(await readJson(request));
      const snapshot = snapshotFor(input.city, input.fy);
      const result = await propose(state, secret, input, reconcile(input.city, snapshot).funds, snapshot);
      if (result.status === "POLICY_FAILED") return json(result);
      await this.ctx.storage.put("ledger", ledger);
      return json({ ...result, ledgerState: token ?? `${id}.${await sign(secret, sessionPayload)}` });
    }

    if (pathname === "/commit") {
      const input = commitSchema.parse(await readJson(request));
      const result = await commit(state, secret, input, new Date().toISOString());
      if (result.status === "REPLAYED_IDEMPOTENT") return json(result);
      await this.ctx.storage.put("ledger", ledger);
      if (result.status === "AWAITING_APPROVAL") return json(result);

      const saved = await this.ctx.storage.get<StoredLedger>("ledger");
      const stored = saved && getCommit(saved.state, input.idempotencyKey);
      if (!saved || !stored) throw new LedgerError("READ_BACK_MISMATCH", "The committed receipt is missing from the ledger.", 500);
      const receipt = await verifyReadBack(stored, saved.state);
      if (input.simulatePostCommitTimeout) {
        return json({ code: "SIMULATED_POST_COMMIT_504", message: "Gateway timeout. Retry the same approval with the original idempotency key." }, 504);
      }
      return json({ ...result, receipt });
    }

    const proposalId = /^\/proposals\/(p-[0-9a-f]{64})$/.exec(pathname)?.[1];
    if (proposalId) return json(proposalStatus(state, proposalId));
    return json({ receipts: Object.values(state.commits) });
  }
}
