import { boundedRequest, BudgetDenied } from './policy';
import { modelBudget } from './store';

/** Exactly one outbound attempt per judgement. Budget before any network I/O;
 * reconcile raw usage even when schema validation later rejects the answer. */
export function budgetedTransport(agentId: string, ledger = modelBudget, transport: typeof fetch = fetch) {
  let attempted = false;
  const report: {reason?:string;blocked?:boolean;reservationId?:string;accountedMicros?:number;inputTokens?:number;outputTokens?:number} = {};
  const guardedFetch: typeof fetch = async (input, init) => {
    if (attempted) throw new BudgetDenied('Automatic model retries are disabled.');
    attempted = true;
    let reservation;
    try {
      const bounded = boundedRequest(String(input),init);
      reservation = await ledger.reserve(agentId,bounded.reservedMicros);
      report.reservationId = reservation.id;
      const response = await transport(input,{...init,body:bounded.body});
      if (!response.ok) throw Error(`Provider HTTP ${response.status}`);
      const body = await response.clone().json();
      if (body.service_tier && body.service_tier !== 'default') throw Error('Unexpected provider service tier.');
      const usage = body.usage;
      const settled = await ledger.settle(reservation.id,usage?.input_tokens,usage?.output_tokens);
      report.inputTokens = usage.input_tokens;
      report.outputTokens = usage.output_tokens;
      report.accountedMicros = settled.accountedMicros ?? undefined;
      return response;
    } catch (error) {
      report.blocked = !reservation;
      report.reason = error instanceof BudgetDenied ? error.message : reservation ? 'Model call failed or usage is uncertain; its budget reservation is retained.' : 'Budget ledger unavailable or request unpriced; no model call was sent.';
      if (reservation) await ledger.uncertain(reservation.id).catch(()=>undefined); // pending still holds funds if DB is down
      throw error;
    }
  };
  return {fetch:guardedFetch,report};
}
