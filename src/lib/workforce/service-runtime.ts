import {randomUUID} from 'node:crypto';
import {prisma} from '@/lib/db';
import type {Prisma} from '@/generated/prisma';
import {syntheticMemberServiceAgent,validateServiceText,type ServiceAgent,type ServiceMessage,type ServicePlan} from '@/lib/agents/member-service/synthetic';
import {modelBudget} from '@/lib/model-budget/store';
import {nextBudgetDayAt} from '@/lib/model-budget/policy';
import {DeferredJobError} from '@/lib/jobs';
import {adjudicate} from '@/lib/engine/adjudicate';
import {syntheticContext,verifyOutcome,type WorldEvent} from './simulation';
import {serviceSource,persistentServiceSource,followupQuestion,type ServiceSource} from './service-facts';
import {workforceScope} from './scope';
import {insertItem} from './mutations';
import {lockScope,recordWorkforceEvent} from './activity';
import {restateAccountService} from './account-commitment';

type Tx=Prisma.TransactionClient;
async function enqueueTurn(tx:Tx,id:string,turn:number){
 await tx.job.upsert({where:{id:`workforce-service:${id}:${turn}`},create:{id:`workforce-service:${id}:${turn}`,type:'workforce-service',payload:JSON.stringify({sessionId:id,turn}),maxAttempts:3},update:{}});
}
export async function createServiceSession(tx:Tx,scope:string,source:ServiceSource,notify=false){
 const previous=await tx.workforceServiceSession.findUnique({where:{scope_contactId:{scope,contactId:source.contactId}}});if(previous)return previous;
 const item=await insertItem(tx,scope,{dedupeKey:`service:${source.contactId}`,kind:'case',capability:'AI member service',title:`Service conversation: ${source.scenario} — ${source.contactId}`,description:'Run a recorded synthetic member conversation through the budgeted AI service agent, execute permitted synthetic tools, and retain replies, model usage, receipts and unresolved outcomes. This is a new service interaction for the linked contact, not a retroactive claim that an earlier AI response existed.',owner:'AI member service',priority:1,stage:'planning',nextStep:'Read the source evidence and plan the first service reply.',evidence:[{label:'Original contact',detail:source.contactId}]},'Synthetic service dispatcher',notify);
 const session=await tx.workforceServiceSession.create({data:{id:`${scope}:service:${source.contactId}`,scope,contactId:source.contactId,day:source.day,itemId:item.id,scenario:source.scenario,notify,facts:JSON.stringify(source),transcript:JSON.stringify([{role:'member',text:source.memberText,execution:'scripted',at:new Date().toISOString()}]),outcome:source.accessVerified?'access_verified_before_service':'open'}});
 await enqueueTurn(tx,session.id,0);return session;
}
export async function startServiceForContact(contactId:string){
 const scope=workforceScope(),day=contactId.match(/^(\d{4}-\d{2}-\d{2}):\d+$/)?.[1];
 return prisma.$transaction(async tx=>{
  await lockScope(tx,scope);const control=await tx.workforceControl.findUniqueOrThrow({where:{id:scope}});if(!control.enabled)throw Error('Synthetic operations paused.');
  if(!day){const journey=await tx.workforceJourney.findFirstOrThrow({where:{scope,itemId:contactId},include:{serviceCase:true}});return createServiceSession(tx,scope,persistentServiceSource(journey),true);}
  const row=await tx.workforceDay.findUniqueOrThrow({where:{scope_day:{scope,day}}});
  return createServiceSession(tx,scope,serviceSource(day,JSON.parse(row.events),contactId,JSON.parse(row.summary).scenarioVersion),true);
 });
}
export async function createDailyServiceSessions(tx:Tx,scope:string,day:string,events:WorldEvent[],version:number){
 for(const call of events.filter(e=>e.kind==='member_call')){
  let source:ServiceSource;
  try{source=serviceSource(day,events,call.id,version);}catch(error){
   await insertItem(tx,scope,{dedupeKey:`service-source-blocked:${call.id}`,kind:'case',capability:'AI member service',title:`Service evidence blocked — ${call.id}`,description:error instanceof Error?error.message:'Evidence unavailable',owner:'Service evidence reviewer',status:'needs_input',question:'Verify the source claim and scenario version before an AI service reply is generated.'},'Synthetic service dispatcher');continue;
  }
  await createServiceSession(tx,scope,source);
 }
}
async function updateItem(tx:Tx,itemId:string,status:string,message:string,evidence?:{label:string;detail:string}){
 const item=await tx.workforceItem.findUniqueOrThrow({where:{id:itemId}});
 await tx.workforceItem.update({where:{id:itemId},data:{status,...(status==='review'?{stage:'review',nextStep:'Review the transcript and receipts; confirm any unresolved business action.'}:status==='in_progress'?{stage:'implementing',nextStep:'Process the scripted member follow-up and record the next response.'}:{}),revision:{increment:1},leaseUntil:null,evidence:JSON.stringify([...JSON.parse(item.evidence),...(evidence?[evidence]:[])].slice(-100))}});
 const service=await tx.workforceServiceSession.findUnique({where:{itemId},select:{notify:true}});
 await recordWorkforceEvent(tx,itemId,'AI member service',message,service?.notify===true||status==='failed');
}
async function hold(id:string,token:string,reason:string){
 await prisma.$transaction(async tx=>{
  const row=await tx.workforceServiceSession.findFirstOrThrow({where:{id,leaseToken:token}});
  await tx.workforceServiceSession.update({where:{id},data:{status:'waiting_budget',error:reason,leaseToken:null,leaseUntil:null}});
  if(row.error!==reason)await updateItem(tx,row.itemId,'queued',`Waiting for model allowance. No AI reply has been generated for this turn. ${reason}`);
 });
 throw new DeferredJobError(reason,nextBudgetDayAt());
}
function meta(t:{brain:string;model:string|null;reservationId?:string;usage:unknown},phase:string,turn:number){return {phase,turn,brain:t.brain,model:t.model,reservationId:t.reservationId,usage:t.usage,at:new Date().toISOString()};}

/** Model requests happen outside transactions; phase checkpoints and lease tokens fence all writes. */
export async function runServiceTurn(id:string,turn:number,agent:ServiceAgent=syntheticMemberServiceAgent,budget:()=>Promise<{remainingMicros:number;pauseReason:string|null}>=()=>modelBudget.snapshot()){
 const scope=workforceScope(),token=randomUUID();
 const row=await prisma.$transaction(async tx=>{
  await lockScope(tx,scope);
  const control=await tx.workforceControl.findUniqueOrThrow({where:{id:scope}});if(!control.enabled)throw new DeferredJobError('Synthetic operations paused.',new Date(Date.now()+60000));
  const row=await tx.workforceServiceSession.findFirstOrThrow({where:{id,scope}});
  if(row.turn!==turn||row.status==='answered')return null;
  if(row.status==='failed')throw Error('Service session failed; review recorded evidence before retrying.');
  if(row.leaseUntil&&row.leaseUntil>new Date())throw new DeferredJobError('Service turn already running.',new Date(row.leaseUntil.getTime()+1000));
  return tx.workforceServiceSession.update({where:{id},data:{status:'running',error:null,leaseToken:token,leaseUntil:new Date(Date.now()+180000)}});
 });
 if(!row)return {id,alreadyProcessed:true};
 const source=JSON.parse(row.facts) as ServiceSource,messages=JSON.parse(row.transcript) as ServiceMessage[];
 try{
  const allowance=await budget();
  if(allowance.pauseReason||allowance.remainingMicros<=0)return await hold(id,token,allowance.pauseReason??'Daily model allowance exhausted.');
  if(row.phase==='plan'){
   const allowed:ServicePlan['action'][]=source.accessVerified?['explain','confirm']:source.scenario==='refill_early'&&turn===1?['explain','schedule_retry','escalate']:['explain','escalate'];
   const decision=await agent.plan({facts:source.facts,messages,allowedActions:allowed});
   if(decision.brain!=='model'){if(decision.budgetBlocked)return await hold(id,token,decision.fallbackReason??'Model allowance unavailable.');throw Error('AI planning unavailable; scripted fallback was not delivered as an AI response.');}
   const plan=decision.value;
   if(!allowed.includes(plan.action)||!plan.factIds.length||plan.factIds.some(id=>!source.facts.some(f=>f.id===id)))throw Error('AI plan failed action/evidence validation.');
   await prisma.$transaction(async tx=>{
    const active=await tx.workforceServiceSession.findFirstOrThrow({where:{id,scope,turn,phase:'plan',leaseToken:token,leaseUntil:{gt:new Date()}}});
    let receipt:Record<string,unknown>={tool:'read_claim_and_policy',contactId:source.contactId,accessVerified:source.accessVerified,explanationOnly:true};
    let outcome=active.outcome;
    if(plan.action==='escalate'){
     const handoff=await insertItem(tx,scope,{dedupeKey:`service-review:${source.contactId}`,kind:'case',capability:'Synthetic service review',title:`Review required: ${source.scenario} — ${source.contactId}`,description:'Internal synthetic handoff. No clinical approval, benefit override or external notification has occurred. Review the original rejection and service evidence before taking further action.',owner:source.scenario==='prior_auth'?'Clinical reviewer':'Service operations reviewer',status:'review',evidence:[{label:'Service evidence',detail:JSON.stringify(source)}]},'AI member service',active.notify);
     receipt={tool:'prepare_internal_handoff',taskId:handoff.id,status:'review_pending',externalNotificationSent:false,accessVerified:source.accessVerified};outcome=source.accessVerified?active.outcome:'review_pending';
    }
    if(plan.action==='schedule_retry'){
     if(turn!==1||source.scenario!=='refill_early'||!source.eligibleDay||messages.at(-1)?.text!==followupQuestion(source))throw Error('Synthetic member retry consent missing.');
     const jobId=`workforce-service-followup:${id}`;
     await tx.job.upsert({where:{id:jobId},create:{id:jobId,type:'workforce-service-followup',payload:JSON.stringify({sessionId:id}),availableAt:new Date(`${source.eligibleDay}T12:00:00Z`),maxAttempts:2},update:{}});
     receipt={tool:'schedule_synthetic_retry',jobId,eligibleDay:source.eligibleDay,status:'scheduled',accessVerified:false,prescriptionFilled:false};outcome='retry_scheduled';
    }
    if(plan.action==='confirm')receipt={tool:'verify_recorded_access',accessVerified:source.accessVerified,note:'Access was verified by the original scenario before this service conversation; no new fill performed.'};
    await tx.workforceServiceSession.update({where:{id},data:{phase:'reply',plan:JSON.stringify(plan),receipts:JSON.stringify([...JSON.parse(active.receipts),{turn,...receipt}]),runs:JSON.stringify([...JSON.parse(active.runs),meta(decision,'plan',turn)]),outcome}});
   });
  }
  const planned=await prisma.workforceServiceSession.findFirstOrThrow({where:{id,scope,leaseToken:token,phase:'reply'}});
  const receipt=JSON.parse(planned.receipts).at(-1) as Record<string,unknown>;
  const response=await agent.reply({facts:source.facts,messages,receipt});
  if(response.brain!=='model'){if(response.budgetBlocked)return await hold(id,token,response.fallbackReason??'Model allowance unavailable.');throw Error('AI reply unavailable; no scripted fallback was represented as an AI response.');}
  const errors=validateServiceText(response.value,source.facts,receipt);
  if(errors.length){
   await prisma.$transaction(async tx=>{const active=await tx.workforceServiceSession.findFirstOrThrow({where:{id,scope,leaseToken:token}});await tx.workforceServiceSession.update({where:{id},data:{runs:JSON.stringify([...JSON.parse(active.runs),{...meta(response,'reply_withheld',turn),errors,draft:response.value}])}});});
   throw Error(`AI reply withheld: ${errors.join(' ')}`);
  }
  return await prisma.$transaction(async tx=>{
   if(turn===1)await lockScope(tx,scope);
   const active=await tx.workforceServiceSession.findFirstOrThrow({where:{id,scope,turn,phase:'reply',leaseToken:token,leaseUntil:{gt:new Date()}}});
   const transcript=JSON.parse(active.transcript) as ServiceMessage[];
   transcript.push({role:'agent',text:response.value.message,execution:'model',at:new Date().toISOString()});
   if(turn===0)transcript.push({role:'member',text:followupQuestion(source),execution:'scripted',at:new Date().toISOString()});
   await tx.workforceServiceSession.update({where:{id},data:{transcript:JSON.stringify(transcript),runs:JSON.stringify([...JSON.parse(active.runs),meta(response,'reply',turn)]),status:turn===0?'queued':'answered',phase:'plan',turn:turn+1,plan:null,error:null,leaseToken:null,leaseUntil:null}});
   await updateItem(tx,active.itemId,turn===0?'in_progress':'review',`AI service reply recorded for ${source.contactId}, turn ${turn+1}. Business outcome: ${active.outcome}. ${turn===0?'Scripted member follow-up queued.':'Conversation answered; an answer is not proof of prescription access.'}`,{label:`AI service reply ${turn+1}`,detail:JSON.stringify({message:response.value.message,factIds:response.value.factIds,receipt,model:response.model,reservationId:response.reservationId,usage:response.usage})});
   if(turn===0)await enqueueTurn(tx,id,1);
   if(turn===1&&active.contactId.startsWith(`${active.day}:`))await restateAccountService(tx,scope,active.day,active.contactId);
   return {id,turn:turn+1,status:turn===0?'queued':'answered',outcome:active.outcome};
  });
 }catch(error){
  if(error instanceof DeferredJobError)throw error;
  const message=error instanceof Error?error.message:'Service execution failed.';
  await prisma.$transaction(async tx=>{
   const active=await tx.workforceServiceSession.findFirst({where:{id,scope,leaseToken:token}});if(!active)return;
   await tx.workforceServiceSession.update({where:{id},data:{status:'failed',error:message,leaseToken:null,leaseUntil:null}});
   await updateItem(tx,active.itemId,'failed',message,{label:'Unresolved service failure',detail:message});
  });throw error;
 }
}

export async function runServiceFollowup(id:string,engine=adjudicate){
 const scope=workforceScope();
 return prisma.$transaction(async tx=>{
  await lockScope(tx,scope);const control=await tx.workforceControl.findUniqueOrThrow({where:{id:scope}});if(!control.enabled)throw new DeferredJobError('Synthetic operations paused.',new Date(Date.now()+60000));
  const row=await tx.workforceServiceSession.findFirstOrThrow({where:{id,scope}}),source=JSON.parse(row.facts) as ServiceSource;
  const receipts=JSON.parse(row.receipts) as Record<string,unknown>[];
  if(receipts.some(r=>r.tool==='synthetic_retry_result'))return {id,alreadyProcessed:true};
  if(!receipts.some(r=>r.tool==='schedule_synthetic_retry')||!source.eligibleDay||!source.lastFillDay)throw Error('No authorized synthetic retry.');
  const due=new Date(`${source.eligibleDay}T12:00:00Z`);if(due>new Date())throw new DeferredJobError('Retry is not due.',due);
  const ctx=syntheticContext(source.eligibleDay,{id:source.memberId,oop:0});ctx.priorFills=[{drugId:ctx.drug.id,dateOfService:new Date(`${source.lastFillDay}T12:00:00Z`),daysSupply:30,quantityDispensed:30}];
  const outcome=engine(ctx),errors=verifyOutcome(outcome,null,0);
  if(outcome.pharmacyPaidCents!==2000)errors.push('Pharmacy obligation does not match the independent 2000-cent expectation.');
  const result={tool:'synthetic_retry_result',at:new Date().toISOString(),dateOfService:source.eligibleDay,outcome,verificationErrors:errors,accessVerified:errors.length===0,ledger:errors.length?[]:[{account:'sponsor_receivable',amountCents:2000},{account:'pharmacy_payable',amountCents:-2000}],memberOopCents:errors.length?0:500,scope:'Separate synthetic service follow-up; excluded from original daily batch totals; no external cash or pharmacy call.'};
  await tx.workforceServiceSession.update({where:{id},data:{receipts:JSON.stringify([...receipts,result]),outcome:errors.length?'verification_failed':'access_verified'}});
  await updateItem(tx,row.itemId,errors.length?'failed':'review',errors.length?'Scheduled synthetic retry failed verification; remains unresolved.':'Scheduled synthetic retry passed independent price checks. Stored balanced synthetic obligations and member accumulator; member notification still needs review.',{label:'Scheduled retry evidence',detail:JSON.stringify(result)});
  return {id,verified:errors.length===0};
 });
}
