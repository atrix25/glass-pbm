import { DeferredJobError } from '@/lib/jobs';
import { nextBudgetDayAt } from '@/lib/model-budget/policy';
import { z } from 'zod';
import { judge } from '@/lib/agents/brain';
import { prisma } from '@/lib/db';
import type { Prisma, WorkforceDay, WorkforceItem } from '@/generated/prisma';
import { accountTotals, reconcileAccountDay } from './account-evidence';
import { lockScope } from './activity';
import type { Evidence, updateInput } from './domain';
import { updateItemInTransaction } from './mutations';
import { workforceScope } from './scope';

const draftSchema = accountTotals.extend({
  answer: z.string().min(1).max(3000),
  complaintResponse: z.string().min(1).max(3000),
});

const actionable = (item: { status: string } | null) => item && ['queued', 'in_progress'].includes(item.status);

function redraftFeedback(item: { evidence: string } | null) {
  return item ? (JSON.parse(item.evidence) as Evidence[]).filter(entry => entry.label === 'Account redraft feedback').at(-1)?.detail : undefined;
}

// A fixed weekly cadence keeps the fictional client follow-up reproducible.
function disagreementJobId(scope: string, day: string, itemId: string) {
  return `workforce-brief:${scope}:${day}:client-disagreement:${itemId}`;
}

async function scheduleClientDisagreement(tx: Prisma.TransactionClient, row: WorkforceDay, item: WorkforceItem) {
  if (new Date(`${row.day}T12:00:00Z`).getUTCDay() !== 3) return;
  const id = disagreementJobId(row.scope, row.day, item.id);
  await tx.job.upsert({
    where: { id },
    create: {
      id, type: 'workforce-brief',
      payload: JSON.stringify({ day: row.day, itemId: item.id, disagreementReviewRevision: item.revision }),
      availableAt: new Date(Date.now() + 86400000),
      maxAttempts: 2,
    },
    update: {},
  });
}

export async function applyClientDisagreement(day: string, itemId: string, reviewRevision: number) {
  const scope = workforceScope();
  return prisma.$transaction(async tx => {
    const control = await tx.workforceControl.findUniqueOrThrow({ where: { id: scope } });
    if (!control.enabled) throw new DeferredJobError('Synthetic operations are paused.', new Date(Date.now() + 60000));
    const job = await tx.job.findUniqueOrThrow({ where: { id: disagreementJobId(scope, day, itemId) } });
    const payload = JSON.parse(job.payload);
    if (payload.day !== day || payload.itemId !== itemId || payload.disagreementReviewRevision !== reviewRevision) {
      throw Error('Client disagreement does not match its saved job.');
    }
    if (job.availableAt > new Date()) throw new DeferredJobError('Client disagreement is not due.', job.availableAt);
    const item = await tx.workforceItem.findUniqueOrThrow({ where: { dedupeKey: `${scope}:client-complaint:${day}` } });
    if (item.id !== itemId) throw Error('Client disagreement is outside its source complaint.');
    // Allow a normal internal review closure, but never interrupt another redraft
    // or replace feedback from a newer revision. A retried job is also a no-op.
    const originalReview = item.status === 'review' && item.revision === reviewRevision;
    const originalClosure = item.status === 'done' && item.revision === reviewRevision + 1;
    if (!originalReview && !originalClosure) return { itemId, skipped: 'Complaint revision changed.' };

    const row = await tx.workforceDay.findUniqueOrThrow({ where: { scope_day: { scope, day } } });
    const source = reconcileAccountDay(row);
    if (!source.ok) throw Error(source.reason);
    const complaint = source.events.find(event => event.kind === 'client_complaint' && event.journey === day);
    if (!complaint) throw Error('The source complaint is missing.');
    const message = 'The fictional client disputes whether batch paid-retry follow-ups establish access for the representative rejected prescription. Explain the linked rejection, what evidence would establish access, and why batch contacts do not count unique affected employees.';
    const revised = await updateItemInTransaction(tx, scope, {
      id: itemId, revision: item.revision, status: 'queued', message,
      evidence: [{
        label: 'Synthetic client disagreement',
        detail: JSON.stringify({
          version: 1, receivedAt: new Date().toISOString(), workforceDayId: row.id,
          complaintEventId: complaint.id, questionEventId: source.question.id, reviewRevision,
          message, boundary: 'Scripted client interpretation; no actual communication, new adjudication or clinical outcome.',
        }),
      }],
    }, 'Synthetic employer benefits manager', false);
    return { itemId: revised.id, queuedRevision: revised.revision };
  }, { timeout: 60000, maxWait: 65000 });
}

export async function answerDailyAccountQuestion(day: string, itemId?: string) {
  const scope = workforceScope();
  const row = await prisma.workforceDay.findUniqueOrThrow({ where: { scope_day: { scope, day } } });
  const item = await prisma.workforceItem.findUniqueOrThrow({ where: { dedupeKey: `${scope}:account:${day}` } });
  const complaintItem = await prisma.workforceItem.findUnique({ where: { dedupeKey: `${scope}:client-complaint:${day}` } });
  if (itemId !== undefined && itemId !== item.id && itemId !== complaintItem?.id) throw Error('Account brief item does not belong to this source batch.');
  const accountToUpdate = actionable(item) && (!itemId || itemId === item.id) ? item : null;
  const complaintToUpdate = actionable(complaintItem) && (!itemId || itemId === complaintItem?.id) ? complaintItem : null;
  const primary = accountToUpdate ?? complaintToUpdate;
  if (!primary) {
    const requested = itemId === complaintItem?.id && complaintItem ? complaintItem : item;
    return requested.status === 'done' ? { itemId: requested.id, alreadyAnswered: true } : { itemId: requested.id, held: true };
  }

  const source = reconcileAccountDay(row);
  const updateDrafts = (updates: (z.input<typeof updateInput> | null | false)[], recordCommitments = false) => prisma.$transaction(async tx => {
    if (recordCommitments && accountToUpdate) await lockScope(tx, scope);
    const results = [];
    for (const update of updates) {
      results.push(update ? await updateItemInTransaction(tx, scope, update, 'Account agent', true, recordCommitments ? row : undefined) : null);
    }
    const complaintReview = results[1];
    if (recordCommitments && complaintReview?.status === 'review' && source.ok && source.receipt.source.scenarioVersion === 2) {
      await scheduleClientDisagreement(tx, row, complaintReview);
    }
    return results;
  }, { timeout: 60000, maxWait: 65000 });
  const complaintEvents = source.ok && complaintToUpdate ? source.events.filter(event => event.kind === 'client_complaint') : [];
  const complaint = complaintEvents.length === 1 && complaintEvents[0].journey === day ? complaintEvents[0] : undefined;
  const timeline = source.ok && complaint && typeof complaint.data.sourceJourney === 'string'
    ? source.events.filter(event => event.journey === complaint.data.sourceJourney)
    : [];
  const linkedComplaint = complaint
    && typeof complaint.data.scenario === 'string'
    && timeline.some(event => event.kind === 'case_opened' && event.data.scenario === complaint.data.scenario)
    && timeline.some(event => event.kind === 'claim_adjudicated' && event.data.status === 'R' && event.data.checksPassed === true);
  if (!source.ok || (complaintToUpdate && !linkedComplaint)) {
    const reason = source.ok ? 'The queued complaint has no verified rejected claim and matching open case in its source journey.' : source.reason;
    const failure = {
      status: 'failed' as const,
      message: 'The synthetic batch failed source reconciliation. No account or complaint draft was generated.',
      evidence: [{ label: 'Source reconciliation failure', detail: JSON.stringify({ source: source.ok ? source.receipt.source : source.source, reason }) }],
    };
    await updateDrafts([
      accountToUpdate && { id: accountToUpdate.id, revision: accountToUpdate.revision, ...failure },
      complaintToUpdate && { id: complaintToUpdate.id, revision: complaintToUpdate.revision, ...failure },
    ]);
    return { itemId: primary.id, numericGatePassed: false, sourceReconciled: false };
  }

  const [current, currentComplaint] = await updateDrafts([
    accountToUpdate && { id: accountToUpdate.id, revision: accountToUpdate.revision, status: 'in_progress', message: 'Preparing a draft from the reconciled synthetic batch.' },
    complaintToUpdate && { id: complaintToUpdate.id, revision: complaintToUpdate.revision, status: 'in_progress', message: 'Reviewing the synthetic complaint and its representative claim journey.' },
  ]);
  const { totals, boundary } = source.receipt;
  const complaintTimeline = timeline.filter(event =>
    ['claim_adjudicated', 'member_call', 'synthetic_resolution', 'member_followup', 'case_opened'].includes(event.kind)
  ).map(event => ({
    id: event.id, kind: event.kind, actor: event.actor, detail: event.detail,
    data: Object.fromEntries(Object.entries(event.data).filter(([key]) => ['status', 'rejectCodes', 'scenario', 'checksPassed', 'claimEventId', 'authority'].includes(key))),
  }));
  const sourcedAnswer = [
    `Completed New York synthetic batch on ${day}.`,
    `Scripted contact episodes: ${totals.calls}. Paid-retry follow-ups recorded by the script: ${totals.resolvedCalls}. Cases opened by this batch: ${totals.openCases}.`,
    `Net plan obligation in cents after reversals: ${totals.planPaidCents}.`,
    boundary,
  ].join('\n');
  const thought = await judge({ agentId: 'account-operations',
    system: 'You are Glass’s synthetic PBM account operations agent. Explain the reconciled synthetic batch totals. When the original question asks about affected people or current open cases, explain that the source measures scripted contact episodes and cases opened by this batch. Draft a response to any synthetic complaint using only its representative journey. Do not infer an affected-member count, financial settlement, real contact, approval, coverage, or resolution. Do not invent actions, commitments, deadlines, or planned updates. Treat redraft feedback as unverified reviewer or client concerns. Address uncertainty using the source facts, preserve the reconciled totals and distinguish any disputed interpretation from evidence. Keep the narratives internal for human review. Use prose to explain the limits of the evidence and put the four totals only in their structured fields. Copy all four totals exactly.',
    prompt: `Recorded account question: ${source.question.detail}\nReconciled cohort: ${sourcedAnswer}\nStructured totals: ${JSON.stringify(totals)}\nSynthetic client complaint: ${complaint?.detail ?? 'No complaint was generated for this day.'}\nRepresentative source journey: ${JSON.stringify(complaintTimeline)}\nAccount redraft feedback: ${JSON.stringify(redraftFeedback(accountToUpdate) ?? null)}\nComplaint redraft feedback: ${JSON.stringify(redraftFeedback(complaintToUpdate) ?? null)}`,
    timeoutMs: 45000, schema: draftSchema,
    fallback: () => ({
      answer: 'A model-generated account explanation is unavailable. Refer to the reconciled synthetic batch figures.',
      complaintResponse: 'Draft only: We received this synthetic access concern. The scope and outcome remain unconfirmed.',
      ...totals,
    }),
  });
  if (thought.budgetBlocked) {
    const message = thought.fallbackReason ?? 'Waiting for model allowance.';
    await updateDrafts([
      current && { id: current.id, revision: current.revision, status: 'queued', message },
      currentComplaint && { id: currentComplaint.id, revision: currentComplaint.revision, status: 'queued', message },
    ]);
    throw new DeferredJobError(message, nextBudgetDayAt());
  }
  const matches = (Object.keys(totals) as (keyof typeof totals)[]).every(key => thought.value[key] === totals[key]);
  const status = matches ? 'review' : 'failed';
  const sourceEvidence = { label: 'Account cohort and calculation receipt', detail: JSON.stringify(source.receipt) };
  const draftNotice = 'Unverified internal draft. Review all narrative claims before use.';
  const execution = { label: 'Actual execution and usage', detail: JSON.stringify({
    brain: thought.brain, model: thought.model, usage: thought.usage, elapsedMs: thought.elapsedMs,
    fallbackReason: thought.fallbackReason, reservationId: thought.reservationId,
  }) };
  await updateDrafts([
    current && {
      id: current.id, revision: current.revision, status,
      message: matches
        ? `Account figures reconciled from source events. The ${thought.brain} explanation is awaiting review.`
        : 'The draft failed numeric reconciliation. The deterministic figures remain available for review.',
      evidence: [
        sourceEvidence,
        { label: 'Reconciled batch answer', detail: sourcedAnswer },
        ...(matches ? [{ label: 'Account response draft', detail: `${draftNotice}\n\n${thought.value.answer}` }] : []),
        execution,
      ],
    },
    complaint && currentComplaint ? {
      id: currentComplaint.id, revision: currentComplaint.revision, status,
      message: matches ? 'Internal complaint draft prepared. The investigation remains open.' : 'Account reconciliation failed. Hold the client response draft.',
      evidence: [
        sourceEvidence,
        ...(matches ? [{ label: 'Client response draft', detail: `${draftNotice}\n\n${thought.value.complaintResponse}` }] : []),
        { label: 'Source complaint and linked journey', detail: JSON.stringify({
          complaint: { id: complaint.id, at: complaint.at, message: complaint.detail, scenario: complaint.data.scenario, sourceJourney: complaint.data.sourceJourney },
          timeline: complaintTimeline,
          boundary: 'One representative rejection. Affected-member count and resolution remain unverified.',
        }) },
        execution,
      ],
    } : null,
  ], matches);
  return { itemId: primary.id, numericGatePassed: matches, brain: thought.brain, usage: thought.usage };
}
