import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('server-only',()=>({}));
vi.mock('@/lib/slack/agents',()=>({answerSlackMessage:vi.fn().mockResolvedValue('Recorded task answer <@here>')}));
import { prisma } from '@/lib/db';
import { answerSlackMessage } from '@/lib/slack/agents';
import { processSlackEvent } from '@/lib/slack/process-event';
import { DeferredJobError } from '@/lib/jobs';

describe.skipIf(process.env.WORKFORCE_DB_TEST!=='1')('durable incoming Slack replies',()=>{
 const ids:string[]=[];let id:string;
 beforeEach(async()=>{vi.stubEnv('SLACK_BOT_TOKEN','test-only');vi.mocked(answerSlackMessage).mockReset().mockResolvedValue('Recorded task answer <@here>');id=`reply-test-${crypto.randomUUID()}`;ids.push(id);await prisma.slackEvent.create({data:{eventId:id,channelId:'DTEST',channelType:'im',userId:'UTEST',threadTs:'100.1',messageTs:'101.1',text:'status'}});});
 afterEach(()=>{vi.restoreAllMocks();vi.unstubAllEnvs();});
 afterAll(async()=>{await prisma.slackEvent.deleteMany({where:{eventId:{in:ids}}});await prisma.$disconnect();});
 it('claims concurrent events once and persists the delivered reply timestamp',async()=>{
  const network=vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response(JSON.stringify({ok:true,ts:'200.1'})));
  await Promise.all([processSlackEvent(id),processSlackEvent(id)]);await processSlackEvent(id);
  expect(answerSlackMessage).toHaveBeenCalledTimes(1);expect(network).toHaveBeenCalledTimes(1);
  const row=await prisma.slackEvent.findUniqueOrThrow({where:{eventId:id}});expect(row.status).toBe('sent');expect(row.replyTs).toBe('200.1');
  expect(JSON.parse(String(network.mock.calls[0][1]?.body)).text).toContain('&lt;@here&gt;');
 });
 it('holds uncertain delivery without regenerating or posting another reply',async()=>{
  const network=vi.spyOn(globalThis,'fetch').mockRejectedValue(Error('network timeout'));
  expect((await processSlackEvent(id)).status).toBe('uncertain');await processSlackEvent(id);
  expect(answerSlackMessage).toHaveBeenCalledTimes(1);expect(network).toHaveBeenCalledTimes(1);
 });
 it('keeps a prepared answer through rate limiting without repeating the model call',async()=>{
  const network=vi.spyOn(globalThis,'fetch').mockResolvedValueOnce(new Response('',{status:429,headers:{'Retry-After':'10'}})).mockResolvedValue(new Response(JSON.stringify({ok:true,ts:'200.1'})));
  await expect(processSlackEvent(id)).rejects.toBeInstanceOf(DeferredJobError);
  expect((await prisma.slackEvent.findUniqueOrThrow({where:{eventId:id}})).status).toBe('ready');
  await processSlackEvent(id);expect(answerSlackMessage).toHaveBeenCalledTimes(1);expect(network).toHaveBeenCalledTimes(2);
 });
 it('does not blindly resend after a worker crashes during transmission',async()=>{
  await prisma.slackEvent.update({where:{eventId:id},data:{status:'sending',responseLeaseUntil:new Date(Date.now()-1000)}});
  const network=vi.spyOn(globalThis,'fetch');await processSlackEvent(id);
  expect((await prisma.slackEvent.findUniqueOrThrow({where:{eventId:id}})).status).toBe('uncertain');expect(network).not.toHaveBeenCalled();expect(answerSlackMessage).not.toHaveBeenCalled();
 });
});
