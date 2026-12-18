import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Prisma, WorkforceDay, WorkforceItem } from '@/generated/prisma';
import { addDays, dateInNewYork, type Evidence } from './domain';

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
});
export type AccountReviewCommitment = z.infer<typeof commitmentSchema>;

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function batchHash(batch: Batch) {
  return digest(JSON.stringify([batch.id, batch.scope, batch.day, batch.summary, batch.events]));
}

async function savedCommitment(tx: Prisma.TransactionClient, itemId: string) {
  const event = await tx.workforceEvent.findFirst({
    where: { itemId, snapshot: { contains: '"accountReviewCommitment":' } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { snapshot: true },
  });
  return event ? commitmentSchema.parse(JSON.parse(event.snapshot).accountReviewCommitment) : null;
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
  const previous = await savedCommitment(tx, item.id);
  const commitment: AccountReviewCommitment = {
    batchId: batch.id,
    day: batch.day,
    sourceHash: batchHash(batch),
    draftLabel,
    draftHash: digest(draft.detail),
    reviewRevision: item.revision + 1,
    dueDay: previous?.dueDay ?? addDays(dateInNewYork(now), 1),
  };
  return {
    commitment,
    evidence: {
      label: 'Account review commitment',
      detail: `${item.owner} will obtain internal review of the saved draft by the end of ${commitment.dueDay} in America/New_York. This commitment covers review of the draft and cited evidence. The access investigation remains separate.`,
    },
  };
}

export async function verifyAccountReviewClosure(
  tx: Prisma.TransactionClient, item: Item, evidence: Evidence[], actor: string, now: Date,
): Promise<Evidence | null> {
  // Only generated account review commitments take this path. Older reviews
  // and other types of workforce items keep their established transitions.
  const key = item.dedupeKey.slice(item.scope.length + 1);
  if (!/^(account|client-complaint):\d{4}-\d{2}-\d{2}$/.test(key)) return null;
  const commitment = await savedCommitment(tx, item.id);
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
