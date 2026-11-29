#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const PRICE_VERSION = 'openai-sol-standard-conservative-2026-11-26';
const nyDay = value => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(value));

/** Independent accounting check of a read-only production snapshot. No provider,
 * database, queue mutations or speculative release of reservations happen here. */
export function auditBudget(snapshot) {
  const errors = [], daily = {}, agents = {}, ids = new Set();
  let heldMicros = 0, uncertainCount = 0, settledCount = 0;
  for (const row of snapshot.reservations) {
    if (ids.has(row.id)) errors.push('Duplicate reservation: ' + row.id);
    ids.add(row.id);
    if (!Number.isSafeInteger(row.reservedMicros) || row.reservedMicros <= 0) errors.push('Invalid reservation amount: ' + row.id);
    if (['pending', 'uncertain'].includes(row.status)) {
      heldMicros += row.reservedMicros;
      if (row.status === 'uncertain') uncertainCount++;
      continue;
    }
    if (row.status === 'reconciled_rejected') continue;
    if (row.status !== 'settled') { errors.push('Unknown status: ' + row.id); continue; }
    settledCount++;
    if (row.priceVersion !== PRICE_VERSION || row.model !== 'gpt-6.2-sol') errors.push('Unrecognized pricing: ' + row.id);
    if (![row.inputTokens, row.outputTokens, row.accountedMicros].every(n => Number.isSafeInteger(n) && n >= 0)) {
      errors.push('Missing/invalid settled usage: ' + row.id); continue;
    }
    const cost = row.inputTokens * 5 + row.outputTokens * 10;
    if (cost !== row.accountedMicros || cost > row.reservedMicros) errors.push('Cost or reservation mismatch: ' + row.id);
    if (!row.settledAt || !Number.isFinite(Date.parse(row.settledAt))) { errors.push('Missing settlement time: ' + row.id); continue; }
    for (const day of new Set([row.day, nyDay(row.settledAt)])) {
      daily[day] = (daily[day] ?? 0) + cost;
      agents[day] ??= {};
      agents[day][row.agentId] = (agents[day][row.agentId] ?? 0) + cost;
    }
  }
  const storedDays = new Set();
  for (const row of snapshot.days) {
    if (storedDays.has(row.day)) errors.push('Duplicate day: ' + row.day);
    storedDays.add(row.day);
    if (row.accountedMicros !== (daily[row.day] ?? 0)) errors.push('Daily ledger mismatch: ' + row.day);
  }
  for (const day of Object.keys(daily)) if (!storedDays.has(day)) errors.push('Missing daily ledger: ' + day);
  const briefs = snapshot.briefs.map(brief => {
    const executions = brief.evidence.map(e => JSON.parse(e.detail));
    return { id: brief.id, title: brief.title, status: brief.status, executions: executions.map(execution => {
      const reservation = snapshot.reservations.find(row => row.id === execution.reservationId);
      const linked = execution.brain === 'model' && reservation?.status === 'settled'
        && reservation.agentId === 'account-operations'
        && execution.model === reservation.model
        && execution.usage?.inputTokens === reservation.inputTokens
        && execution.usage?.outputTokens === reservation.outputTokens
        && execution.usage?.costMillicents === Math.ceil(reservation.accountedMicros / 10);
      return { brain: execution.brain, reservationId: execution.reservationId ?? null,
        linked: Boolean(linked), day: reservation?.day ?? null,
        createdAt: reservation?.createdAt ?? null, settledAt: reservation?.settledAt ?? null,
        inputTokens: reservation?.inputTokens ?? null, outputTokens: reservation?.outputTokens ?? null,
        accountedMicros: reservation?.accountedMicros ?? null };
    }) };
  });
  const firstMeteredBrief = briefs.flatMap(brief => brief.executions.map(execution => ({ briefId: brief.id, ...execution })))
    .filter(execution => execution.linked && execution.day >= '2026-11-27'
      && execution.createdAt && Date.parse(execution.createdAt) >= Date.parse('2026-11-27T05:00:00Z'))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0] ?? null;
  if (!firstMeteredBrief) errors.push('No linked successful account brief after the requested New York midnight.');
  return { capturedAt: snapshot.capturedAt, passed: !errors.length, errors, firstMeteredBrief,
    settledCount, uncertainCount, heldMicros, daily, agents, briefs,
    limitations: 'Checks the recorded conservative allowance ledger, not provider invoices, response quality or old uncertain charges. No additional model calls or hold releases.' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const { values } = parseArgs({ options: { input: { type: 'string' }, output: { type: 'string' } } });
    if (!values.input || !values.output) throw Error('Use --input SNAPSHOT --output REPORT.');
    const result = auditBudget(JSON.parse(fs.readFileSync(values.input, 'utf8')));
    fs.mkdirSync(path.dirname(path.resolve(values.output)), { recursive: true });
    fs.writeFileSync(values.output, JSON.stringify(result, null, 2) + '\n');
    console.log(JSON.stringify({ passed: result.passed, settledCount: result.settledCount,
      uncertainCount: result.uncertainCount, errors: result.errors, output: values.output }));
    process.exitCode = result.passed ? 0 : 1;
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
