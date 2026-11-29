import { isAllowedChannel } from './channels';
import 'server-only';
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { DeferredJobError } from '@/lib/jobs';
import { slackText } from '@/lib/workforce/notifications';
import { answerSlackMessage } from './agents';

class SlackSendError extends Error {
  constructor(message:string,readonly disposition:'rejected'|'uncertain'|'limited',readonly retrySeconds=60){super(message);}
}
async function postSlackReply(input:{channelId:string;threadTs:string;text:string;eventId:string}) {
  const token=process.env.SLACK_BOT_TOKEN;
  if(!token)throw new SlackSendError('Slack bot token is not configured.','rejected');
  let response:Response;
  try {response=await fetch('https://slack.com/api/chat.postMessage',{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json; charset=utf-8'},body:JSON.stringify({channel:input.channelId,thread_ts:input.threadTs,text:slackText(input.text),mrkdwn:false,parse:'none',unfurl_links:false,unfurl_media:false}),signal:AbortSignal.timeout(15000)});}
  catch{throw new SlackSendError('Slack reply delivery unknown after network failure. Reconcile before retrying.','uncertain');}
  if(response.status===429){const retry=Number(response.headers.get('Retry-After'));throw new SlackSendError('Slack rate limit.','limited',Number.isFinite(retry)?Math.max(1,retry):60);}
  if(!response.ok)throw new SlackSendError('Slack reply delivery unknown after HTTP failure.','uncertain');
  let body:{ok?:boolean;ts?:string;error?:string};
  try{body=await response.json();}catch{throw new SlackSendError('Slack reply confirmation could not be read.','uncertain');}
  if(!body.ok)throw new SlackSendError(`Slack rejected reply: ${(body.error??'unknown').slice(0,100)}`,['ratelimited','rate_limited'].includes(body.error??'')?'limited':'rejected');
  if(!body.ts)throw new SlackSendError('Slack reply accepted without a timestamp.','uncertain');
  return body.ts;
}

export async function processSlackEvent(eventId:string) {
  const event=await prisma.slackEvent.findUniqueOrThrow({where:{eventId}});
  if(['sent','ignored','uncertain'].includes(event.status))return {eventId,status:event.status,duplicate:true};
  if(event.status==='sending') {
    if(!event.responseLeaseUntil||event.responseLeaseUntil<new Date())await prisma.slackEvent.updateMany({where:{eventId,status:'sending'},data:{status:'uncertain',deliveryError:'Sender interrupted after transmission began. Reconcile before retrying.'}});
    return {eventId,status:'sending-or-uncertain',duplicate:true};
  }
  if(event.channelType!=='im'&&!isAllowedChannel(event.channelId)) {
    await prisma.slackEvent.update({where:{eventId},data:{status:'ignored'}});return {eventId,status:'ignored'};
  }
  const token=randomUUID(),now=new Date();
  const claimed=await prisma.slackEvent.updateMany({where:{eventId,OR:[{status:{in:['queued','ready','failed']}},{status:'processing',OR:[{responseLeaseUntil:{lt:now}},{responseLeaseUntil:null}]}]},data:{status:'processing',responseLeaseToken:token,responseLeaseUntil:new Date(now.getTime()+180000)}});
  if(!claimed.count)return {eventId,busy:true};
  let sending=false;
  try {
    const replyText=event.replyText??await answerSlackMessage({eventId,channelId:event.channelId,threadTs:event.threadTs,userId:event.userId,text:event.text});
    const prepared=await prisma.slackEvent.updateMany({where:{eventId,status:'processing',responseLeaseToken:token,responseLeaseUntil:{gt:new Date()}},data:{replyText,status:'sending'}});
    if(!prepared.count)return {eventId,busy:true};
    sending=true;
    const replyTs=await postSlackReply({channelId:event.channelId,threadTs:event.threadTs,text:replyText,eventId});
    const recorded=await prisma.slackEvent.updateMany({where:{eventId,status:'sending',responseLeaseToken:token},data:{status:'sent',replyTs,processedAt:new Date(),deliveryError:null,responseLeaseUntil:null,responseLeaseToken:null}});
    if(!recorded.count)throw new SlackSendError('Slack accepted but confirmation was not committed.','uncertain');
    const configured=Number(process.env.SLACK_THREAD_RETENTION_DAYS??'30');
    const days=Number.isFinite(configured)?Math.max(1,Math.min(365,Math.floor(configured))):30;
    await prisma.slackEvent.deleteMany({where:{status:{in:['sent','ignored']},createdAt:{lt:new Date(Date.now()-days*86400000)}}}).catch(()=>undefined);
    return {eventId,status:'sent',replyTs};
  } catch(error) {
    const disposition=error instanceof SlackSendError?error.disposition:sending?'uncertain':'rejected';
    const message=error instanceof SlackSendError?error.message:sending?'Slack confirmation unavailable; delivery may have succeeded.':'Slack response preparation failed.';
    await prisma.slackEvent.updateMany({where:{eventId,responseLeaseToken:token,status:{in:['processing','sending']}},data:{status:disposition==='uncertain'?'uncertain':disposition==='limited'?'ready':'failed',deliveryError:message,responseLeaseUntil:null,responseLeaseToken:null}});
    if(disposition==='uncertain')return {eventId,status:'uncertain'};
    if(error instanceof SlackSendError&&disposition==='limited')throw new DeferredJobError(message,new Date(Date.now()+error.retrySeconds*1000));
    throw error;
  }
}
