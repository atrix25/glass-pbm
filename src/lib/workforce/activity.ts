import type { Prisma, WorkforceItem } from '@/generated/prisma';
import type { AccountReviewCommitment } from './account-commitment';

type Tx = Prisma.TransactionClient;
export async function lockScope(tx: Tx, scope: string) {
  await tx.workforceControl.upsert({where:{id:scope},create:{id:scope},update:{id:scope}});
}
export function taskSnapshot(item: WorkforceItem) {
  return {id:item.id,title:item.title,owner:item.owner,status:item.status,revision:item.revision,stage:item.stage,nextStep:item.nextStep,pullRequestUrl:item.pullRequestUrl,question:item.question,evidence:JSON.parse(item.evidence)};
}
export async function recordWorkforceEvent(tx: Tx, itemId: string, actor: string, message: string, notify = true, accountReviewCommitment?: AccountReviewCommitment) {
  const item=await tx.workforceItem.findUniqueOrThrow({where:{id:itemId}});
  const event=await tx.workforceEvent.create({data:{itemId,actor,message,snapshot:JSON.stringify({ ...taskSnapshot(item), accountReviewCommitment })}});
  if(!notify)return event;
  const subscriptions=await tx.workforceSlackSubscription.findMany({where:{scope:item.scope,enabled:true}});
  for (const sub of subscriptions) {
    const thread=await tx.workforceSlackThread.upsert({where:{subscriptionId_itemId:{subscriptionId:sub.id,itemId}},create:{subscriptionId:sub.id,itemId},update:{}});
    await tx.workforceSlackDelivery.create({data:{eventId:event.id,threadId:thread.id}});
  }
  return event;
}
