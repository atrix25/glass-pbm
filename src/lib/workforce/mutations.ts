import type { Prisma } from '@/generated/prisma';
import { itemInput, updateInput, validateTransition, type Evidence } from './domain';
import { recordWorkforceEvent } from './activity';
import { issueAccountReviewCommitment, verifyAccountReviewClosure } from './account-commitment';
import type { WorkforceDay } from '@/generated/prisma';
type Tx=Prisma.TransactionClient;

export async function insertItem(tx: Tx, scope: string, value: unknown, actor: string, notify = true) {
  const input = itemInput.parse(value);
  if (input.status === 'needs_input' && !input.question) throw Error('Question required.');
  if (['review','done'].includes(input.status) && !input.evidence.length) throw Error('Evidence required.');
  const key = `${scope}:${input.dedupeKey}`;
  const old = await tx.workforceItem.findUnique({ where: { dedupeKey: key } });
  if (old) return old;
  const item=await tx.workforceItem.create({data:{...input,scope,dedupeKey:key,evidence:JSON.stringify(input.evidence)}});
  await recordWorkforceEvent(tx,item.id,actor,input.description,notify);
  return item;
}


export async function updateItemInTransaction(tx:Tx,scope:string,value:unknown,actor:string,notify=true,accountDraftBatch?: WorkforceDay) {
 const input=updateInput.parse(value);
    const item = await tx.workforceItem.findFirst({ where: { id: input.id, scope } });
    if (!item) throw Error('Work item not found.');
    if (item.revision !== input.revision) throw Error('This item changed. Refresh before updating it.');
    validateTransition(item.status, input);
    const now = new Date();
    const issued = input.status === 'review' && accountDraftBatch
      ? await issueAccountReviewCommitment(tx, item, accountDraftBatch, input.evidence, now)
      : null;
    const closure = input.status === 'done' ? await verifyAccountReviewClosure(tx, item, input.evidence, actor, now) : null;
    const evidence = [...JSON.parse(item.evidence) as Evidence[], ...input.evidence];
    if (issued?.serviceEvidence) evidence.push(issued.serviceEvidence);
    if (issued) evidence.push(issued.evidence);
    if (closure) evidence.push(closure);
    // Budget deferral returns an in-progress brief to its existing worker job.
    // A review or failed item's return to the queue needs a new job instead.
    const accountDay = item.kind === 'case' && item.dedupeKey.startsWith(`${scope}:`)
      ? /^(?:account|client-complaint):(\d{4}-\d{2}-\d{2})$/.exec(item.dedupeKey.slice(scope.length + 1))?.[1]
      : undefined;
    const redraft = accountDay && input.status === 'queued' &&
      ['review', 'done', 'failed', 'needs_input'].includes(item.status);
    if (redraft) evidence.push({
      label: 'Account redraft feedback',
      detail: JSON.stringify({
        actor, priorRevision: item.revision, priorStatus: item.status,
        reason: input.message, question: item.question, answer: input.answer,
      }),
    });
    const changed = await tx.workforceItem.updateMany({ where: { id: item.id, scope, revision: input.revision }, data: {
      status: input.status, question: input.status === 'needs_input' ? input.question : null,
      ...(input.answer ? { answer: input.answer } : {}), evidence: JSON.stringify(evidence.slice(-100)),
      revision: { increment: 1 }, leaseUntil: input.status === 'in_progress' ? new Date(Date.now() + 2 * 3600000) : null,
    } });
    if (!changed.count) throw Error('This item changed. Refresh before updating it.');
    if (redraft) await tx.job.create({ data: {
      id: `workforce-brief:${scope}:${accountDay}:redraft:${item.id}:${input.revision + 1}`,
      type: 'workforce-brief',
      payload: JSON.stringify({ day: accountDay, itemId: item.id }),
      maxAttempts: 2,
    } });
    await recordWorkforceEvent(tx,item.id,actor,`${input.message}${input.answer ? `\nAnswer: ${input.answer}` : ''}${input.question ? `\nQuestion: ${input.question}` : ''}`,notify,issued?.commitment);
    return tx.workforceItem.findUniqueOrThrow({ where: { id: item.id } });
}
