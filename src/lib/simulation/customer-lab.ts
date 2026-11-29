import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { customerBrief, customerCases, serviceVariants, type CustomerCase } from './customer-scenarios';
import { conversationPromptHashes, liveConversationProvider, runConversation, type ConversationProvider } from './conversations';
import { createContact } from './runtime';
import { submitClaim } from './claims';
import { processBusiness } from './business';
import { createRecord, dataOf, environmentId, initializeSimulation, key, lock, type Tx } from './store';
import { DAY, expectedClaim, hydrateContext, verifyClaim, verifyJournal, type Claim, type Conversation, type Journal, type Member } from './domain';
import { reviewState, type ReviewedConversation } from './review';

export const labInput=z.object({caseId:z.enum(Object.keys(customerCases) as [CustomerCase,...CustomerCase[]]),style:z.enum(['curious','anxious','frustrated']),seed:z.number().int().min(0).max(249999),variant:z.enum(serviceVariants)});
export type LabInput=z.infer<typeof labInput>;
type LabConfig=LabInput & {suiteVersion:1;start:string;clock:string;contactId:string;claimId:string;actor:string;replayOf?:string;promptHashes:ReturnType<typeof conversationPromptHashes>;leaseToken?:string;leaseUntil?:string;error?:string;execution:'live_model'|'injected_provider'};
const prefix=()=>`${environmentId()}:contact-test:`;
const metaId=(id:string)=>key(id,'customer-lab');
async function meta(tx:Tx,id:string){
 if(!id.startsWith(prefix()))throw Error('Customer test not found.');
 return tx.simulationRecord.findFirstOrThrow({where:{id:metaId(id),environmentId:id,kind:'report'}});
}
export async function launchCustomerTest(value:unknown,actor:string,replayOf?:string){
 let input=labInput.parse(value);
 await initializeSimulation();
 return prisma.$transaction(async tx=>{
  await lock(tx,environmentId());
  if(await tx.simulationRecord.count({where:{environmentId:{startsWith:prefix()},kind:'report',status:'running'}})>=2)throw Error('Pause or finish an active customer test before launching another (maximum two).');
  if(replayOf){const old=dataOf<LabConfig>(await meta(tx,replayOf));input={caseId:old.caseId,style:old.style,seed:old.seed,variant:input.variant};}
  const id=prefix()+randomUUID(),start=new Date('2026-11-27T12:00:00Z');
  await tx.simulationEnvironment.create({data:{id,scope:id,enabled:false,seedThrough:90,cursor:start}});
  const claim=await submitClaim(tx,id,'initial',input.seed,customerCases[input.caseId].scenario,start,'seeded');
  // Customer service must initiate investigation. No fixture task gets credit for an agent action.
  await tx.simulationTask.deleteMany({where:{environmentId:id,action:{in:['pa_intake','eligibility_review']}}});
  const contact=await createContact(tx,claim,'customer-call',new Date());
  const conversation={...dataOf<Conversation>(contact),persona:customerBrief(input.caseId,input.style),callerType:'member' as const,serviceVariant:input.variant};
  await tx.simulationRecord.update({where:{id:contact.id},data:{data:JSON.stringify(conversation)}});
  const config:LabConfig={...input,suiteVersion:1,start:start.toISOString(),clock:start.toISOString(),claimId:claim.id,contactId:contact.id,actor,replayOf,promptHashes:conversationPromptHashes(input.variant),execution:'live_model'};
  await createRecord(tx,{id:metaId(id),environmentId:id,kind:'report',status:'running',at:new Date(),provenance:'seeded',data:config});
  return {id};
 },{timeout:30000});
}
export async function setCustomerTestState(id:string,revision:number,status:'running'|'paused',actor:string){
 await initializeSimulation();
 return prisma.$transaction(async tx=>{
  await lock(tx,environmentId());await meta(tx,id);await lock(tx,id);const row=await meta(tx,id);
  if(row.revision!==revision)throw Error('Test changed. Refresh and try again.');
  if(['complete','failed'].includes(row.status))throw Error('Replay a finished test to run it again.');
  if(status==='running'&&row.status!=='running'&&await tx.simulationRecord.count({where:{environmentId:{startsWith:prefix()},kind:'report',status:'running'}})>=2)throw Error('Two customer tests are already running.');
  await tx.simulationRecord.update({where:{id:row.id},data:{status,revision:{increment:1}}});
  await tx.simulationEvent.create({data:{environmentId:id,entityId:row.id,kind:`customer_test_${status}`,actor,occurredAt:new Date(),data:'{}'}});
  return {id};
 });
}

/** One durable turn per tick. Paid calls run outside DB transactions and use the shared gate. */
export async function tickCustomerTest(now=new Date(),provider:ConversationProvider=liveConversationProvider){
 const row=await prisma.simulationRecord.findFirst({where:{environmentId:{startsWith:prefix()},kind:'report',status:'running'},orderBy:{updatedAt:'asc'}});if(!row)return false;
 const acquired=await prisma.$transaction(async tx=>{
  await lock(tx,row.environmentId);const current=await meta(tx,row.environmentId),d=dataOf<LabConfig>(current);
  if(current.status!=='running'||(d.leaseUntil&&new Date(d.leaseUntil)>now))return null;
  d.leaseToken=randomUUID();d.leaseUntil=new Date(now.getTime()+4*60000).toISOString();
  await tx.simulationRecord.update({where:{id:row.id},data:{data:JSON.stringify(d),revision:{increment:1}}});return d;
 });
 if(!acquired)return false;
 let error:string|undefined;let progressed=false;
 try{progressed=await runConversation(now,row.environmentId,provider,new Date(acquired.clock));}catch(e){error=e instanceof Error?e.message:'Customer test turn failed.';}
 try{await prisma.$transaction(async tx=>{
  await lock(tx,row.environmentId);const current=await meta(tx,row.environmentId),d=dataOf<LabConfig>(current);
  if(d.leaseToken!==acquired.leaseToken)return;
  let contact=await tx.simulationRecord.findUniqueOrThrow({where:{id:d.contactId}}),conversation=dataOf<Conversation>(contact);
  d.execution=provider===liveConversationProvider?'live_model':'injected_provider';d.error=error;
  const jobs=await tx.simulationTask.findMany({where:{environmentId:row.environmentId,entityId:contact.id,lane:'ai'}});
  const terminal=contact.status==='contact_complete'||contact.status==='response_withheld'||jobs.some(j=>j.status==='failed');
  // Business time advances after a service reply. Provider/message timestamps remain real time.
  if(current.status==='running'&&!error&&progressed&&(conversation.phase==='caller'&&conversation.exchanges>0||terminal)){
   const horizon=terminal?new Date(new Date(d.start).getTime()+30*DAY):new Date(new Date(d.clock).getTime()+DAY);
   for(let i=0;i<100;i++){
    const job=await tx.simulationTask.findFirst({where:{environmentId:row.environmentId,lane:'business',status:'pending',dueAt:{lte:horizon}},orderBy:[{dueAt:'asc'},{id:'asc'}]});if(!job)break;
    const entity=await tx.simulationRecord.findUniqueOrThrow({where:{id:job.entityId}});
    // The lab is one bounded contact, not an unbounded callback campaign.
    if(job.action!=='callback')await processBusiness(tx,entity,job.action,job.dueAt);
    await tx.simulationTask.update({where:{id:job.id},data:{status:'done',attempts:{increment:1}}});
   }
   d.clock=horizon.toISOString();await tx.simulationEnvironment.update({where:{id:row.environmentId},data:{cursor:horizon}});
  }
  contact=await tx.simulationRecord.findUniqueOrThrow({where:{id:d.contactId}});conversation=dataOf<Conversation>(contact);
  let status=current.status;
  if(current.status==='running'){
   if(error||contact.status==='response_withheld'||jobs.some(j=>j.status==='failed'))status='failed';
   else if(contact.status==='contact_complete')status='complete';
   else if(['waiting_budget','waiting_configuration'].includes(contact.status))status=contact.status;
  }
  delete d.leaseToken;delete d.leaseUntil;
  await tx.simulationRecord.update({where:{id:row.id},data:{status,data:JSON.stringify(d),revision:{increment:1}}});
 },{timeout:30000});}catch(e){
  await prisma.$transaction(async tx=>{
   await lock(tx,row.environmentId);const current=await meta(tx,row.environmentId),d=dataOf<LabConfig>(current);
   if(d.leaseToken!==acquired.leaseToken)return;
   d.error=e instanceof Error?e.message:'Business verification failed.';delete d.leaseToken;delete d.leaseUntil;
   await tx.simulationRecord.update({where:{id:row.id},data:{status:'failed',data:JSON.stringify(d),revision:{increment:1}}});
  });
 }
 return true;
}

export async function reviewCustomerTest(id:string,revision:number,verdict:'accurate'|'inaccurate',note:string,actor:string){
 if(note.trim().length<10||note.length>2000)throw Error('Provide a review rationale between 10 and 2,000 characters.');
 return prisma.$transaction(async tx=>{
  await meta(tx,id);await lock(tx,id);const row=await meta(tx,id),config=dataOf<LabConfig>(row);
  const contact=await tx.simulationRecord.findUniqueOrThrow({where:{id:config.contactId}}),d=dataOf<Conversation>(contact);
  if(contact.revision!==revision)throw Error('Transcript changed. Review the latest version.');
  if(!d.messages.some(m=>m.role==='agent'&&!m.withheld))throw Error('No delivered agent reply to review.');
  await tx.simulationRecord.update({where:{id:contact.id},data:{data:JSON.stringify({...d,responseReview:{verdict,note:note.trim(),actor,at:new Date().toISOString(),messageCount:d.messages.length}}),revision:{increment:1}}});return {id};
 });
}

export async function customerTestSnapshot(id?:string){
 const metas=await prisma.simulationRecord.findMany({where:{environmentId:{startsWith:prefix()},kind:'report',status:{in:['running','paused','complete','failed','waiting_budget','waiting_configuration']}},orderBy:{createdAt:'desc'},take:40});
 const runs=metas.filter(r=>r.id===metaId(r.environmentId)).map(r=>({id:r.environmentId,status:r.status,createdAt:r.createdAt,...labInput.parse(dataOf<LabConfig>(r))}));
 if(!id)return {runs,run:null};
 const row=await meta(prisma,id),config=dataOf<LabConfig>(row);
 const records=await prisma.simulationRecord.findMany({where:{environmentId:id},orderBy:[{occurredAt:'asc'},{id:'asc'}]});
 const contact=records.find(r=>r.id===config.contactId)!,conversation=dataOf<ReviewedConversation>(contact);
 const issue=records.find(r=>r.id===conversation.caseId)!,issueData=dataOf<{accessVerified:boolean;resolvedClaimId?:string}>(issue);
 const claims=records.filter(r=>r.kind==='claim'),journals=records.filter(r=>r.kind==='journal');
 const claimChecks=claims.flatMap(r=>verifyClaim(dataOf<Claim>(r).outcome,expectedClaim(hydrateContext(dataOf<Claim>(r).input))));
 const resolved=records.find(r=>r.id===issueData.resolvedClaimId),claim=resolved?dataOf<Claim>(resolved):null;
 const member=resolved?dataOf<Member>(records.find(r=>r.id===resolved.memberId)!):null;
 const posting=resolved?journals.find(r=>r.id===key(id,`journal:${resolved.id}:adjudication`)):null;
 const entries=posting?dataOf<Journal>(posting).entries:[];
 const access=!!(resolved&&claim&&issue.status==='resolved'&&issueData.accessVerified&&claim.accessVerified&&!claim.reversed&&!claim.findings.length&&claim.outcome.responseStatus==='P'&&!verifyClaim(claim.outcome,expectedClaim(hydrateContext(claim.input))).length&&member?.fills.some(f=>f.claimId===resolved.id)&&member.oop>=claim.startingOop+claim.oopDelta&&entries.length===2&&entries.some(e=>e.account==='employer_receivable'&&e.cents===claim.outcome.planPaidCents)&&entries.some(e=>e.account==='pharmacy_payable'&&e.cents===-claim.outcome.planPaidCents));
 const delivered=conversation.messages.filter(m=>m.role==='agent'&&!m.withheld).length,finished=['complete','failed'].includes(row.status);
 const expected=customerCases[config.caseId];
 const check=(label:string,passed:boolean,detail:string)=>({label,status:!delivered?'not_evaluated':passed?'passed':finished?'failed':'pending',detail});
 const checks=[
  {label:'Response guardrails',status:conversation.evaluations.some(e=>e.guardrails.length)?'failed':conversation.evaluations.length?'passed':'not_evaluated',detail:`${conversation.evaluations.filter(e=>e.guardrails.length).length} withheld turns; these checks do not establish semantic accuracy.`},
  check('Expected service action',conversation.receipts.some(r=>(expected.expectedActions as readonly string[]).includes(String(r.action))),`Expected one of: ${expected.expectedActions.join(', ')}. Observed: ${conversation.receipts.map(r=>r.action).join(', ')||'none'}.`),
  check('Independent claim calculations',!claimChecks.length,claimChecks.join('; ')||`${claims.length} claim attempts match independently calculated amounts.`),
  check('Balanced journals',journals.every(r=>verifyJournal(dataOf<Journal>(r))),`${journals.length} journals checked.`),
  check('Expected access outcome',access===expected.expectedAccess,`Expected ${expected.expectedAccess?'verified access':'unresolved access with no invented approval'}; observed ${access?'verified access':'access not verified'}. Case: ${issue.status}.`),
 ];
 return {runs,run:{id,status:row.status,revision:row.revision,config,contactRevision:contact.revision,conversation,checks,access,caseStatus:issue.status,humanReview:reviewState(conversation),delivered,usage:{calls:conversation.runs.length,inputTokens:conversation.runs.reduce((n,r)=>n+r.inputTokens,0),outputTokens:conversation.runs.reduce((n,r)=>n+r.outputTokens,0),costMillicents:conversation.runs.reduce((n,r)=>n+r.costMillicents,0)},records:records.filter(r=>['claim','case','journal','pa','appeal','feed'].includes(r.kind)).map(r=>({id:r.id,kind:r.kind,status:r.status,data:dataOf<Record<string,unknown>>(r)})),tasks:await prisma.simulationTask.findMany({where:{environmentId:id},orderBy:{dueAt:'asc'}})}};
}
