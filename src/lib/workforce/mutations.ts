import type { Prisma } from '@/generated/prisma';
import { itemInput, updateInput, validateTransition, type Evidence } from './domain';
import { recordWorkforceEvent } from './activity';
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


export async function updateItemInTransaction(tx:Tx,scope:string,value:unknown,actor:string,notify=true) {
 const input=updateInput.parse(value);
    const item = await tx.workforceItem.findFirst({ where: { id: input.id, scope } });
    if (!item) throw Error('Work item not found.');
    if (item.revision !== input.revision) throw Error('This item changed. Refresh before updating it.');
    validateTransition(item.status, input);
    const evidence = [...JSON.parse(item.evidence) as Evidence[], ...input.evidence].slice(-100);
    const changed = await tx.workforceItem.updateMany({ where: { id: item.id, scope, revision: input.revision }, data: {
      status: input.status, question: input.status === 'needs_input' ? input.question : null,
      ...(input.answer ? { answer: input.answer } : {}), evidence: JSON.stringify(evidence),
      revision: { increment: 1 }, leaseUntil: input.status === 'in_progress' ? new Date(Date.now() + 2 * 3600000) : null,
    } });
    if (!changed.count) throw Error('This item changed. Refresh before updating it.');
    await recordWorkforceEvent(tx,item.id,actor,`${input.message}${input.answer ? `\nAnswer: ${input.answer}` : ''}${input.question ? `\nQuestion: ${input.question}` : ''}`,notify);
    return tx.workforceItem.findUniqueOrThrow({ where: { id: item.id } });
}
