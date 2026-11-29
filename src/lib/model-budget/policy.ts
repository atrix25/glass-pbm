/** Versioned conservative accounting; USD microdollars, never floating-point dollars.
 * https://developers.openai.com/api/docs/models/gpt-6.2-sol
 * https://developers.openai.com/api/docs/pricing (checked 2026-11-26)
 * Standard input $2/M, output $10/M; reserve/account input at the higher $5/M
 * 12h cache-write rate. No cache discount is assumed. This is an upper-bound
 * allowance ledger, not an invoice. No paid tools or premium service tiers.
 */
export const MODEL = 'gpt-6.2-sol';
export const PRICE_VERSION = 'openai-sol-standard-conservative-2026-11-26';
export const PRICE_VALID_BEFORE = '2027-01-01';
export const DAILY_LIMIT_MICROS = 20_000_000;
export const MAX_OUTPUT_TOKENS = 4096;
export const MAX_REQUEST_BYTES = 120_000;
export const INPUT_MICROS = 5;
export const OUTPUT_MICROS = 10;
export const PENDING_STATES = ['pending', 'uncertain'];

export function budgetDay(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {timeZone:'America/New_York', year:'numeric',month:'2-digit',day:'2-digit'}).format(now);
}
export function accountedCost(input: number, output: number) {
  if (![input, output].every(n=>Number.isSafeInteger(n) && n >= 0)) throw Error('Missing or invalid provider token usage.');
  const cost = input * INPUT_MICROS + output * OUTPUT_MICROS;
  if (!Number.isSafeInteger(cost) || cost > 2_000_000_000) throw Error('Invalid provider cost.');
  return cost;
}
export class BudgetDenied extends Error {
  constructor(public readonly reason: string) { super(reason); this.name = 'BudgetDenied'; }
}

/** Bound text-only requests by their entire serialized UTF-8 byte length, with
 * 8192 tokens extra for protocol/schema framing. Reject hidden conversation
 * state, images, tools and unknown parameters instead of undercounting them.
 */
export function boundedRequest(url: string, init?: RequestInit) {
  if (url !== 'https://api.openai.com/v1/responses' || init?.method !== 'POST' || typeof init.body !== 'string') throw new BudgetDenied('Unsupported model transport.');
  const body = JSON.parse(init.body);
  const allowed = new Set(['model','input','instructions','text','temperature','top_p','max_output_tokens','reasoning','store','service_tier']);
  if (Object.keys(body).some(k=>!allowed.has(k)) || body.model !== MODEL) throw new BudgetDenied('Unpriced model or request feature.');
  if (!Array.isArray(body.input) || !body.input.every((m: {role?:string;content?:unknown}) =>
    ['system','developer','user','assistant'].includes(m.role ?? '') && Object.keys(m).every(k=>['role','content'].includes(k)) &&
    (typeof m.content === 'string' || (Array.isArray(m.content) && m.content.every(c=>c && ['input_text','output_text'].includes(c.type) && typeof c.text==='string' && Object.keys(c).every(k=>['type','text'].includes(k))))))) throw new BudgetDenied('Only standalone text requests are budgeted.');
  body.max_output_tokens = MAX_OUTPUT_TOKENS;
  body.service_tier = 'default';
  body.store = false;
  const encoded = JSON.stringify(body), bytes = Buffer.byteLength(encoded,'utf8');
  if (bytes > MAX_REQUEST_BYTES) throw new BudgetDenied('Request exceeds the budgeted input size.');
  const maxInputTokens = bytes + 8192;
  return {body:encoded, maxInputTokens, reservedMicros:accountedCost(maxInputTokens, MAX_OUTPUT_TOKENS)};
}

export function nextBudgetDayAt(now = new Date()): Date {
  const [y,m,d]=budgetDay(now).split('-').map(Number);
  // New York midnight is 04:00 or 05:00 UTC. Determine the applicable offset
  // from the calendar day, including the nights on either side of DST.
  const at=new Date(Date.UTC(y,m-1,d+1,5));
  const earlier=new Date(at.getTime()-3600000);
  return budgetDay(earlier)===budgetDay(at) ? earlier : at;
}
