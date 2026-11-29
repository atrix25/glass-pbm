import {adjudicate} from '@/lib/engine/adjudicate';
import {beforeEach,afterEach,afterAll,describe,it,expect,vi} from 'vitest';
import {prisma} from '@/lib/db';
import {workforceScope} from '@/lib/workforce/scope';
import {simulateDay} from '@/lib/workforce/simulation';
import {serviceSource} from '@/lib/workforce/service-facts';
import {startServiceForContact,runServiceTurn,runServiceFollowup} from '@/lib/workforce/service-runtime';
import {validateServiceText,type ServiceAgent} from '@/lib/agents/member-service/synthetic';
import {contactsForDay} from '@/lib/workforce/calls';
const thought=<T>(value:T)=>({value,brain:'model' as const,model:'test-double',usage:{inputTokens:10,outputTokens:10,costMillicents:1},elapsedMs:1,reservationId:'test-only'});
const allowance=async()=>({remainingMicros:20000000,pauseReason:null});
describe('synthetic service evidence',()=>{
 it('reproduces the refill-too-soon fixture and derives the date from the engine',()=>{
  const sim=simulateDay('2026-11-25',16),call=sim.events.find(e=>e.kind==='member_call'&&e.data.scenario==='refill_early')!;
  const source=serviceSource('2026-11-25',sim.events,call.id,1);
  expect(source.eligibleDay).toBe('2026-12-13');expect(source.accessVerified).toBe(false);
  expect(()=>serviceSource('2026-11-25',sim.events,call.id,2)).toThrow('version');
  const claim=sim.events.find(e=>e.id===call.data.claimEventId)!;claim.data.checksPassed=false;
  expect(()=>serviceSource('2026-11-25',sim.events,call.id,1)).toThrow('evidence');
 });
 it('withholds unsupported citations, dates, prices and resolution claims',()=>{
  const facts=[{id:'claim',text:'Rejected 79; eligible 2026-12-13'}];
  expect(validateServiceText({message:'Your claim was paid on 2026-12-12 for $5.',factIds:['foreign']},facts,{}).length).toBe(4);
  expect(validateServiceText({message:'The recorded eligible date is 2026-12-13.',factIds:['claim']},facts,{})).toEqual([]);
 });
});
describe.skipIf(process.env.WORKFORCE_DB_TEST!=='1')('durable AI service integration',()=>{
 const scopes:string[]=[];let scope:string,contactId:string;
 beforeEach(async()=>{
  vi.stubEnv('TENANT_SPONSOR_ID',`service-test-${crypto.randomUUID()}`);scope=workforceScope();scopes.push(scope);
  await prisma.workforceControl.create({data:{id:scope,enabled:true}});
  const day='2026-01-01',sim=simulateDay(day,16);contactId=sim.events.find(e=>e.kind==='member_call'&&e.data.scenario==='refill_early')!.id;
  await prisma.workforceDay.create({data:{id:`${scope}:${day}`,scope,day,events:JSON.stringify(sim.events),summary:JSON.stringify(sim.summary)}});
 });
 afterEach(()=>vi.unstubAllEnvs());
 afterAll(async()=>{for(const scope of scopes){await prisma.workforceItem.deleteMany({where:{scope}});await prisma.workforceDay.deleteMany({where:{scope}});await prisma.job.deleteMany({where:{id:{contains:scope}}});await prisma.workforceControl.deleteMany({where:{id:scope}});}await prisma.$disconnect();});
 function agent():ServiceAgent{return {
  plan:vi.fn(async input=>thought({action:input.allowedActions.includes('schedule_retry')?'schedule_retry' as const:'explain' as const,reason:'Read the evidence and honor the scripted member consent.',factIds:['claim']})),
  reply:vi.fn(async input=>thought({message:input.receipt.tool==='schedule_synthetic_retry'?`The synthetic retry is scheduled for ${input.receipt.eligibleDay}. Access is still pending.`:'Your refill was rejected as too soon. I checked the recorded policy. Can you wait until the eligible date or do you need review?',factIds:['claim']}))
 };}
 it('records two model replies with tool receipts and verifies a due retry exactly once',async()=>{
  const [session,duplicate]=await Promise.all([startServiceForContact(contactId),startServiceForContact(contactId)]);expect(session.id).toBe(duplicate.id);
  const ai=agent();await runServiceTurn(session.id,0,ai,allowance);await runServiceTurn(session.id,1,ai,allowance);
  await runServiceTurn(session.id,0,ai,allowance);expect(ai.plan).toHaveBeenCalledTimes(2);
  const row=await prisma.workforceServiceSession.findUniqueOrThrow({where:{id:session.id}});
  expect(row.status).toBe('answered');expect(row.outcome).toBe('retry_scheduled');expect(JSON.parse(row.transcript).map((m:{role:string})=>m.role)).toEqual(['member','agent','member','agent']);expect(JSON.parse(row.runs)).toHaveLength(4);
  expect(await prisma.job.count({where:{id:`workforce-service-followup:${session.id}`}})).toBe(1);
  const [a,b]=await Promise.all([runServiceFollowup(session.id),runServiceFollowup(session.id)]);expect([a,b].filter(x=>'verified' in x&&x.verified)).toHaveLength(1);
  const contact=(await contactsForDay(scope,'2026-01-01')).find(c=>c.id===contactId)!;
  expect(contact.service?.modelReplies).toBe(2);expect(contact.outcome).toBe('verified resolved');expect(contact.transcript.join('\n')).toContain('AI service agent (model)');
 });
 it('persists budget waits without inventing a response and resumes without repeating the paid plan',async()=>{
  const session=await startServiceForContact(contactId),ai=agent();
  await expect(runServiceTurn(session.id,0,ai,async()=>({remainingMicros:0,pauseReason:'Test budget pause'}))).rejects.toThrow('Test budget pause');expect(ai.plan).not.toHaveBeenCalled();
  let row=await prisma.workforceServiceSession.findUniqueOrThrow({where:{id:session.id}});expect(row.status).toBe('waiting_budget');expect(JSON.parse(row.transcript)).toHaveLength(1);
  const reply=ai.reply;ai.reply=vi.fn(async()=>({...thought({message:'Unavailable',factIds:[]}),brain:'deterministic' as const,budgetBlocked:true,fallbackReason:'Test gate'}));
  await expect(runServiceTurn(session.id,0,ai,allowance)).rejects.toThrow('Test gate');
  row=await prisma.workforceServiceSession.findUniqueOrThrow({where:{id:session.id}});expect(row.phase).toBe('reply');
  ai.reply=reply;await runServiceTurn(session.id,0,ai,allowance);expect(ai.plan).toHaveBeenCalledTimes(1);expect(ai.reply).toHaveBeenCalledTimes(1);
 });
 it('fences concurrent workers and refuses unsupported actions without manufacturing a member reply',async()=>{
  const session=await startServiceForContact(contactId),ai=agent();
  const outcomes=await Promise.allSettled([runServiceTurn(session.id,0,ai,allowance),runServiceTurn(session.id,0,ai,allowance)]);
  expect(outcomes.filter(r=>r.status==='fulfilled')).toHaveLength(1);expect(ai.plan).toHaveBeenCalledTimes(1);
  const aiBad=agent();aiBad.reply=async()=>thought({message:'Your claim was paid.',factIds:['claim']});
  await expect(runServiceTurn(session.id,1,aiBad,allowance)).rejects.toThrow('withheld');
  const row=await prisma.workforceServiceSession.findUniqueOrThrow({where:{id:session.id}});expect(row.status).toBe('failed');expect(JSON.parse(row.transcript).filter((m:{role:string})=>m.role==='agent')).toHaveLength(1);expect(JSON.parse(row.runs).at(-1).phase).toBe('reply_withheld');
 });
 it('does not post obligations or mark access verified when the pharmacy amount is wrong',async()=>{
  const session=await startServiceForContact(contactId),ai=agent();await runServiceTurn(session.id,0,ai,allowance);await runServiceTurn(session.id,1,ai,allowance);
  const result=await runServiceFollowup(session.id,ctx=>({...adjudicate(ctx),pharmacyPaidCents:9999}));expect(result.verified).toBe(false);
  const row=await prisma.workforceServiceSession.findUniqueOrThrow({where:{id:session.id}});expect(row.outcome).toBe('verification_failed');expect(JSON.parse(row.receipts).at(-1).ledger).toEqual([]);
 });
 it('refuses cross-scope reads and retries before their scheduled date',async()=>{
  const session=await startServiceForContact(contactId);vi.stubEnv('TENANT_SPONSOR_ID','foreign-test');await expect(runServiceTurn(session.id,0,agent(),allowance)).rejects.toThrow();await prisma.workforceControl.deleteMany({where:{id:workforceScope()}});vi.stubEnv('TENANT_SPONSOR_ID',scope.split(':')[0]);
  const source=JSON.parse(session.facts);source.day='2099-01-01';source.eligibleDay='2099-01-19';source.lastFillDay='2098-12-27';
  await prisma.workforceServiceSession.update({where:{id:session.id},data:{facts:JSON.stringify(source),receipts:JSON.stringify([{tool:'schedule_synthetic_retry'}])}});
  await expect(runServiceFollowup(session.id)).rejects.toThrow('not due');
 });
});
