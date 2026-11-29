import { createHash } from 'node:crypto';
import { prisma } from '@/lib/db';
import type { Prisma } from '@/generated/prisma';
import { lockScope } from './activity';

export const workforceAdmin=(userId:string)=>Boolean(userId)&&(process.env.SLACK_WORKFORCE_USER_IDS??'').split(',').map(s=>s.trim()).includes(userId);
export const workforceReader=(userId:string)=>Boolean(userId)&&(workforceAdmin(userId)||(process.env.SLACK_PBM_ALLOWED_USER_IDS??'').split(',').map(s=>s.trim()).includes(userId));
const generalAccess=(userId:string)=>Boolean(userId)&&(process.env.SLACK_ALLOWED_USER_IDS??'').split(',').map(s=>s.trim()).includes(userId);

export async function subscribeWorkforce(tx:Prisma.TransactionClient,scope:string,userId:string,channelId:string,enabled:boolean) {
  if(!workforceAdmin(userId)||!generalAccess(userId))throw Error('Workforce administrator access required.');
  if(!/^D[A-Z0-9]+$/.test(channelId))throw Error('Enable the workforce feed in your direct message with Glass.');
  return tx.workforceSlackSubscription.upsert({where:{scope_channelId_userId:{scope,channelId,userId}},create:{scope,channelId,userId,enabled},update:{enabled}});
}
export const slackText=(value:string)=>value.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
export function notificationText(snapshot: string, actor:string, message:string) {
  const s=JSON.parse(snapshot) as {id:string;title:string;owner:string;status:string;question?:string;revision:number};
  return [slackText(`Glass workforce · ${actor}`).slice(0,200),slackText(s.title).slice(0,350),slackText(`Owner: ${s.owner} · Status: ${s.status}`).slice(0,250),slackText(message).slice(0,1500),s.question?`Question for you: ${slackText(s.question).slice(0,800)}\nReply in this task thread with your answer. Replies resume work; they do not approve clinical decisions, payments or deployments.`:'Reply in this thread to ask about this task.',`https://glass-pbm-demo.fly.dev/workforce?item=${encodeURIComponent(s.id)}`].join('\n\n');
}
function clientMessageId(id:string) {
  const h=createHash('sha256').update(id).digest('hex');
  return `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-a${h.slice(17,20)}-${h.slice(20,32)}`;
}

/** Durable transactional outbox. Ambiguous sends never retry blindly. */
export async function deliverWorkforceActivity(scope:string, transport:typeof fetch=fetch, now=new Date()) {
  const delivery=await prisma.$transaction(async tx=>{
    await lockScope(tx,scope);
    await tx.workforceSlackDelivery.updateMany({where:{status:'sending',leaseUntil:{lt:now},thread:{subscription:{scope}}},data:{status:'uncertain',leaseUntil:null,error:'Sender lease expired; delivery may have succeeded. Reconcile before retrying.'}});
    // Only the first unfinished event of a thread may be sent. A failed or
    // ambiguous earlier send holds later events until an operator reconciles it.
    // Prisma stores DateTime as UTC timestamp-without-time-zone. Cast the
    // ISO bound explicitly so the database session timezone cannot shift it.
    const rows=await tx.$queryRaw<{id:string}[]>`
      SELECT d."id" FROM "WorkforceSlackDelivery" d
      JOIN "WorkforceSlackThread" t ON t."id"=d."threadId"
      JOIN "WorkforceSlackSubscription" s ON s."id"=t."subscriptionId"
      WHERE s."scope"=${scope} AND s."enabled"=true AND s."nextSendAt"<=CAST(${now.toISOString()} AS timestamp)
        AND d."status"='pending' AND d."availableAt"<=CAST(${now.toISOString()} AS timestamp)
        AND NOT EXISTS (SELECT 1 FROM "WorkforceSlackDelivery" p WHERE p."threadId"=d."threadId"
          AND p."status"<>'sent' AND (p."createdAt",p."id")<(d."createdAt",d."id"))
      ORDER BY d."createdAt",d."id" LIMIT 1`;
    if(!rows[0])return null;
    const row=await tx.workforceSlackDelivery.findUniqueOrThrow({where:{id:rows[0].id},include:{event:true,thread:{include:{subscription:true}}}});
    const sub=row.thread.subscription;
    if(!generalAccess(sub.userId)||!workforceAdmin(sub.userId)) {
      await tx.workforceSlackSubscription.update({where:{id:sub.id},data:{enabled:false}});
      return null;
    }
    await tx.workforceSlackDelivery.update({where:{id:row.id},data:{status:'sending',attempts:{increment:1},leaseUntil:new Date(now.getTime()+60000)}});
    await tx.workforceSlackSubscription.update({where:{id:sub.id},data:{nextSendAt:new Date(now.getTime()+1500)}});
    return row;
  });
  if(!delivery)return false;
  const {thread,event}=delivery;
  let accepted=false;
  try {
    const token=process.env.SLACK_BOT_TOKEN;
    if(!token) {await prisma.workforceSlackDelivery.update({where:{id:delivery.id},data:{status:'failed',leaseUntil:null,error:'Slack bot token unavailable.'}});return true;}
    const response=await transport('https://slack.com/api/chat.postMessage',{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json; charset=utf-8'},body:JSON.stringify({channel:thread.subscription.channelId,...(thread.rootTs?{thread_ts:thread.rootTs}:{}),text:notificationText(event.snapshot,event.actor,event.message),client_msg_id:clientMessageId(delivery.id),mrkdwn:false,parse:'none',unfurl_links:false,unfurl_media:false}),signal:AbortSignal.timeout(15000)});
    if(response.status===429) {
      const retry=Number(response.headers.get('Retry-After'));
      const retryAt=new Date(now.getTime()+Math.max(1,Number.isFinite(retry)?retry:60)*1000);
      await prisma.$transaction([prisma.workforceSlackDelivery.update({where:{id:delivery.id},data:{status:'pending',leaseUntil:null,availableAt:retryAt,error:'Slack rate limit; retry scheduled.'}}),prisma.workforceSlackSubscription.updateMany({where:{scope},data:{nextSendAt:retryAt}})]);
      return true;
    }
    if(!response.ok)throw Error('Slack HTTP response uncertain.');
    const result=await response.json() as {ok?:boolean;ts?:string;error?:string};
    if(!result.ok) {
      const limited=['ratelimited','rate_limited'].includes(result.error??'');
      await prisma.workforceSlackDelivery.update({where:{id:delivery.id},data:{status:limited?'pending':'failed',availableAt:new Date(now.getTime()+60000),leaseUntil:null,error:`Slack rejected message: ${(result.error??'unknown').slice(0,100)}`}});
      if(limited)await prisma.workforceSlackSubscription.updateMany({where:{scope},data:{nextSendAt:new Date(now.getTime()+60000)}});
      return true;
    }
    if(!result.ts)throw Error('Slack acceptance missing message timestamp.');
    accepted=true;
    const snapshot=JSON.parse(event.snapshot);
    await prisma.$transaction(async tx=>{
      const changed=await tx.workforceSlackDelivery.updateMany({where:{id:delivery.id,status:'sending'},data:{status:'sent',slackTs:result.ts,leaseUntil:null,error:null}});
      if(!changed.count)throw Error('Delivery lease lost after Slack acceptance.');
      await tx.workforceSlackThread.update({where:{id:thread.id},data:{rootTs:thread.rootTs??result.ts,questionRevision:snapshot.status==='needs_input'?snapshot.revision:null,questionTs:snapshot.status==='needs_input'?result.ts:null}});
    });
  } catch {
    await prisma.workforceSlackDelivery.updateMany({where:{id:delivery.id,status:'sending'},data:{status:'uncertain',leaseUntil:null,error:accepted?'Slack accepted; recording confirmation failed. Reconcile before retrying.':'Slack delivery unknown after network/API failure. Reconcile before retrying.'}});
  }
  return true;
}
