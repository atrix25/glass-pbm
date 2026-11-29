import { DeferredJobError } from '@/lib/jobs';
import { nextBudgetDayAt } from '@/lib/model-budget/policy';
import { z } from 'zod';
import { judge } from '@/lib/agents/brain';
import { prisma } from '@/lib/db';
import { workforceScope, updateWorkforceItem } from './store';

/** A grounded account answer. The independent numeric gate runs after model generation. */
export async function answerDailyAccountQuestion(day: string) {
  const scope = workforceScope();
  const row = await prisma.workforceDay.findUniqueOrThrow({ where: { scope_day: { scope, day } } });
  const item = await prisma.workforceItem.findUniqueOrThrow({ where: { dedupeKey: `${scope}:account:${day}` } });
  const complaintItem = await prisma.workforceItem.findUnique({ where: { dedupeKey: `${scope}:client-complaint:${day}` } });
  if (item.status === 'done') return { itemId: item.id, alreadyAnswered: true };
  if (!['queued', 'in_progress'].includes(item.status)) return { itemId: item.id, held: true };
  const current = await updateWorkforceItem({ id: item.id, revision: item.revision, status: 'in_progress', message: 'Reading the synthetic daily ledger and preparing the account response.' }, 'Account agent');
  let currentComplaint = complaintItem;
  if (complaintItem && ['queued', 'in_progress'].includes(complaintItem.status)) {
    currentComplaint = await updateWorkforceItem({ id: complaintItem.id, revision: complaintItem.revision, status: 'in_progress', message: 'Reconciling the synthetic client complaint against its source claim and the full daily cohort.' }, 'Account agent');
  }
  const summary = JSON.parse(row.summary) as { calls: number; resolvedCalls: number; openCases: number; planPaidCents: number };
  const events = JSON.parse(row.events) as { id: string; at: string; journey: string; kind: string; actor: string; detail: string; data: Record<string, unknown> }[];
  const complaint = events.find(event => event.kind === 'client_complaint');
  const complaintTimeline = complaint ? events.filter(event => event.journey === complaint.data.sourceJourney).map(event => ({
    id: event.id, kind: event.kind, actor: event.actor, detail: event.detail,
    data: Object.fromEntries(Object.entries(event.data).filter(([key]) => ['status', 'rejectCodes', 'scenario', 'checksPassed', 'claimEventId', 'authority'].includes(key))),
  })) : [];
  const schema = z.object({
    answer: z.string().min(1).max(3000),
    complaintResponse: z.string().min(1).max(3000),
    calls: z.number().int(), resolvedCalls: z.number().int(), openCases: z.number().int(), planPaidCents: z.number().int(),
  });
  const thought = await judge({agentId: "account-operations",
    system: 'You are Glass’s synthetic PBM account operations agent. Answer only from the supplied synthetic ledger and source journey. Distinguish contacts, claim attempts, unresolved cases, and unique members; do not equate them. Net plan obligation is not cash paid. Explicitly label all populations synthetic. Do not claim real calls, external notifications, money movement, approval, coverage, or resolution. Do not invent actions, commitments, affected-member counts, or dates. For a client complaint, acknowledge the concern, describe only what the one linked journey proves, state that the full cohort must be reconciled before estimating impact, and give a concise draft response. Return the exact four ledger totals in their structured fields. Both narratives are internal drafts requiring human review; nothing is sent externally.',
    prompt: `Account question: ${item.description}\nSource day: ${day}\nDaily ledger: ${row.summary}\nSynthetic client complaint: ${complaint?.detail ?? 'No complaint was generated for this day.'}\nRepresentative source journey (not a full affected-member count): ${JSON.stringify(complaintTimeline)}`,
    timeoutMs: 45000, schema,
    fallback: () => ({ answer: 'A model-generated account explanation is unavailable. Verified synthetic ledger totals are attached; unresolved scenarios still require a service workflow.', complaintResponse: 'Draft only: We have received this synthetic access concern and are reconciling the linked claim with the full synthetic cohort. The scope and outcome are not yet confirmed.', calls: summary.calls, resolvedCalls: summary.resolvedCalls, openCases: summary.openCases, planPaidCents: summary.planPaidCents }),
  });
  if (thought.budgetBlocked) {
    const message=thought.fallbackReason ?? 'Waiting for model allowance.';
    await updateWorkforceItem({id:current.id,revision:current.revision,status:'queued',message}, 'Account agent');
    if (currentComplaint?.status === 'in_progress') await updateWorkforceItem({id:currentComplaint.id,revision:currentComplaint.revision,status:'queued',message}, 'Account agent');
    throw new DeferredJobError(message,nextBudgetDayAt());
  }
  const matches = (['calls','resolvedCalls','openCases','planPaidCents'] as const).every(key => thought.value[key] === summary[key]);
  const evidence = [
    { label: 'Source ledger', detail: `${day}: ${row.summary}` },
    { label: 'Account response', detail: `${thought.value.answer}\nVerified totals: ${JSON.stringify(summary)}\nNumeric gate: ${matches ? 'passed' : 'FAILED'}. Narrative is a draft requiring review.` },
    ...(complaint ? [{ label: 'Linked client complaint and source journey', detail: JSON.stringify({ complaint: { id: complaint.id, detail: complaint.detail, scenario: complaint.data.scenario, sourceJourney: complaint.data.sourceJourney }, sourceTimeline: complaintTimeline }) }] : []),
    ...(complaint ? [{ label: 'Client response draft', detail: `${thought.value.complaintResponse}\n\nDraft only. Human review required. Not sent externally. The linked journey is one representative scenario and does not establish the total affected population or a resolved business outcome.` }] : []),
    { label: 'Actual execution and usage', detail: JSON.stringify({ brain: thought.brain, model: thought.model, usage: thought.usage, elapsedMs: thought.elapsedMs, fallbackReason: thought.fallbackReason, reservationId: thought.reservationId }) },
  ];
  // A fluent model response is not a verified narrative. Keep it available for review.
  const updated = await updateWorkforceItem({ id: current.id, revision: current.revision, status: matches ? 'review' : 'failed', message: matches ? `Account answer prepared (${thought.brain}); numeric reconciliation passed. Narrative awaiting review.` : 'Account answer failed numeric reconciliation. Do not use this draft.', evidence }, 'Account agent');
  if (complaint && currentComplaint?.status === 'in_progress') {
    await updateWorkforceItem({ id: currentComplaint.id, revision: currentComplaint.revision, status: matches ? 'review' : 'failed', message: matches ? `Sourced response draft prepared (${thought.brain}); the complaint remains a synthetic investigation and the draft has not been sent.` : 'Account reconciliation failed; do not send the client response draft.', evidence: [
      { label: 'Client response draft', detail: `${thought.value.complaintResponse}\n\nHuman review required. Not sent externally.` },
      { label: 'Source complaint and linked journey', detail: JSON.stringify({ complaint: { id: complaint.id, at: complaint.at, message: complaint.detail, scenario: complaint.data.scenario, sourceJourney: complaint.data.sourceJourney }, timeline: complaintTimeline }) },
      { label: 'Full-day reconciliation boundary', detail: `Daily ledger: ${JSON.stringify(summary)}. The source is one representative unresolved journey. It does not establish an affected-member count or prove resolution.` },
      { label: 'Actual execution and usage', detail: JSON.stringify({ brain: thought.brain, model: thought.model, usage: thought.usage, elapsedMs: thought.elapsedMs, fallbackReason: thought.fallbackReason, reservationId: thought.reservationId }) },
    ] }, 'Account agent');
  }
  return { itemId: updated.id, numericGatePassed: matches, brain: thought.brain, usage: thought.usage };
}
