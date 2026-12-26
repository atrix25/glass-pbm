import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Prisma, WorkforceDay, WorkforceItem } from '@/generated/prisma';
import { addDays, dateInNewYork, type Evidence } from './domain';
import { accountServiceReport, serviceReportSchema } from './account-service';

type Batch = Pick<WorkforceDay, 'id' | 'scope' | 'day' | 'summary' | 'events'>;
type Item = Pick<WorkforceItem, 'id' | 'scope' | 'dedupeKey' | 'owner' | 'revision' | 'status' | 'evidence'>;

const commitmentSchema = z.object({
  batchId: z.string(),
  day: z.iso.date(),
  sourceHash: z.string(),
  draftLabel: z.enum(['Account response draft', 'Client response draft']),
  draftHash: z.string(),
  reviewRevision: z.number().int().positive(),
  dueDay: z.iso.date(),
  service: serviceReportSchema.optional(),
});
export type AccountReviewCommitment = z.infer<typeof commitmentSchema>;

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function batchHash(batch: Batch) {
  return digest(JSON.stringify([batch.id, batch.scope, batch.day, batch.summary, batch.events]));
}

// Serialize just this account's publication and corrections. The lock must
// precede the report read, even when the item has already been closed.
async function lockAccountReport(tx: Prisma.TransactionClient, scope: string, day: string) {
  const [account] = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "WorkforceItem"
    WHERE "scope" = ${scope} AND "dedupeKey" = ${`${scope}:account:${day}`}
    FOR UPDATE
  `;
  return account;
}

async function savedReview(tx: Prisma.TransactionClient, itemId: string) {
  const event = await tx.workforceEvent.findFirst({
    where: { itemId, snapshot: { contains: '"accountReviewCommitment":' } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, snapshot: true },
  });
  return event ? { id: event.id, commitment: commitmentSchema.parse(JSON.parse(event.snapshot).accountReviewCommitment) } : null;
}

export async function issueAccountReviewCommitment(
  tx: Prisma.TransactionClient, item: Item, batch: Batch, evidence: Evidence[], now: Date,
) {
  const draftLabel = item.dedupeKey === `${batch.scope}:account:${batch.day}` ? 'Account response draft' :
    item.dedupeKey === `${batch.scope}:client-complaint:${batch.day}` ? 'Client response draft' : null;
  const draft = evidence.find(entry => entry.label === draftLabel);
  if (item.scope !== batch.scope || !draftLabel || !draft) {
    throw Error('A review commitment requires a saved draft for this synthetic batch.');
  }
  const isAccount = draftLabel === 'Account response draft';
  if (isAccount && (await lockAccountReport(tx, batch.scope, batch.day))?.id !== item.id) {
    throw Error('The account changed before publication.');
  }
  const previous = await savedReview(tx, item.id);
  const service = isAccount ? await accountServiceReport(tx, batch, new Date()) : null;
  const commitment: AccountReviewCommitment = {
    batchId: batch.id,
    day: batch.day,
    sourceHash: batchHash(batch),
    draftLabel,
    draftHash: digest(draft.detail),
    reviewRevision: item.revision + 1,
    dueDay: previous?.commitment.dueDay ?? addDays(dateInNewYork(now), 1),
    service: service ?? undefined,
  };
  return {
    commitment,
    serviceEvidence: isAccount ? {
      label: 'Service conversations at publication',
      detail: service
        ? `As of ${service.asOf}, ${service.answered.length} of ${service.contacts} scripted contacts had a completed service conversation. This count measures replies only. The batch claim and access figures remain separate.`
        : 'Service count withheld pending reconciliation of the source records.',
    } : null,
    evidence: {
      label: 'Account review commitment',
      detail: `${item.owner} will obtain internal review of the saved draft by the end of ${commitment.dueDay} in America/New_York. This commitment covers review of the draft and cited evidence. The access investigation remains separate.`,
    },
  };
}

/** Called after saving the final reply, in the same transaction. */
export async function restateAccountService(tx: Prisma.TransactionClient, scope: string, day: string, contactId: string) {
  const item = await lockAccountReport(tx, scope, day);
  if (!item) return;
  const review = await savedReview(tx, item.id);
  // A legacy answer has no as-of service count. Never infer one retrospectively.
  if (!review?.commitment.service) return;
  const { service, reviewRevision, sourceHash, batchId, draftHash } = review.commitment;
  const batch = await tx.workforceDay.findUnique({ where: { scope_day: { scope, day } } });
  const current = batch && batch.id === batchId && batchHash(batch) === sourceHash
    ? await accountServiceReport(tx, batch, new Date()) : null;
  const previous = await tx.workforceEvent.findFirst({
    where: { itemId: item.id, snapshot: { contains: '"accountServiceRestatement":' } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, snapshot: true },
  });
  const last = previous && JSON.parse(previous.snapshot).accountServiceRestatement;
  const linked = previous && last?.reviewEventId === review.id;
  const prior = linked ? serviceReportSchema.safeParse(last.report).data : service;
  const byContact = new Map(current?.answered.map(entry => [entry.contactId, entry]));
  const consistent = prior && current && current.contacts === prior.contacts && current.asOf >= prior.asOf &&
    prior.answered.every(old => {
      const entry = byContact.get(old.contactId);
      return entry?.sessionId === old.sessionId && entry.completedAt === old.completedAt;
    });
  if (!consistent || !current || !prior) {
    await tx.workforceEvent.create({ data: {
      itemId: item.id, actor: 'Account service reporter',
      message: `Service restatement withheld for ${day}. Reconcile the batch and service evidence for ${contactId}.`,
      snapshot: JSON.stringify({ reviewEventId: review.id, contactId, withheld: true }),
    } });
    return;
  }
  const counted = new Set(prior.answered.map(entry => entry.contactId));
  const added = current.answered.filter(entry => !counted.has(entry.contactId));
  if (!added.some(entry => entry.contactId === contactId)) return;
  const restatement = {
    version: 1, batchId, scope, day, sourceHash, draftHash, reviewRevision, reviewEventId: review.id,
    previousEventId: linked ? previous.id : review.id,
    priorAnswered: prior.answered.length, added, report: current,
  };
  await tx.workforceEvent.create({ data: {
    itemId: item.id, actor: 'Account service reporter',
    message: `Service restatement for the ${day} New York batch, review ${reviewRevision}, as of ${current.asOf}. ` +
      `Completed conversations increased from ${prior.answered.length} to ${current.answered.length} of ${current.contacts} scripted contacts. ` +
      `Newly answered: ${added.map(entry => entry.contactId).join(', ')}. This measures service replies only. Claim, access and financial totals retain their original scope.`,
    snapshot: JSON.stringify({ accountServiceRestatement: restatement }),
  } });
}

export async function verifyAccountReviewClosure(
  tx: Prisma.TransactionClient, item: Item, evidence: Evidence[], actor: string, now: Date,
): Promise<Evidence | null> {
  // Only generated account review commitments take this path. Older reviews
  // and other types of workforce items keep their established transitions.
  const key = item.dedupeKey.slice(item.scope.length + 1);
  if (!/^(account|client-complaint):\d{4}-\d{2}-\d{2}$/.test(key)) return null;
  const commitment = (await savedReview(tx, item.id))?.commitment;
  if (!commitment) return null;
  if (item.status !== 'review' || item.revision !== commitment.reviewRevision) {
    throw Error('This account draft review is out of date. Prepare a current draft before closing the commitment.');
  }
  if (!evidence.some(entry => entry.label === 'Human review decision' && entry.detail.trim())) {
    throw Error('Record an explicit internal review decision before closing this account commitment.');
  }
  if (evidence.some(entry => entry.label === commitment.draftLabel)) {
    throw Error('A review decision cannot replace the committed draft. Requeue the item for a fresh review.');
  }
  const batch = await tx.workforceDay.findUnique({ where: { scope_day: { scope: item.scope, day: commitment.day } } });
  const stored = JSON.parse(item.evidence) as Evidence[];
  if (!batch || batchHash(batch) !== commitment.sourceHash ||
    digest(stored.filter(entry => entry.label === commitment.draftLabel).at(-1)?.detail ?? '') !== commitment.draftHash) {
    throw Error('The saved account draft or its batch evidence changed. Reconcile the source before closing the commitment.');
  }

  return {
    label: 'Account review closure',
    detail: JSON.stringify({
      reviewer: actor,
      reviewedAt: now.toISOString(),
      dueDay: commitment.dueDay,
      timeZone: 'America/New_York',
      timing: dateInNewYork(now) <= commitment.dueDay ? 'on_time' : 'late',
      workforceDayId: commitment.batchId,
      reviewRevision: commitment.reviewRevision,
      scope: 'Internal review of the saved synthetic draft. Access and complaint investigation are separate.',
    }),
  };
}
