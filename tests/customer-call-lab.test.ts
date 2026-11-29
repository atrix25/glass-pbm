import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '@/lib/db';
import { customerTestSnapshot, launchCustomerTest, reviewCustomerTest, setCustomerTestState, tickCustomerTest } from '@/lib/simulation/customer-lab';
import { deliveredDialogue, conversationFacts, conversationPromptHashes, type ConversationProvider } from '@/lib/simulation/conversations';
import { dataOf, environmentId } from '@/lib/simulation/store';
import type { Conversation } from '@/lib/simulation/domain';
const thought=<T>(value:T)=>({value,brain:'model' as const,model:'injected-test-model',usage:{inputTokens:10,outputTokens:5,costMillicents:2},elapsedMs:5});
const config={caseId:'eligibility',style:'curious',seed:1,variant:'standard-v1'};
describe('customer agent isolation',()=>{
 it('strips withheld drafts and all internal transcript metadata',()=>{
  expect(deliveredDialogue([{role:'agent',text:'Visible',at:'now',model:'model',facts:['private-fact']},{role:'agent',text:'Secret failed draft',at:'now',model:'model',withheld:true}])).toEqual([{role:'agent',text:'Visible'}]);
 });
 it('versions the service prompts independently from the customer prompt',()=>{
  const a=conversationPromptHashes(),b=conversationPromptHashes('clear-next-step-v1');expect(a.caller).toBe(b.caller);expect(a.service).not.toBe(b.service);
 });
});
describe.skipIf(process.env.SIMULATION_DB_TEST!=='1')('persisted customer calls',()=>{
 const scopes:string[]=[];let now:Date;
 beforeEach(()=>{vi.stubEnv('TENANT_SPONSOR_ID',`customer-test-${crypto.randomUUID()}`);scopes.push(environmentId());now=new Date();});
 afterEach(()=>vi.unstubAllEnvs());
 afterAll(async()=>{for(const scope of scopes)await prisma.simulationEnvironment.deleteMany({where:{id:{startsWith:scope}}});await prisma.$disconnect();});
 function provider():ConversationProvider{return {
  caller:vi.fn<ConversationProvider['caller']>(async input=>thought({message:input.messages.length?'Thank you, I understand the next step.':'My pharmacy rejected my coverage. Please investigate.',finished:input.messages.length>=4,consentRetry:false})),
  agent:vi.fn<ConversationProvider['agent']>(async input=>thought({message:input.allowedActions.includes('confirm')?'The recorded checks verify synthetic access. Do you have another question?':'I will request an enrollment investigation.',factIds:['case','access'],action:input.allowedActions.includes('confirm')?'confirm':'request_review'})),
 };}
 async function tick(p:ConversationProvider){now=new Date(now.getTime()+6000);await tickCustomerTest(now,p);}
 it('executes a two-agent conversation, retains snapshots, and independently checks persisted resolution',async()=>{
  const {id}=await launchCustomerTest(config,'Test reviewer'),p=provider();
  for(let i=0;i<5;i++)await tick(p);
  const run=(await customerTestSnapshot(id)).run!;
  expect(run.status).toBe('complete');expect(run.access).toBe(true);expect(run.delivered).toBe(2);
  expect(run.conversation.messages.map(m=>m.role)).toEqual(['caller','agent','caller','agent','caller']);
  expect(run.conversation.receipts[0]).toMatchObject({tool:'queue_internal_review',completed:false});
  expect(run.checks.every(c=>c.status==='passed')).toBe(true);
  expect(run.conversation.evaluations[0].facts?.find(f=>f.id==='access')?.text).toContain('not been independently verified');
  expect(run.conversation.evaluations[1].facts?.find(f=>f.id==='access')?.text).toContain('verify access');
  expect(run.humanReview).toBe('unreviewed');expect(run.config.execution).toBe('injected_provider');
  const callerInput=vi.mocked(p.caller).mock.calls[1][0];expect(Object.keys(callerInput)).toEqual(['persona','messages']);
  expect(callerInput.messages.every(m=>Object.keys(m).sort().join(',')==='role,text')).toBe(true);
  const serviceInput=vi.mocked(p.agent).mock.calls[0][0];expect(serviceInput).not.toHaveProperty('persona');expect(serviceInput).not.toHaveProperty('expectedAccess');
 });
 it('does not award resolution when the agent merely says it will investigate',async()=>{
  const {id}=await launchCustomerTest(config,'Test'),p=provider();
  p.agent=async()=>thought({message:'I will investigate.',factIds:['case'],action:'explain'});
  for(let i=0;i<5;i++)await tick(p);
  const run=(await customerTestSnapshot(id)).run!;expect(run.status).toBe('complete');expect(run.access).toBe(false);
  expect(run.checks.find(c=>c.label==='Expected access outcome')?.status).toBe('failed');
 });
 it('routes a general PA investigation to intake and verifies the resulting claim',async()=>{
  const {id}=await launchCustomerTest({...config,caseId:'pa_approve'},'Test'),p=provider();
  for(let i=0;i<5;i++)await tick(p);
  const run=(await customerTestSnapshot(id)).run!;
  expect(run.status).toBe('complete');
  expect(run.conversation.receipts[0]).toMatchObject({action:'request_review',tool:'queue_internal_review',workflow:'pa_intake',completed:false});
  expect(run.records.some(r=>r.kind==='pa'&&r.status==='approved')).toBe(true);
  expect(run.access).toBe(true);
  expect(run.checks.every(c=>c.status==='passed')).toBe(true);
 });
 it('exposes the retry option before consent but grants scheduling only after explicit consent',async()=>{
  const {id}=await launchCustomerTest({...config,caseId:'early_refill'},'Test'),p=provider();
  const run=(await customerTestSnapshot(id)).run!;
  const before=await conversationFacts(run.config.contactId,id);
  expect(before.facts.find(f=>f.id==='retry_option')?.text).toContain('requires explicit caller consent');
  expect(before.allowed).not.toContain('schedule_retry');
  p.caller=async()=>thought({message:'Yes, please schedule the future retry.',finished:false,consentRetry:true});
  await tick(p);
  const after=await conversationFacts(run.config.contactId,id);
  expect(after.allowed).toContain('schedule_retry');
  expect(after.facts.find(f=>f.id==='retry_option')?.text).toContain('explicitly consented');
 });
 it.each(['pa_approve','missing_enrollment','excluded','routine','early_refill'])('checks the persisted outcome for %s',async caseId=>{
  const {id}=await launchCustomerTest({...config,caseId},'Test'),p=provider();
  p.caller=async input=>thought({message:'Yes, please schedule a future retry if allowed. I understand.',finished:input.messages.length>=4,consentRetry:true});
  p.agent=async input=>thought({message:'I will use the available next step. Requests do not guarantee approval.',factIds:['case'],action:input.allowedActions.includes('confirm')?'confirm':input.allowedActions.includes('schedule_retry')?'schedule_retry':input.allowedActions.includes('request_pa')?'request_pa':caseId==='routine'?'explain':'request_review'});
  for(let i=0;i<5;i++)await tick(p);
  const run=(await customerTestSnapshot(id)).run!;
  expect(run.status).toBe('complete');expect(run.checks.every(c=>c.status==='passed')).toBe(true);
 });
 it('ends an endless contact at twelve service exchanges without claiming customer satisfaction',async()=>{
  const {id}=await launchCustomerTest(config,'Test'),p=provider();
  p.caller=async()=>thought({message:'I have another question.',finished:false,consentRetry:false});
  for(let i=0;i<24;i++)await tick(p);
  const run=(await customerTestSnapshot(id)).run!;
  expect(run.status).toBe('complete');expect(run.conversation.exchanges).toBe(12);expect(run.humanReview).toBe('unreviewed');
  await tick(p);expect((await customerTestSnapshot(id)).run!.usage.calls).toBe(24);
 });
 it('withholds invented paid claims, executes no requested tool, and labels failure',async()=>{
  const {id}=await launchCustomerTest(config,'Test'),p=provider();p.agent=async()=>thought({message:'Your claim was paid for $900.00.',factIds:['claim'],action:'request_review'});
  await tick(p);await tick(p);const run=(await customerTestSnapshot(id)).run!;
  expect(run.status).toBe('failed');expect(run.conversation.messages.at(-1)?.withheld).toBe(true);expect(run.conversation.receipts).toHaveLength(0);expect(run.access).toBe(false);
 });
 it('preserves empty transcripts and unevaluated checks when the budget is blocked',async()=>{
  const {id}=await launchCustomerTest(config,'Test'),p=provider();p.caller=async()=>({...thought({message:'',finished:false,consentRetry:false}),brain:'deterministic',budgetBlocked:true});
  await tick(p);const run=(await customerTestSnapshot(id)).run!;
  expect(run.status).toBe('waiting_budget');expect(run.conversation.messages).toHaveLength(0);expect(run.checks.every(c=>c.status==='not_evaluated')).toBe(true);
  await tick(p);expect((await customerTestSnapshot(id)).run!.usage.calls).toBe(1);
 });
 it('pauses without provider work, enforces revisions, and resumes the same transcript',async()=>{
  const {id}=await launchCustomerTest(config,'Test'),p=provider();const first=(await customerTestSnapshot(id)).run!;
  await setCustomerTestState(id,first.revision,'paused','Reviewer');await tick(p);expect(p.caller).not.toHaveBeenCalled();
  await expect(setCustomerTestState(id,first.revision,'running','Reviewer')).rejects.toThrow('changed');
  const paused=(await customerTestSnapshot(id)).run!;await setCustomerTestState(id,paused.revision,'running','Reviewer');await tick(p);expect(p.caller).toHaveBeenCalledOnce();
 });
 it('replays private scenario inputs while selecting another service version and preserves the original',async()=>{
  const {id}=await launchCustomerTest({...config,style:'frustrated',seed:23},'Test');
  const {id:replay}=await launchCustomerTest({...config,variant:'clear-next-step-v1'},'Test',id);
  const run=(await customerTestSnapshot(replay)).run!,original=(await customerTestSnapshot(id)).run!;
  expect(run.config).toMatchObject({style:'frustrated',seed:23,caseId:'eligibility',variant:'clear-next-step-v1',replayOf:id});
  expect(run.conversation.persona).toBe(original.conversation.persona);expect(run.config.promptHashes.service).not.toBe(original.config.promptHashes.service);
  await expect(launchCustomerTest(config,'Test')).rejects.toThrow('maximum two');
 });
 it('scopes saved runs and denies foreign run inspection and mutation',async()=>{
  const {id}=await launchCustomerTest(config,'Test');vi.stubEnv('TENANT_SPONSOR_ID','foreign-customer-test');
  expect((await customerTestSnapshot()).runs).toHaveLength(0);await expect(customerTestSnapshot(id)).rejects.toThrow('not found');
  await expect(reviewCustomerTest(id,0,'accurate','A sufficiently detailed review.','Foreign')).rejects.toThrow('not found');
 });
 it('ties human review to exact transcript revision and marks it stale after a later turn',async()=>{
  const {id}=await launchCustomerTest(config,'Test'),p=provider();await tick(p);await tick(p);
  let run=(await customerTestSnapshot(id)).run!;
  await expect(reviewCustomerTest(id,run.contactRevision-1,'accurate','Checked the source claim.','Reviewer')).rejects.toThrow('changed');
  await reviewCustomerTest(id,run.contactRevision,'accurate','Checked the source claim and tool receipt.','Reviewer');
  expect((await customerTestSnapshot(id)).run!.humanReview).toBe('accurate');await tick(p);
  run=(await customerTestSnapshot(id)).run!;expect(run.humanReview).toBe('stale');
 });
 it('claims a run once across concurrent workers and retains an in-flight pause',async()=>{
  const {id}=await launchCustomerTest(config,'Test');let release!:(v:ReturnType<typeof thought<{message:string;finished:boolean;consentRetry:boolean}>>)=>void;
  const p=provider();p.caller=vi.fn<ConversationProvider['caller']>(()=>new Promise(resolve=>{release=resolve;}));
  now=new Date(now.getTime()+6000);const pending=tickCustomerTest(now,p);
  for(let i=0;i<100&&!release;i++)await new Promise(r=>setTimeout(r,5));
  expect(release).toBeDefined();expect(await tickCustomerTest(now,p)).toBe(false);
  const run=(await customerTestSnapshot(id)).run!;await setCustomerTestState(id,run.revision,'paused','Reviewer');
  release(thought({message:'Please help with coverage.',finished:false,consentRetry:false}));await pending;
  expect(p.caller).toHaveBeenCalledOnce();expect((await customerTestSnapshot(id)).run!.status).toBe('paused');
 });
 it('keeps private test records out of the live environment',async()=>{
  const {id}=await launchCustomerTest(config,'Test');
  expect(await prisma.simulationRecord.count({where:{environmentId:environmentId()}})).toBe(0);
  const contact=(await customerTestSnapshot(id)).run!;expect(dataOf<Conversation>(await prisma.simulationRecord.findUniqueOrThrow({where:{id:contact.config.contactId}})).messages).toEqual([]);
 });
});
