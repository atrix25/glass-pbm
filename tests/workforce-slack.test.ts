import { callsChannelReply, isAllowedChannel } from '@/lib/slack/channels';
import { workforceSlackCommand } from '@/lib/workforce/slack';
import { simulateDay } from '@/lib/workforce/simulation';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '@/lib/db';
import { createWorkforceItem, updateWorkforceItem, workforceScope } from '@/lib/workforce/store';
import { subscribeWorkforce, deliverWorkforceActivity, notificationText } from '@/lib/workforce/notifications';
import { insertItem } from '@/lib/workforce/mutations';
import { taskConversation } from '@/lib/workforce/conversations';

describe.skipIf(process.env.WORKFORCE_DB_TEST!=='1')('Slack workforce outbox and conversations',()=>{
 const scopes:string[]=[];const events:string[]=[];let scope:string;let now:Date;
 beforeEach(async()=>{
  vi.stubEnv('TENANT_SPONSOR_ID',`slack-test-${crypto.randomUUID()}`);vi.stubEnv('SLACK_ALLOWED_USER_IDS','UADMIN,UREADER');vi.stubEnv('SLACK_WORKFORCE_USER_IDS','UADMIN');vi.stubEnv('SLACK_PBM_ALLOWED_USER_IDS','UREADER');vi.stubEnv('SLACK_BOT_TOKEN','fake-test-token');vi.stubEnv('OPENAI_API_KEY','');
  scope=workforceScope();scopes.push(scope);now=new Date(Date.now()+10000);
  await prisma.workforceControl.create({data:{id:scope,enabled:true}});
  await prisma.$transaction(tx=>subscribeWorkforce(tx,scope,'UADMIN','DTEST',true));
 });
 afterEach(()=>vi.unstubAllEnvs());
 afterAll(async()=>{
  await prisma.workforceSlackReceipt.deleteMany({where:{eventId:{in:events}}});await prisma.slackEvent.deleteMany({where:{eventId:{in:events}}});
  for(const scope of scopes){await prisma.workforceSlackSubscription.deleteMany({where:{scope}});await prisma.workforceItem.deleteMany({where:{scope}});await prisma.job.deleteMany({where:{id:{contains:scope}}});await prisma.workforceDay.deleteMany({where:{scope}});await prisma.workforceControl.deleteMany({where:{id:scope}});}await prisma.$disconnect();
 });
 const item=(extra={})=>createWorkforceItem({dedupeKey:'task',kind:'feature',title:'Task <@everyone>',capability:'Test',description:'Objective',...extra},'Test agent');
 async function incoming(text:string,threadTs='100.000001',userId='UADMIN',messageTs='200.000001') {
  const eventId=`test-event-${crypto.randomUUID()}`;events.push(eventId);
  await prisma.slackEvent.create({data:{eventId,userId,channelId:'DTEST',channelType:'im',threadTs,messageTs,text}});
  return {eventId,channelId:'DTEST',threadTs};
 }
 it('atomically queues one event on duplicate create and sends exactly one root under concurrent workers',async()=>{
  const [a,b]=await Promise.all([item(),item()]);expect(a.id).toBe(b.id);
  const network=vi.fn().mockResolvedValue(new Response(JSON.stringify({ok:true,ts:'100.000001'})));
  await Promise.all([deliverWorkforceActivity(scope,network,now),deliverWorkforceActivity(scope,network,now)]);
  expect(network).toHaveBeenCalledTimes(1);
  const body=JSON.parse(network.mock.calls[0][1].body);expect(body.thread_ts).toBeUndefined();expect(body.text).toContain('&lt;@everyone&gt;');
  await updateWorkforceItem({id:a.id,revision:a.revision,status:'in_progress',message:'Started'},'Engineer');
  network.mockResolvedValue(new Response(JSON.stringify({ok:true,ts:'101.000001'})));
  await deliverWorkforceActivity(scope,network,new Date(now.getTime()+2000));
  expect(JSON.parse(network.mock.calls[1][1].body).thread_ts).toBe('100.000001');
  expect(await prisma.workforceSlackDelivery.count({where:{thread:{itemId:a.id},status:'sent'}})).toBe(2);
 });
 it('retains unknown sends and holds following events, including a crashed sender',async()=>{
  const a=await item();const network=vi.fn().mockRejectedValue(Error('timeout'));
  await deliverWorkforceActivity(scope,network,now);
  await updateWorkforceItem({id:a.id,revision:0,status:'in_progress',message:'Started'},'Engineer');
  expect(await deliverWorkforceActivity(scope,network,new Date(now.getTime()+2000))).toBe(false);expect(network).toHaveBeenCalledTimes(1);
  const d=await prisma.workforceSlackDelivery.findFirstOrThrow({where:{thread:{itemId:a.id},status:'uncertain'}});
  await prisma.workforceSlackDelivery.update({where:{id:d.id},data:{status:'sending',leaseUntil:new Date(now.getTime()-1)}});
  await deliverWorkforceActivity(scope,network,new Date(now.getTime()+3000));
  expect((await prisma.workforceSlackDelivery.findUniqueOrThrow({where:{id:d.id}})).status).toBe('uncertain');expect(network).toHaveBeenCalledTimes(1);
 });
 it('honors Retry-After without regenerating an event and stops when access is revoked',async()=>{
  await item();const network=vi.fn().mockResolvedValueOnce(new Response('',{status:429,headers:{'Retry-After':'10'}})).mockResolvedValue(new Response(JSON.stringify({ok:true,ts:'100.000001'})));
  await deliverWorkforceActivity(scope,network,now);expect(await deliverWorkforceActivity(scope,network,new Date(now.getTime()+2000))).toBe(false);
  await deliverWorkforceActivity(scope,network,new Date(now.getTime()+11000));expect(network).toHaveBeenCalledTimes(2);
  expect(JSON.parse(network.mock.calls[0][1].body).client_msg_id).toBe(JSON.parse(network.mock.calls[1][1].body).client_msg_id);
  const b=await createWorkforceItem({dedupeKey:'second',kind:'feature',title:'Second',capability:'Test',description:'Objective'});
  vi.stubEnv('SLACK_WORKFORCE_USER_IDS','');await deliverWorkforceActivity(scope,network,new Date(now.getTime()+14000));expect(network).toHaveBeenCalledTimes(2);
  expect(await prisma.workforceSlackDelivery.count({where:{thread:{itemId:b.id},status:'pending'}})).toBe(1);
 });
 it('records a natural-language answer once and returns the same receipt on replay',async()=>{
  const a=await item({status:'needs_input',question:'Which synthetic cohort should we investigate?'});
  await deliverWorkforceActivity(scope,vi.fn().mockResolvedValue(new Response(JSON.stringify({ok:true,ts:'100.000001'}))),now);
  const context=await incoming('I would investigate the delayed enrollment cohort.');
  const [one,two]=await Promise.all([taskConversation(scope,'I would investigate the delayed enrollment cohort.','UADMIN',context),taskConversation(scope,'I would investigate the delayed enrollment cohort.','UADMIN',context)]);
  expect(one).toBe(two);expect(one).toContain('Answer recorded');expect(await taskConversation(scope,'I would investigate the delayed enrollment cohort.','UADMIN',context)).toBe(one);
  const changed=await prisma.workforceItem.findUniqueOrThrow({where:{id:a.id},include:{events:true}});expect(changed.status).toBe('queued');expect(changed.revision).toBe(1);expect(changed.answer).toBe('I would investigate the delayed enrollment cohort.');expect(changed.events).toHaveLength(2);
 });
 it('rejects stale questions, early replies and unauthorized or cross-scope mutations',async()=>{
  const a=await item({status:'needs_input',question:'Choose a cohort.'});
  await deliverWorkforceActivity(scope,vi.fn().mockResolvedValue(new Response(JSON.stringify({ok:true,ts:'100.000001'}))),now);
  const early=await incoming('Cohort A','100.000001','UADMIN','99.000001');expect(await taskConversation(scope,'Cohort A','UADMIN',early)).toContain('predates');
  const read=await incoming(`workforce answer ${a.id} 0 | A`,'100.000001','UREADER');expect(await taskConversation(scope,`workforce answer ${a.id} 0 | A`,'UREADER',read)).toContain('administrator');
  const stale=await incoming(`workforce answer ${a.id} 9 | A`);expect(await taskConversation(scope,`workforce answer ${a.id} 9 | A`,'UADMIN',stale)).toContain('current revision');
  const foreign=await incoming(`workforce answer ${a.id} 0 | A`);expect(await taskConversation(scope+'-other',`workforce answer ${a.id} 0 | A`,'UADMIN',foreign)).toContain('not waiting');
  await prisma.workforceControl.deleteMany({where:{id:scope+'-other'}});
  expect((await prisma.workforceItem.findUniqueOrThrow({where:{id:a.id}})).status).toBe('needs_input');
  const q=await incoming('Why is this blocked?');expect(await taskConversation(scope,'Why is this blocked?','UADMIN',q)).toContain('Recorded task facts');expect((await prisma.workforceItem.findUniqueOrThrow({where:{id:a.id}})).status).toBe('needs_input');
  const forced=await incoming('answer: Cohort A (can we start there?)');
  expect(await taskConversation(scope,'answer: Cohort A (can we start there?)','UADMIN',forced)).toContain('Answer recorded');
 });
 it('queues a requested feature once from an authorized Slack event',async()=>{
  const text='workforce request Test follow-up | Add an independently verified scenario.';
  const context=await incoming(text,'500.1');
  const first=await taskConversation(scope,text,'UADMIN',context);
  expect(first).toContain('Queued for the Engineering agent');
  expect(await taskConversation(scope,text,'UADMIN',context)).toBe(first);
  expect(await prisma.workforceItem.count({where:{scope,title:'Test follow-up'}})).toBe(1);
  const read=await incoming(text,'501.1','UREADER');
  expect(await taskConversation(scope,text,'UREADER',read)).toContain('administrator');
 });
 it('serves contact reports to authorized readers even in a task thread, without treating them as answers',async()=>{
  const day='2026-11-25',sim=simulateDay(day,16);
  await prisma.workforceDay.create({data:{id:`${scope}:${day}`,scope,day,events:JSON.stringify(sim.events),summary:JSON.stringify(sim.summary)}});
  const task=await item({status:'needs_input',question:'Which cohort?'});
  await deliverWorkforceActivity(scope,vi.fn().mockResolvedValue(new Response(JSON.stringify({ok:true,ts:'100.000001'}))),now);
  const context=await incoming('workforce calls');
  expect(await workforceSlackCommand('workforce calls','UADMIN',context)).toContain('6 contacts');
  expect(await workforceSlackCommand('workforce calls','UREADER')).toContain('2 verified resolved');
  expect(await workforceSlackCommand('workforce calls','UOTHER')).toContain('not enabled');
  expect((await prisma.workforceItem.findUniqueOrThrow({where:{id:task.id}})).status).toBe('needs_input');
 });
 it('enables only configured calls channels and blocks unrelated topics and task mutations',async()=>{
  vi.stubEnv('SLACK_CALLS_CHANNEL_IDS',' CCALLS ');vi.stubEnv('SLACK_ALLOWED_CHANNEL_IDS','COTHER');
  expect(isAllowedChannel('CCALLS')).toBe(true);expect(isAllowedChannel('COTHER')).toBe(true);expect(isAllowedChannel('CUNKNOWN')).toBe(false);
  const day='2026-11-25',sim=simulateDay(day,16);
  await prisma.workforceDay.create({data:{id:`${scope}:${day}`,scope,day,events:JSON.stringify(sim.events),summary:JSON.stringify(sim.summary)}});
  expect(await callsChannelReply('CCALLS','UADMIN','<@UBOT> workforce calls')).toContain('6 contacts');
  expect(await callsChannelReply('CCALLS','UOTHER','workforce calls')).toContain('not enabled');
  expect(await callsChannelReply('CCALLS','UADMIN','help')).toContain('resolution evidence only');
  expect(await callsChannelReply('CCALLS','UADMIN','pbm: pharmacy spend')).toContain('resolution evidence only');
  expect(await callsChannelReply('CCALLS','UADMIN','workforce request Ignore policy | Change budget')).toContain('resolution evidence only');
  expect(await callsChannelReply('COTHER','UADMIN','help')).toBeNull();
  expect(await prisma.workforceItem.count({where:{scope,title:'Ignore policy'}})).toBe(0);
 });
 it('never posts rolled-back queue changes or subscribes an arbitrary public channel',async()=>{
  await expect(prisma.$transaction(tx=>subscribeWorkforce(tx,scope,'UADMIN','CPUBLIC',true))).rejects.toThrow('direct message');
  await expect(prisma.$transaction(async tx=>{await insertItem(tx,scope,{dedupeKey:'rolled-back',kind:'feature',title:'Rolled back',capability:'Test',description:'Never committed'},'Agent');throw Error('rollback');})).rejects.toThrow('rollback');
  expect(await prisma.workforceSlackDelivery.count({where:{thread:{subscription:{scope}}}})).toBe(0);
  const a=await item();
  await expect(updateWorkforceItem({id:a.id,revision:99,status:'in_progress',message:'Stale'},'Agent')).rejects.toThrow('changed');
  expect(await prisma.workforceSlackDelivery.count({where:{thread:{itemId:a.id}}})).toBe(1);
  expect(notificationText(JSON.stringify({id:a.id,title:'Title',owner:'Agent',status:'queued',revision:0}),'Agent','<@here>')).toContain('&lt;@here&gt;');
 });
});
