import { memberJourney, reviewQueue } from '@/lib/simulation/journeys';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '@/lib/db';
import { configureSimulation, dataOf, environmentId, initializeSimulation, key, lock, task, taskKey, reviewConversation } from '@/lib/simulation/store';
import { submitClaim, reverseClaim } from '@/lib/simulation/claims';
import { processBusiness } from '@/lib/simulation/business';
import { createContact, runBusinessTask, scheduleSimulation, seedSimulationDay } from '@/lib/simulation/runtime';
import { ACCESS_CALLBACK_CONFIRMATION, conversationPromptHashes, runConversation, conversationFacts, type ConversationProvider } from '@/lib/simulation/conversations';
import { DAY, MINUTE, type Conversation, type Journal } from '@/lib/simulation/domain';
import { simulationDetail, simulationEvents, simulationSnapshot } from '@/lib/simulation/queries';
const at=new Date('2026-11-27T12:00:00Z');
const thought=<T>(value:T)=>({value,brain:'model' as const,model:'injected-test-provider',usage:{inputTokens:10,outputTokens:10,costMillicents:1},elapsedMs:1});
const provider:ConversationProvider={caller:async()=>thought({message:'Please investigate my rejected prescription.',finished:false,consentRetry:false}),agent:async()=>thought({message:'I will request an internal review. Access is not yet verified.',factIds:['case','access'],action:'request_review'})};
describe.skipIf(process.env.SIMULATION_DB_TEST!=='1')('continuous synthetic business',()=>{
 let env:string;const environments:string[]=[];const scopes:string[]=[];
 beforeEach(async()=>{const sponsor=`simulation-test-${crypto.randomUUID()}`;vi.stubEnv('TENANT_SPONSOR_ID',sponsor);env=environmentId();environments.push(env);const initialized=await initializeSimulation();scopes.push(initialized.scope);});
 afterEach(()=>vi.unstubAllEnvs());
 afterAll(async()=>{await prisma.workforceItem.deleteMany({where:{scope:{in:scopes}}});await prisma.simulationEnvironment.deleteMany({where:{id:{in:environments}}});await prisma.$disconnect();});
 async function submit(scenario:Parameters<typeof submitClaim>[4],n=1,provenance:'live'|'seeded'='seeded'){
  return prisma.$transaction(async tx=>{
   const current=await lock(tx,env);
   if(provenance==='live'&&!current.enabled)await tx.simulationEnvironment.update({where:{id:env},data:{enabled:true}});
   return submitClaim(tx,env,`test:${scenario}:${n}`,n,scenario,at,provenance);
  });
 }
 async function drain(until:Date,max=1000){for(let i=0;i<max;i++)if(!await runBusinessTask(until,env))return;throw Error('Task drain exceeded bound.');}
 async function advanceClock(until:Date){
  for(let i=0;i<1000;i++){
   const next=await prisma.simulationTask.findFirst({where:{environmentId:env,lane:'business',status:'pending',dueAt:{lte:until}},orderBy:{dueAt:'asc'}});
   if(!next)return;
   await runBusinessTask(next.dueAt,env);
  }
  throw Error('Clock advance exceeded bound.');
 }
 it('assembles member evidence through shared invoices without importing other member claims',async()=>{
  const claim=await submit('routine',1),other=await submit('routine',11);
  await drain(new Date(at.getTime()+70*DAY));
  const journey=await memberJourney(claim.memberId!);
  expect(journey).not.toBeNull();
  expect(journey!.rows.some(r=>r.id===claim.id)).toBe(true);
  expect(journey!.rows.some(r=>r.id===other.id)).toBe(false);
  expect(journey!.rows.some(r=>r.kind==='invoice')).toBe(true);
  expect(journey!.rows.some(r=>r.kind==='remittance')).toBe(true);
  expect(journey!.rows.some(r=>r.kind==='report')).toBe(true);
  expect(journey!.events.length).toBeGreaterThan(0);
  expect(await memberJourney('not-in-this-environment')).toBeNull();
 });
 it('keeps review queue evidence scoped and links current case state',async()=>{
  const claim=await submit('eligibility');
  await prisma.$transaction(tx=>createContact(tx,claim,'review-queue',at));
  const queue=await reviewQueue();
  expect(queue.rows).toHaveLength(1);
  expect(queue.rows[0].signals.state).toBe('not_ready');
  expect(queue.rows[0].caseStatus).toBe('open');
  await expect(reviewQueue('foreign-cursor')).rejects.toThrow('Invalid review cursor');
 });
 it('schedules each minute exactly once across concurrent workers and pauses only new arrivals',async()=>{
  await configureSimulation({enabled:true,claimsPerMinute:2,contactsPerMinute:1},at);
  await Promise.all([scheduleSimulation(at,env),scheduleSimulation(at,env)]);
  expect(await prisma.simulationRecord.count({where:{environmentId:env,kind:'claim'}})).toBe(2);
  expect(await prisma.simulationRecord.count({where:{environmentId:env,kind:'conversation'}})).toBe(1);
  await scheduleSimulation(new Date(at.getTime()+2*MINUTE),env);
  expect(await prisma.simulationRecord.count({where:{environmentId:env,kind:'claim'}})).toBe(6);
  await configureSimulation({enabled:false},new Date(at.getTime()+3*MINUTE));
  expect(await scheduleSimulation(new Date(at.getTime()+4*MINUTE),env)).toEqual({minutes:0});
  await drain(new Date(at.getTime()+120*MINUTE));
  expect(await prisma.simulationTask.count({where:{environmentId:env,lane:'business',status:'done'}})).toBeGreaterThan(0);
 });
 it('links a repeat contact to the existing case without duplicating it',async()=>{
  const start=new Date(Math.ceil(at.getTime()/MINUTE/7)*7*MINUTE- MINUTE);
  await configureSimulation({enabled:true,claimsPerMinute:1,contactsPerMinute:1},start);
  await scheduleSimulation(start,env);await scheduleSimulation(new Date(start.getTime()+MINUTE),env);
  const contacts=await prisma.simulationRecord.findMany({where:{environmentId:env,kind:'conversation'}});
  expect(contacts).toHaveLength(2);expect(contacts[0].parentId).toBe(contacts[1].parentId);
  const issue=await prisma.simulationRecord.findUniqueOrThrow({where:{id:contacts[0].parentId!}});expect(dataOf<{contacts:number}>(issue).contacts).toBe(2);
 });
 it('lets AI request investigation, persists the correction/retry, and independently verifies access',async()=>{
  const claim=await submit('eligibility',1,'live');
  const contact=await prisma.$transaction(tx=>createContact(tx,claim,'contact-test',at));
  await runConversation(at,env,provider);await runConversation(new Date(at.getTime()+5000),env,provider);
  let detail=await simulationDetail(contact.id);expect((detail!.data as unknown as Conversation).receipts[0].tool).toBe('queue_internal_review');
  await drain(new Date(at.getTime()+65*MINUTE));
  const retry=await prisma.simulationRecord.findFirstOrThrow({where:{environmentId:env,kind:'claim',parentId:claim.id}});
  expect(retry.status).toBe('adjudicated_payable');
  await drain(new Date(at.getTime()+100*MINUTE));
  const issue=await prisma.simulationRecord.findUniqueOrThrow({where:{id:key(env,`case:${claim.id}`)}});
  expect(issue.status).toBe('resolved');expect(dataOf<{resolvedClaimId:string}>(issue).resolvedClaimId).toBe(retry.id);
  const facts=await conversationFacts(contact.id,env);expect(facts.verified).toBe(true);
  detail=await simulationDetail(retry.id);expect(detail?.children.some(c=>c.kind==='journal')).toBe(true);
 });
 async function startAccessFollowup() {
  const claim=await submit('eligibility',1,'live');
  const source=await prisma.$transaction(tx=>createContact(tx,claim,'source-contact',at));
  await runConversation(at,env,provider);
  await runConversation(new Date(at.getTime()+5_000),env,provider);
  const callbackAt=new Date(at.getTime()+100*MINUTE);
  await advanceClock(callbackAt);
  const issue=await prisma.simulationRecord.findUniqueOrThrow({where:{id:source.parentId!}});
  const verifiedClaimId=dataOf<{resolvedClaimId:string}>(issue).resolvedClaimId;
  const callback=await prisma.simulationRecord.findUniqueOrThrow({where:{id:key(env,`access-callback:${issue.id}:${verifiedClaimId}`)}});
  return {source,callback,callbackAt,issue,verifiedClaimId};
 }
 it('creates one verified update while the original contact is active and preserves its transcript',async()=>{
  const {source,callback,callbackAt,issue,verifiedClaimId}=await startAccessFollowup();
  const original=await prisma.simulationRecord.findUniqueOrThrow({where:{id:source.id}});
  expect(original.status).toBe('active');
  expect(dataOf<Conversation>(callback).accessCallback).toEqual({sourceContactId:source.id,verifiedClaimId});
  // Simulate delivery of a second callback task left by an earlier release.
  const sourceClaim=await prisma.simulationRecord.findUniqueOrThrow({where:{id:dataOf<Conversation>(source).claimId}});
  const repeat=await prisma.$transaction(tx=>createContact(tx,sourceClaim,'repeat-after-verification',new Date(callbackAt.getTime()+MINUTE)));
  await prisma.$transaction(tx=>task(tx,repeat,'callback',callbackAt,'business',verifiedClaimId));
  await advanceClock(callbackAt);
  expect(await prisma.simulationRecord.count({where:{environmentId:env,parentId:issue.id,kind:'conversation'}})).toBe(3);
  const finishing:ConversationProvider={...provider,caller:async()=>thought({message:'Thanks. I am ending this contact.',finished:true,consentRetry:false})};
  await runConversation(callbackAt,env,finishing);
  const originalComplete=await prisma.simulationRecord.findUniqueOrThrow({where:{id:source.id}});
  const confirm=vi.fn(async({accessCallback,allowedActions,facts}:Parameters<ConversationProvider['agent']>[0])=>{
   expect(accessCallback).toBe(true);
   expect(allowedActions).toEqual(['confirm']);
   expect(facts.find(f=>f.id==='access')?.text).toContain('verify access');
   return thought({message:ACCESS_CALLBACK_CONFIRMATION,factIds:['access'],action:'confirm' as const});
  });
  const caller=vi.fn(provider.caller);
  await runConversation(new Date(callbackAt.getTime()+5_000),env,{caller,agent:confirm});
  expect(confirm).toHaveBeenCalledOnce();
  expect(caller).not.toHaveBeenCalled();
  const completed=await prisma.simulationRecord.findUniqueOrThrow({where:{id:callback.id}});
  const update=dataOf<Conversation>(completed);
  expect(completed.status).toBe('contact_complete');
  expect(update.messages).toHaveLength(1);
  expect(update.messages[0].withheld).toBe(false);
  expect(update.receipts).toMatchObject([{action:'confirm',caseId:issue.id,accessVerified:true}]);
  expect(update.runs).toMatchObject([{execution:'injected_provider',outputTokens:10,promptHashes:conversationPromptHashes(undefined,true)}]);
  expect(update.runs[0].promptHashes?.service).not.toBe(conversationPromptHashes().service);
  expect(await prisma.simulationRecord.findUniqueOrThrow({where:{id:source.id}})).toEqual(originalComplete);
 });
 it('withholds an outbound confirmation that does not state and cite the verified outcome',async()=>{
  const {callback,callbackAt}=await startAccessFollowup();
  const caller=async()=>thought({message:'I need to go.',finished:true,consentRetry:false});
  await runConversation(callbackAt,env,{...provider,caller});
  const agent=async()=>thought({message:'I cannot confirm whether the prescription was filled.',factIds:['case'],action:'confirm' as const});
  await runConversation(new Date(callbackAt.getTime()+5_000),env,{caller,agent});
  const updated=await prisma.simulationRecord.findUniqueOrThrow({where:{id:callback.id}});
  const data=dataOf<Conversation>(updated);
  expect(updated.status).toBe('response_withheld');
  expect(data.messages).toMatchObject([{role:'agent',withheld:true}]);
  expect(data.receipts).toEqual([]);
  expect(data.evaluations[0].guardrails).toEqual(['Callback must communicate and cite the verified prescription outcome.']);
 });
 it.each(['before','during'] as const)('skips delivery when the verified claim reverses %s callback generation',async timing=>{
  const {callback,callbackAt,issue,verifiedClaimId}=await startAccessFollowup();
  const finishing:ConversationProvider={...provider,caller:async()=>thought({message:'I need to go.',finished:true,consentRetry:false})};
  await runConversation(callbackAt,env,finishing);
  const deliveryAt=new Date(callbackAt.getTime()+5_000);
  async function reverseAccess() {
   await prisma.$transaction(async tx=>{
    await lock(tx,env);
    const claim=await tx.simulationRecord.findUniqueOrThrow({where:{id:verifiedClaimId}});
    await reverseClaim(tx,claim,deliveryAt);
   });
  }
  if(timing==='before')await reverseAccess();
  const agent=vi.fn(async()=>{
   await reverseAccess();
   return thought({message:ACCESS_CALLBACK_CONFIRMATION,factIds:['access'],action:'confirm' as const});
  });
  await runConversation(deliveryAt,env,{caller:provider.caller,agent});
  const updated=await prisma.simulationRecord.findUniqueOrThrow({where:{id:callback.id}});
  expect(updated.status).toBe('callback_obsolete');
  const data=dataOf<Conversation>(updated);
  expect(data.messages).toEqual([]);
  expect(data.receipts).toEqual([]);
  const calls=timing==='before'?0:1;
  expect(agent).toHaveBeenCalledTimes(calls);
  expect(data.runs).toHaveLength(calls);
  expect((await prisma.simulationRecord.findUniqueOrThrow({where:{id:issue.id}})).status).toBe('open');
 });
 it('records when the caller ends the contact before any service reply and leaves the case open',async()=>{
  const claim=await submit('missing_enrollment',1,'live');
  const contact=await prisma.$transaction(tx=>createContact(tx,claim,'abandoned-contact',at));
  const agent=vi.fn(provider.agent);
  const caller=async()=>thought({message:'I have to go before we can discuss the rejection.',finished:true,consentRetry:false});
  await runConversation(at,env,{caller,agent});
  expect(await runConversation(new Date(at.getTime()+MINUTE),env,{caller,agent})).toBe(false);
  expect(agent).not.toHaveBeenCalled();
  const persisted=await prisma.simulationRecord.findUniqueOrThrow({where:{id:contact.id}});
  expect(persisted.status).toBe('contact_complete');
  expect(dataOf<Conversation>(persisted)).toMatchObject({completionReason:'customer_ended',exchanges:0,receipts:[]});
  expect(await prisma.simulationEvent.count({where:{entityId:contact.id,kind:'contact_abandoned'}})).toBe(1);
  expect((await prisma.simulationRecord.findUniqueOrThrow({where:{id:contact.parentId!}})).status).toBe('open');
 });
 it('retains budget waits while claims keep arriving and hides oracle labels from service facts',async()=>{
  const claim=await submit('pa_approve',1,'live'),contact=await prisma.$transaction(tx=>createContact(tx,claim,'budget-contact',at));
  const blocked:ConversationProvider={...provider,caller:async()=>({...thought({message:'',finished:false,consentRetry:false}),brain:'deterministic',budgetBlocked:true})};
  await runConversation(at,env,blocked);
  expect((await simulationDetail(contact.id))!.status).toBe('waiting_budget');
  await configureSimulation({enabled:true,claimsPerMinute:1,contactsPerMinute:1},at);await scheduleSimulation(at,env);
  expect(await prisma.simulationRecord.count({where:{environmentId:env,kind:'claim'}})).toBe(2);
  await drain(new Date(at.getTime()+30*MINUTE));
  expect(JSON.stringify((await conversationFacts(contact.id,env)).facts)).not.toContain('expectedApproval');
 });
 it('preserves verified access when delayed reviews and PA tasks arrive, but permits review after reversal',async()=>{
  const claim=await submit('pa_approve',1,'live');
  const contact=await prisma.$transaction(tx=>createContact(tx,claim,'late-review',at));
  const later=new Date(at.getTime()+3*DAY);
  await advanceClock(later);
  const facts=await conversationFacts(contact.id,env);
  expect(facts.verified).toBe(true);
  expect(facts.allowed).toEqual(['explain','ask','confirm']);
  const original=await prisma.simulationRecord.findUniqueOrThrow({where:{id:facts.issue.id}});
  const pa=await prisma.simulationRecord.findFirstOrThrow({where:{environmentId:env,kind:'pa',parentId:original.id}});
  const claimsBefore=await prisma.simulationRecord.count({where:{environmentId:env,kind:'claim'}});
  for(const action of ['eligibility_review','pa_intake','followup_retry','pa_decide','appeal_intake','appeal_decide']){
   await prisma.$transaction(tx=>processBusiness(tx,['pa_decide','appeal_intake','appeal_decide'].includes(action)?pa:original,action,later));
  }
  const preserved=await prisma.simulationRecord.findUniqueOrThrow({where:{id:original.id}});
  expect(preserved.status).toBe('resolved');expect(preserved.revision).toBe(original.revision);
  expect(await prisma.simulationRecord.count({where:{environmentId:env,kind:'claim'}})).toBe(claimsBefore);
  await prisma.$transaction(tx=>reverseClaim(tx,facts.claimRow,later));
  const reopened=await prisma.simulationRecord.findUniqueOrThrow({where:{id:original.id}});
  expect(reopened.status).toBe('open');expect(dataOf<{accessVerified:boolean}>(reopened).accessVerified).toBe(false);
  // A real reversal invalidates access and must allow investigation again.
  await prisma.$transaction(tx=>processBusiness(tx,reopened,'eligibility_review',later));
  expect((await prisma.simulationRecord.findUniqueOrThrow({where:{id:original.id}})).status).toBe('review_pending');
 });
 it('separates seeded and live invoices through settlement, credits and reporting',async()=>{
  const seeded=await submit('routine',1,'seeded'),live=await submit('routine',11,'live');
  await advanceClock(new Date(at.getTime()+17*DAY));
  for(const claim of [seeded,live]){
   const current=await prisma.simulationRecord.findUniqueOrThrow({where:{id:claim.id}});
   await prisma.$transaction(tx=>reverseClaim(tx,current,new Date(at.getTime()+20*DAY)));
  }
  await advanceClock(new Date(at.getTime()+90*DAY));
  const invoices=await prisma.simulationRecord.findMany({where:{environmentId:env,kind:'invoice'}});
  expect(invoices).toHaveLength(4);
  for(const invoice of invoices){
   const d=dataOf<{lines:{claimId:string}[];amountCents:number;credit:boolean}>(invoice);
   expect(d.lines).toHaveLength(1);expect(d.amountCents).toBe(d.credit?-2050:2050);
   expect(invoice.status).toBe('settled');
   const source=await prisma.simulationRecord.findUniqueOrThrow({where:{id:d.lines[0].claimId}});
   expect(invoice.provenance).toBe(source.provenance);
   const children=await prisma.simulationRecord.findMany({where:{parentId:invoice.id,kind:{in:['remittance','report']}}});
   expect(children.length).toBeGreaterThanOrEqual(2);
   expect(children.every(child=>child.provenance===source.provenance)).toBe(true);
   expect(children.filter(child=>child.kind==='report').map(child=>child.status)).toEqual(['reconciled']);
  }
 });
 it('restates an immutable close once when the scheduler settles a late remittance',async()=>{
  await submit('routine',10,'live');
  await drain(new Date(at.getTime()+DAY));
  // Resuming after close is due processes collection now, so remittance is due tomorrow.
  await drain(new Date(at.getTime()+32*DAY));
  const invoice=await prisma.simulationRecord.findFirstOrThrow({where:{environmentId:env,kind:'invoice'}});
  const where={environmentId:env,kind:'report',parentId:invoice.id};
  const [open]=await prisma.simulationRecord.findMany({where});
  expect(open.status).toBe('open_variance');
  expect(dataOf(open)).toMatchObject({verified:false,varianceCents:0,version:1,settlementFindings:['Pharmacy remittance has not settled.']});

  const catchUp=new Date(at.getTime()+33*DAY);
  await Promise.all([drain(catchUp),drain(catchUp)]);
  const reports=await prisma.simulationRecord.findMany({where,orderBy:{occurredAt:'asc'}});
  expect(reports).toHaveLength(2);
  expect(reports[0]).toEqual(open);
  const settled=reports[1];
  expect(settled.status).toBe('reconciled');
  expect(dataOf(settled)).toMatchObject({verified:true,version:2,previousReportId:open.id,settlementFindings:[]});

  await prisma.$transaction(async tx=>{
   await lock(tx,env);
   await processBusiness(tx,invoice,'close_period',new Date(at.getTime()+34*DAY));
  });
  expect(await prisma.simulationRecord.count({where})).toBe(2);
  expect(await prisma.simulationEvent.count({where:{environmentId:env,kind:'account_answer',entityId:settled.id}})).toBe(1);
 });
 it('tracks late, missing and duplicate bank arrivals in independent invoice cohorts',async()=>{
  const routine=await submit('routine',10,'live');
  const late=await submit('late_employer_receipt',20,'live');
  const secondLate=await submit('late_employer_receipt',30,'live');
  const missing=await submit('missing_employer_receipt',40,'live');
  const duplicate=await submit('duplicate_employer_receipt',50,'live');
  const seededLate=await submit('late_employer_receipt',60);
  await advanceClock(new Date(at.getTime()+15*DAY));

  const invoiceFor=async (claimId:string)=>{
   const claim=await prisma.simulationRecord.findUniqueOrThrow({where:{id:claimId}});
   const {invoiceId}=dataOf<{invoiceId:string}>(claim);
   return prisma.simulationRecord.findUniqueOrThrow({where:{id:invoiceId}});
  };
  const routineInvoice=await invoiceFor(routine.id);
  const lateInvoice=await invoiceFor(late.id);
  const missingInvoice=await invoiceFor(missing.id);
  const duplicateInvoice=await invoiceFor(duplicate.id);
  const seededInvoice=await invoiceFor(seededLate.id);
  expect(new Set([routineInvoice.id,lateInvoice.id,missingInvoice.id,duplicateInvoice.id,seededInvoice.id]).size).toBe(5);
  expect((await invoiceFor(secondLate.id)).id).toBe(lateInvoice.id);
  expect(seededInvoice.provenance).toBe('seeded');
  expect(lateInvoice.provenance).toBe('live');
  const {amountCents}=dataOf<{amountCents:number}>(lateInvoice);
  expect(amountCents).toBe(4100);

  const getRemittance=(parentId:string)=>prisma.simulationRecord.findFirstOrThrow({where:{parentId,kind:'remittance'}});
  const reportsFor=(parentId:string)=>prisma.simulationRecord.findMany({where:{parentId,kind:'report'},orderBy:{occurredAt:'asc'}});
  const journalsFor=(parentId:string)=>prisma.simulationRecord.findMany({where:{parentId,kind:'journal'}});
  const varianceFor=(parentId:string)=>prisma.simulationRecord.findFirstOrThrow({where:{parentId,kind:'commitment'}});
  expect(lateInvoice.status).toBe('payment_overdue');
  expect(missingInvoice.status).toBe('payment_overdue');
  expect(await getRemittance(lateInvoice.id)).toMatchObject({status:'prepared'});
  expect(dataOf(await getRemittance(lateInvoice.id))).toMatchObject({cashExecuted:false});
  expect(await journalsFor(lateInvoice.id)).toHaveLength(0);
  expect(await journalsFor(missingInvoice.id)).toHaveLength(0);
  expect(await varianceFor(lateInvoice.id)).toMatchObject({status:'open'});
  expect(await varianceFor(missingInvoice.id)).toMatchObject({status:'open'});

  await advanceClock(new Date(at.getTime()+32*DAY));
  const [open]=await reportsFor(lateInvoice.id);
  expect(open.status).toBe('open_variance');
  expect(dataOf(open)).toMatchObject({
   version:1,verified:false,cashReceivedCents:0,varianceCents:amountCents,
   employerReceiptJournalIds:[],settlementFindings:['Employer receipts do not settle the billed amount.'],
  });
  expect(await getRemittance(lateInvoice.id)).toMatchObject({status:'settled'});
  expect(await getRemittance(missingInvoice.id)).toMatchObject({status:'settled'});
  expect(await reportsFor(routineInvoice.id)).toMatchObject([{status:'reconciled'}]);
  expect(await reportsFor(duplicateInvoice.id)).toMatchObject([{status:'reconciled'}]);
  const delivery=await prisma.simulationTask.findUniqueOrThrow({where:{id:taskKey(duplicateInvoice,'collect','duplicate-bank-arrival')}});
  expect(delivery).toMatchObject({status:'done',attempts:1});
  expect(await journalsFor(duplicateInvoice.id)).toHaveLength(1);

  const lateAt=new Date(at.getTime()+36*DAY);
  await Promise.all([drain(lateAt),drain(lateAt)]);
  const [receipt]=await journalsFor(lateInvoice.id);
  expect(await journalsFor(lateInvoice.id)).toHaveLength(1);
  expect(receipt.occurredAt).toEqual(lateAt);
  expect(dataOf<Journal>(receipt).entries).toEqual([
   {account:'cash',cents:amountCents},{account:'employer_receivable',cents:-amountCents},
  ]);
  const reports=await reportsFor(lateInvoice.id);
  expect(reports).toHaveLength(2);
  expect(reports[0]).toEqual(open);
  expect(reports[1].status).toBe('reconciled');
  expect(dataOf(reports[1])).toMatchObject({
   version:2,previousReportId:open.id,verified:true,cashReceivedCents:amountCents,
   employerReceiptJournalIds:[receipt.id],varianceCents:0,settlementFindings:[],
  });
  const resolvedVariance=await varianceFor(lateInvoice.id);
  expect(resolvedVariance.status).toBe('closed');
  expect(dataOf(resolvedVariance)).toMatchObject({closureEvidence:receipt.id});

  await advanceClock(new Date(at.getTime()+70*DAY));
  const missingReports=await reportsFor(missingInvoice.id);
  expect(missingReports).toMatchObject([{status:'open_variance'}]);
  expect(dataOf(missingReports[0])).toMatchObject({cashReceivedCents:0,varianceCents:2050});
  expect(await journalsFor(missingInvoice.id)).toHaveLength(0);
  expect(await varianceFor(missingInvoice.id)).toMatchObject({status:'open'});
  expect(await journalsFor(duplicateInvoice.id)).toHaveLength(1);
 });
 it.each(['balanced underpayment','missing journal','wrong claim allocation','prepared cash'] as const)(
  'keeps invoice close unverified with %s even after the remittance status is settled',
  async defect=>{
   await submit('routine',10,'live');
   await advanceClock(new Date(at.getTime()+17*DAY));
   const remittance=await prisma.simulationRecord.findFirstOrThrow({where:{environmentId:env,kind:'remittance',status:'settled'}});
   const journal=await prisma.simulationRecord.findFirstOrThrow({where:{environmentId:env,kind:'journal',parentId:remittance.id}});
   if(defect==='missing journal'){
    await prisma.simulationRecord.delete({where:{id:journal.id}});
   }else if(defect==='balanced underpayment'){
    const data=dataOf<Journal>(journal);
    expect(data.entries.map(entry=>entry.cents)).toEqual([2000,-2000]);
    data.entries[0].cents=1999;
    data.entries[1].cents=-1999;
    await prisma.simulationRecord.update({where:{id:journal.id},data:{data:JSON.stringify(data)}});
   }else{
    const data=dataOf<{lines:{claimId:string}[];cashExecuted:boolean}>(remittance);
    if(defect==='wrong claim allocation')data.lines[0].claimId='different-claim';
    else data.cashExecuted=false;
    await prisma.simulationRecord.update({where:{id:remittance.id},data:{data:JSON.stringify(data)}});
   }
   await advanceClock(new Date(at.getTime()+32*DAY));
   const report=await prisma.simulationRecord.findFirstOrThrow({where:{environmentId:env,kind:'report'}});
   expect(report.status).toBe('open_variance');
   const finding=defect==='wrong claim allocation'
    ?'Pharmacy remittance does not match the invoice claim lines.'
    :defect==='prepared cash'
     ?'Pharmacy cash execution is unconfirmed.'
     :'Pharmacy disbursement journal does not substantiate the expected 2000 cents.';
   expect(dataOf(report)).toMatchObject({verified:false,varianceCents:0,settlementFindings:[finding]});
  },
 );
 it.each(['absent receipt','duplicate receipt','balanced wrong amount','wrong source','malformed JSON','null journal','postdated receipt','absent correction'] as const)(
  'keeps the invoice close open with invalid employer cash evidence (%s)',
  async defect=>{
   await submit(defect==='absent correction'?'short_payment':'routine',10,'live');
   await advanceClock(new Date(at.getTime()+(defect==='absent correction'?49:17)*DAY));
   if(defect==='absent correction'){
    expect(await runBusinessTask(new Date(at.getTime()+50*DAY),env)).toBe(true);
   }
   const invoice=await prisma.simulationRecord.findFirstOrThrow({where:{environmentId:env,kind:'invoice',status:'settled'}});
   const suffix=defect==='absent correction'?'corrected-receipt':'cash-receipt';
   const receipt=await prisma.simulationRecord.findUniqueOrThrow({where:{id:key(env,`journal:${invoice.id}:${suffix}`)}});
   let finding='Expected employer receipt journal is missing.';
   if(defect==='absent receipt'||defect==='absent correction'){
    await prisma.simulationRecord.delete({where:{id:receipt.id}});
   }else if(defect==='duplicate receipt'){
    await prisma.simulationRecord.create({data:{...receipt,id:key(env,`journal:${invoice.id}:bank-redelivery`)}});
    finding='Unexpected employer receipt journal for the invoice.';
   }else if(defect==='postdated receipt'){
    await prisma.simulationRecord.update({where:{id:receipt.id},data:{occurredAt:new Date(at.getTime()+40*DAY)}});
    finding='Employer receipt journal is dated after the close.';
   }else{
    const data=dataOf<Journal>(receipt);
    if(defect==='wrong source')data.sourceId='unrelated-invoice';
    if(defect==='balanced wrong amount')data.entries=[{account:'cash',cents:2049},{account:'employer_receivable',cents:-2049}];
    const payload=defect==='malformed JSON'?'{':defect==='null journal'?'null':JSON.stringify(data);
    await prisma.simulationRecord.update({where:{id:receipt.id},data:{data:payload}});
    finding='Employer receipt journal does not substantiate the expected 2050 cents.';
   }

   await advanceClock(new Date(at.getTime()+(defect==='absent correction'?50:32)*DAY));

   const report=await prisma.simulationRecord.findFirstOrThrow({
    where:{environmentId:env,kind:'report',parentId:invoice.id},orderBy:{occurredAt:'desc'},
   });
   expect(report.status).toBe('open_variance');
   expect(dataOf(report)).toMatchObject({
    verified:false,cashReceivedCents:null,invoiceRecordedPaidCents:2050,settlementFindings:[finding],
   });
  },
 );
 it('uses signed employer receipt evidence for the debit and reversal close',async()=>{
  await submit('post_invoice_reversal',10,'live');
  await advanceClock(new Date(at.getTime()+70*DAY));
  const invoices=await prisma.simulationRecord.findMany({where:{environmentId:env,kind:'invoice'}});
  expect(invoices).toHaveLength(2);
  for(const invoice of invoices){
   const {credit}=dataOf<{credit:boolean}>(invoice);
   const receiptId=key(env,`journal:${invoice.id}:cash-receipt`);
   const report=await prisma.simulationRecord.findFirstOrThrow({where:{environmentId:env,kind:'report',parentId:invoice.id}});
   expect(report.status).toBe('reconciled');
   expect(dataOf(report)).toMatchObject({
    verified:true,cashReceivedCents:credit?-2050:2050,employerReceiptJournalIds:[receiptId],
   });
   await prisma.$transaction(async tx=>{
    await lock(tx,env);
    await processBusiness(tx,invoice,'collect',new Date(at.getTime()+71*DAY));
   });
   expect(await prisma.simulationRecord.count({where:{environmentId:env,kind:'journal',parentId:invoice.id}})).toBe(1);
  }
 });
 it('uses both posted receipts when a short payment is corrected',async()=>{
  await submit('short_payment',10,'live');
  await advanceClock(new Date(at.getTime()+55*DAY));
  const invoice=await prisma.simulationRecord.findFirstOrThrow({where:{environmentId:env,kind:'invoice',status:'settled'}});
  const reports=await prisma.simulationRecord.findMany({
   where:{environmentId:env,kind:'report',parentId:invoice.id},orderBy:{occurredAt:'asc'},
  });
  expect(reports).toHaveLength(2);
  expect(reports[0].status).toBe('open_variance');
  expect(dataOf(reports[0])).toMatchObject({cashReceivedCents:1950,varianceCents:100});
  expect(reports[1].status).toBe('reconciled');
  expect(dataOf(reports[1])).toMatchObject({
   cashReceivedCents:2050,varianceCents:0,previousReportId:reports[0].id,
   employerReceiptJournalIds:expect.arrayContaining([
    key(env,`journal:${invoice.id}:cash-receipt`),key(env,`journal:${invoice.id}:corrected-receipt`),
   ]),
  });
 });
 it('withholds unsupported agent claims without executing their action',async()=>{
  const claim=await submit('missing_enrollment',2,'live'),contact=await prisma.$transaction(tx=>createContact(tx,claim,'bad-reply',at));
  const unsafe:ConversationProvider={...provider,agent:async()=>thought({message:'Your claim was paid for $900.00.',factIds:['claim'],action:'confirm'})};
  await runConversation(at,env,unsafe);await runConversation(new Date(at.getTime()+5000),env,unsafe);
  const row=await simulationDetail(contact.id);expect(row!.status).toBe('response_withheld');
  const d=row!.data as unknown as Conversation;expect(d.messages.at(-1)?.withheld).toBe(true);expect(d.receipts).toHaveLength(0);
 });
 it('runs approvals, denials, missing/conflicting documents and independent appeals to distinct outcomes',async()=>{
  for(const [i,scenario] of (['pa_approve','pa_deny','pa_missing','pa_conflict','appeal_overturn','appeal_upheld'] as const).entries())await submit(scenario,i+10);
  await drain(new Date(at.getTime()+10*DAY));
  const records=await prisma.simulationRecord.findMany({where:{environmentId:env,kind:{in:['pa','appeal','case']}}});
  expect(records.filter(r=>r.kind==='pa'&&r.status==='approved')).toHaveLength(2);
  expect(records.filter(r=>r.kind==='pa'&&r.status==='conflicting_evidence')).toHaveLength(1);
  expect(records.filter(r=>r.kind==='appeal'&&r.status==='approved')).toHaveLength(1);
  expect(records.filter(r=>r.kind==='appeal'&&r.status==='denied')).toHaveLength(1);
  expect(records.filter(r=>r.kind==='case'&&r.status==='resolved')).toHaveLength(3);
 });
 it('settles invoices, remittances, short receipts, rebate guarantees and post-invoice reversals without duplicate postings',async()=>{
  const rows:Awaited<ReturnType<typeof submitClaim>>[]=[];for(const [i,scenario] of (['routine','short_payment','rebate_shortfall','post_invoice_reversal','rebill'] as const).entries())rows.push(await submit(scenario,i+100));
  await drain(new Date(at.getTime()+90*DAY));
  const invoices=await prisma.simulationRecord.findMany({where:{environmentId:env,kind:'invoice'}});expect(invoices.length).toBeGreaterThan(0);expect(invoices.every(r=>r.status==='settled')).toBe(true);
  const rebates=await prisma.simulationRecord.findMany({where:{environmentId:env,kind:'rebate',status:'allocated'}});expect(rebates.some(r=>dataOf<{shortfallCents:number}>(r).shortfallCents===100)).toBe(true);
  const journals=await prisma.simulationRecord.findMany({where:{environmentId:env,kind:'journal'}});
  for(const j of journals)expect(dataOf<Journal>(j).entries.reduce((sum,e)=>sum+e.cents,0)).toBe(0);
  const totals:Record<string,number>={};for(const j of journals)for(const e of dataOf<Journal>(j).entries)totals[e.account]=(totals[e.account]??0)+e.cents;
  expect(totals.employer_receivable).toBe(0);expect(totals.pharmacy_payable).toBe(0);expect(totals.manufacturer_receivable).toBe(0);expect(totals.employer_rebate_payable).toBe(0);
  const reports=await prisma.simulationRecord.findMany({where:{environmentId:env,kind:'report'}});
  expect(reports.some(r=>dataOf<{previousReportId?:string}>(r).previousReportId)).toBe(true);
  expect(reports.some(r=>r.status==='open_variance')).toBe(true);
  await prisma.$transaction(async tx=>{await lock(tx,env);await reverseClaim(tx,await tx.simulationRecord.findUniqueOrThrow({where:{id:rows[3].id}}),new Date(at.getTime()+91*DAY));});
  expect(await prisma.simulationRecord.count({where:{environmentId:env,kind:'journal'}})).toBe(journals.length);
 });
 it('deduplicates identical claims and refuses closure after persisted ledger corruption',async()=>{
  const first=await submit('routine',201);const second=await submit('routine',201);expect(second.id).toBe(first.id);
  await prisma.simulationRecord.update({where:{id:key(env,`journal:${first.id}:adjudication`)},data:{data:JSON.stringify({entries:[{account:'employer_receivable',cents:999}]})}});
  await drain(new Date(at.getTime()+MINUTE*40));
  expect((await prisma.simulationRecord.findUniqueOrThrow({where:{id:first.id}})).status).toBe('verification_failed');
  expect(await prisma.simulationRecord.count({where:{environmentId:env,kind:'verification',status:'failed'}})).toBe(1);
 });
 it('binds human accuracy review to the exact transcript revision',async()=>{
  const claim=await submit('eligibility',222,'live'),contact=await prisma.$transaction(tx=>createContact(tx,claim,'reviewed-contact',at));
  await runConversation(at,env,provider);await runConversation(new Date(at.getTime()+5000),env,provider);
  const current=await prisma.simulationRecord.findUniqueOrThrow({where:{id:contact.id}});
  await expect(reviewConversation({id:contact.id,revision:current.revision-1,verdict:'accurate',note:'Checked every source citation.'},'Test reviewer',at)).rejects.toThrow('changed');
  await reviewConversation({id:contact.id,revision:current.revision,verdict:'accurate',note:'Checked every source citation.'},'Test reviewer',at);
  const issue=await prisma.simulationRecord.findUniqueOrThrow({where:{id:key(env,`case:${claim.id}`)}});expect(issue.status).toBe('open');
  expect((await simulationDetail(contact.id))!.data.responseReview).toMatchObject({verdict:'accurate',messageCount:2});
 });
 it('rechecks persisted claim amounts before verifying access',async()=>{
  const claim=await submit('routine',223);const d=dataOf<import('@/lib/simulation/domain').Claim>(claim);d.outcome.patientPayCents++;
  await prisma.simulationRecord.update({where:{id:claim.id},data:{data:JSON.stringify(d)}});
  await drain(new Date(at.getTime()+40*MINUTE));expect((await simulationDetail(claim.id))!.status).toBe('verification_failed');
 });
 it('seeds incrementally and keeps historical records out of live denominators',async()=>{
  await seedSimulationDay(env);await seedSimulationDay(env);
  const snapshot=await simulationSnapshot();expect(snapshot.environment?.seedThrough).toBe(2);
  expect(snapshot.counts.filter(c=>c.kind==='claim'&&c.provenance==='seeded').reduce((n,c)=>n+c.count,0)).toBe(16);
  expect(await prisma.simulationRecord.count({where:{environmentId:env,kind:'conversation'}})).toBe(0);
  const events=await simulationEvents();expect(events.rows.length).toBeGreaterThan(0);expect((await simulationEvents(events.nextCursor)).rows.every(e=>e.id>events.nextCursor)).toBe(true);
 });
 it('covers 24 hours of minute arrivals under an injected clock while the AI queue waits',async()=>{
  await configureSimulation({enabled:true,claimsPerMinute:1,contactsPerMinute:1},at);
  const until=new Date(at.getTime()+1439*MINUTE);
  for(let i=0;i<288;i++)await scheduleSimulation(until,env);
  expect(await prisma.simulationRecord.count({where:{environmentId:env,kind:'claim',provenance:'live'}})).toBe(1440);
  expect(await prisma.simulationRecord.count({where:{environmentId:env,kind:'conversation',provenance:'live'}})).toBe(1440);
  const arrivals=await prisma.simulationRecord.findMany({where:{environmentId:env,kind:'claim'},select:{occurredAt:true}});
  expect(new Set(arrivals.map(r=>r.occurredAt.toISOString())).size).toBe(1440);
  const blocked:ConversationProvider={...provider,caller:async()=>({...thought({message:'',finished:false,consentRetry:false}),brain:'deterministic',budgetBlocked:true})};
  await runConversation(until,env,blocked);
  expect(await prisma.simulationRecord.count({where:{environmentId:env,kind:'conversation',status:'waiting_budget'}})).toBe(1);
  for(let i=0;i<100;i++)if(!await runBusinessTask(until,env))break;
  expect(await prisma.simulationTask.count({where:{environmentId:env,lane:'business',status:'done'}})).toBeGreaterThan(0);
  expect((await scheduleSimulation(until,env)).minutes).toBe(0);
 });
 it('holds due conversation turns during a pause and resumes the same contact once',async()=>{
  const claim=await submit('routine',321,'live');
  const contact=await prisma.$transaction(tx=>createContact(tx,claim,'paused-contact',at));
  const caller=vi.fn(provider.caller);
  const agent=vi.fn(provider.agent);
  await runConversation(at,env,{caller,agent});
  await configureSimulation({enabled:false},at);
  const before=await simulationDetail(contact.id);
  const nextDay=new Date(at.getTime()+DAY);
  expect(await runConversation(nextDay,env,{caller,agent})).toBe(false);
  expect(await simulationDetail(contact.id)).toEqual(before);
  expect(caller).toHaveBeenCalledTimes(1);
  expect(agent).not.toHaveBeenCalled();
  await configureSimulation({enabled:true},nextDay);
  expect(await runConversation(nextDay,env,{caller,agent})).toBe(true);
  expect(agent).toHaveBeenCalledTimes(1);
  expect(dataOf<Conversation>(await prisma.simulationRecord.findUniqueOrThrow({where:{id:contact.id}})).messages).toHaveLength(2);
 });
 it('recovers an expired conversation lease without duplicating a persisted turn',async()=>{
  const claim=await submit('routine',321,'live'),contact=await prisma.$transaction(tx=>createContact(tx,claim,'recover-contact',at));
  await prisma.simulationTask.updateMany({where:{entityId:contact.id},data:{status:'running',leaseToken:'dead-worker',leaseUntil:new Date(at.getTime()-1),attempts:1}});
  await runConversation(at,env,provider);
  const detail=await simulationDetail(contact.id);expect((detail!.data as unknown as Conversation).messages).toHaveLength(1);
  expect(detail!.tasks[0].status).toBe('pending');
 });
 it('rejects early retry without eligible time and retains unresolved enrollment cases',async()=>{
  const missing=await submit('missing_enrollment',300),early=await submit('early_refill',301);
  for(const claim of [missing,early]){const issue=await prisma.simulationRecord.findUniqueOrThrow({where:{id:key(env,`case:${claim.id}`)}});await prisma.$transaction(tx=>task(tx,issue,'eligibility_review',at));}
  await drain(at);
  expect((await prisma.simulationRecord.findUniqueOrThrow({where:{id:key(env,`case:${missing.id}`)}})).status).toBe('blocked_missing_evidence');
  const issue=await prisma.simulationRecord.findUniqueOrThrow({where:{id:key(env,`case:${early.id}`)}});
  await expect(prisma.$transaction(tx=>processBusiness(tx,issue,'followup_retry',at))).rejects.toThrow('not yet eligible');
 });
});
