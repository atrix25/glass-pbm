import { z } from 'zod';
import { addDays } from './domain';

export const accountTotals = z.object({
  calls: z.number().int().nonnegative(),
  resolvedCalls: z.number().int().nonnegative(),
  openCases: z.number().int().nonnegative(),
  planPaidCents: z.number().int(),
});

const dayEvent = z.object({
  id: z.string(),
  at: z.string(),
  journey: z.string(),
  kind: z.string(),
  actor: z.string(),
  detail: z.string(),
  data: z.record(z.string(), z.unknown()),
});

type AccountTotals = z.infer<typeof accountTotals>;
type DaySource = { id: string; scope: string; day: string; summary: string; events: string };

const selectors = {
  calls: ['member_call'],
  resolvedCalls: ['member_followup'],
  openCases: ['case_opened'],
  planPaidCents: ['ledger_posted', 'ledger_reversed'],
} as const;

export function reconcileAccountDay(row: DaySource) {
  const { id, scope, day } = row;
  const source = { workforceDayId: id, scope, fromDay: day, timeZone: 'America/New_York' };
  try {
    const untilDay = addDays(day, 1);
    const events = z.array(dayEvent).parse(JSON.parse(row.events));
    const stored = accountTotals.extend({ day: z.literal(day), submitted: z.number().int().positive(), failures: z.literal(0), scenarioVersion: z.union([z.literal(1), z.literal(2)]).optional() }).parse(JSON.parse(row.summary));
    if (!events.every(event => event.id.startsWith(`${day}:`) && /^[1-9]\d*$/.test(event.id.slice(day.length + 1))) || new Set(events.map(event => event.id)).size !== events.length) {
      throw Error('Duplicate or out-of-cohort event IDs.');
    }
    if (events.filter(event => event.kind === 'claim_received').length !== stored.submitted) {
      throw Error('The source events disagree with the stored submitted count.');
    }
    const questions = events.filter(event => event.kind === 'account_question');
    if (questions.length !== 1 || questions[0].journey !== day) throw Error('The source must have one account question for the batch.');
    const [question] = questions;
    const ledger = events.filter(event => selectors.planPaidCents.some(kind => kind === event.kind));
    const totals = accountTotals.parse({
      calls: events.filter(event => event.kind === selectors.calls[0]).length,
      resolvedCalls: events.filter(event => event.kind === selectors.resolvedCalls[0]).length,
      openCases: events.filter(event => event.kind === selectors.openCases[0]).length,
      planPaidCents: ledger.reduce((total, event) => {
        const amount = z.number().int().parse(event.data.planReceivableCents);
        if ((event.kind === 'ledger_posted' && amount < 0) || (event.kind === 'ledger_reversed' && amount > 0)) {
          throw Error('A ledger event has the wrong sign for its posting type.');
        }
        return total + amount;
      }, 0),
    });
    const mismatches = (Object.keys(totals) as (keyof AccountTotals)[]).filter(key => totals[key] !== stored[key]);
    if (mismatches.length) throw Error(`Event totals disagree with the stored summary for ${mismatches.join(', ')}.`);
    return {
      ok: true as const,
      events,
      question,
      receipt: {
        version: 1,
        source: { ...source, untilDay, scenarioVersion: stored.scenarioVersion ?? 1 },
        questionEventId: question.id,
        totals,
        calculation: {
          scriptedContacts: { countEvents: selectors.calls },
          scriptedPaidRetryFollowups: { countEvents: selectors.resolvedCalls },
          casesOpenedByBatch: { countEvents: selectors.openCases },
          netPlanObligationCents: { sumField: 'data.planReceivableCents', eventKinds: selectors.planPaidCents },
        },
        boundary: 'Completed synthetic daily batch only. Excludes separate persistent journeys, later outcomes and cash settlement. Contact episodes do not identify unique affected members.',
      },
    };
  } catch (error) {
    return { ok: false as const, source, reason: error instanceof z.ZodError || error instanceof SyntaxError
      ? 'The stored summary or event ledger is invalid or has unresolved fixture failures.'
      : error instanceof Error ? error.message : 'The stored account source failed validation.' };
  }
}
