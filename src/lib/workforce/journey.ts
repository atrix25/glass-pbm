import { createServiceSession } from './service-runtime';
import { persistentServiceSource } from './service-facts';
import type { Prisma } from '@/generated/prisma';
import { prisma } from '@/lib/db';
import { adjudicate } from '@/lib/engine/adjudicate';
import type { AdjudicationOutcome } from '@/lib/engine/types';
import { DeferredJobError } from '@/lib/jobs';
import { syntheticContext, verifyOutcome } from './simulation';
import { addDays, dateInNewYork } from './domain';
import { insertItem } from './mutations';
import { lockScope, recordWorkforceEvent } from './activity';
import { workforceScope } from './scope';

type Tx=Prisma.TransactionClient;
type Source={id:string;memberId:string;effectiveDay:string;verified:boolean;authority:string};
function validDay(day:string){return /^\d{4}-\d{2}-\d{2}$/.test(day)&&!Number.isNaN(Date.parse(day))&&new Date(day).toISOString().slice(0,10)===day;}
async function enqueueStep(tx:Tx,id:string,revision:number) {
  await tx.job.upsert({where:{id:`workforce-journey:${id}:${revision}`},create:{id:`workforce-journey:${id}:${revision}`,type:'workforce-journey',payload:JSON.stringify({journeyId:id,revision}),maxAttempts:2,availableAt:new Date(Date.now()+1500)},update:{}});
}
export async function createJourneyInTransaction(tx:Tx,scope:string,day:string) {
  if(!validDay(day))throw Error('Invalid service day.');
  const id=`${scope}:${day}:eligibility-v1`;
  const previous=await tx.workforceJourney.findUnique({where:{id}});if(previous)return previous;
  const item=await insertItem(tx,scope,{dedupeKey:`journey:${day}:eligibility-v1`,kind:'case',capability:'Synthetic eligibility access',title:`Synthetic access: enrollment correction — ${day}`,description:'A fictional member submits a claim with an incorrect future enrollment date. Member service investigates the verified synthetic sponsor feed, eligibility corrects the stored record, the pharmacy retries the claim, and an independent verifier checks access, accumulators and financial entries. No real member, clinical decision, external pharmacy or cash movement.',owner:'Member service agent (rules)',priority:1,stage:'setup',nextStep:'Submit the synthetic claim and investigate the eligibility rejection.'},'Synthetic member scenario');
  const memberId=`journey-member-${day}`;
  const source:Source={id:`synthetic-sponsor-feed:${day}`,memberId,effectiveDay:`${day.slice(0,4)}-01-01`,verified:true,authority:'Verified fictional sponsor enrollment feed; isolated synthetic world only.'};
  const journey=await tx.workforceJourney.create({data:{id,scope,day,itemId:item.id,memberId,source:JSON.stringify(source),enrollment:{create:{memberId,effectiveDay:addDays(day,1)}}}});
  await enqueueStep(tx,id,0);return journey;
}
export async function startEligibilityJourney(day=dateInNewYork()) {
  return prisma.$transaction(async tx=>{
    const scope=workforceScope();await lockScope(tx,scope);
    const control=await tx.workforceControl.findUniqueOrThrow({where:{id:scope}});
    if(!control.enabled)throw Error('Start the synthetic business before running a journey.');
    return createJourneyInTransaction(tx,scope,day);
  });
}

/** Each step commits its own durable state and next job. No state is inferred
 * from a chat response. Retrying an old revision is a read-only no-op. */
export async function advanceEligibilityJourney(id:string,expectedRevision:number,engine=adjudicate) {
  return prisma.$transaction(async tx=>{
    const scope=workforceScope();await lockScope(tx,scope);
    const control=await tx.workforceControl.findUniqueOrThrow({where:{id:scope}});
    if(!control.enabled)throw new DeferredJobError('Synthetic operations are paused.',new Date(Date.now()+60000));
    const row=await tx.workforceJourney.findFirstOrThrow({where:{id,scope},include:{enrollment:true,serviceCase:true,claims:{include:{entries:true},orderBy:{attempt:'asc'}}}});
    if(row.revision!==expectedRevision||['verified','blocked','failed'].includes(row.stage))return {id,stage:row.stage,alreadyAdvanced:true};
    if(!row.enrollment)throw Error('Journey enrollment missing.');
    const source=JSON.parse(row.source) as Source;
    const context=()=>{
      const ctx=syntheticContext(row.day,{id:row.memberId,oop:row.enrollment!.oopCents});
      ctx.eligibility!.effectiveDate=new Date(`${row.enrollment!.effectiveDay}T00:00:00Z`);
      return ctx;
    };
    let next='',owner='',message='',question:string|undefined,verification:unknown;
    let errors:string[]=[];
    if(row.stage==='created') {
      const outcome=engine(context());errors=verifyOutcome(outcome,'67',0);
      await tx.workforceClaim.create({data:{id:`${id}:attempt:0`,journeyId:id,attempt:0,outcome:JSON.stringify(outcome),enrollmentVersion:row.enrollment.version}});
      await tx.workforceServiceCase.create({data:{journeyId:id,status:'open',transcript:JSON.stringify([{actor:'Scripted synthetic member',text:'My prescription was rejected for eligibility. I believe my coverage began this year.'}])}});
      next='rejected';owner='Member service agent (rules)';message=`Stored the initial claim response: ${outcome.responseStatus}, rejection ${outcome.rejectCodes.join(', ')}. Opened a service case; no ledger entries or cash movement.`;
    } else if(row.stage==='rejected') {
      const verified=source.verified===true&&source.memberId===row.memberId&&source.memberId===row.enrollment.memberId&&validDay(source.effectiveDay)&&source.effectiveDay<=row.day;
      await tx.workforceServiceCase.update({where:{journeyId:id},data:{status:verified?'investigated':'blocked',investigation:JSON.stringify({sourceId:source.id,verified,recordedEffectiveDay:row.enrollment.effectiveDay,sourceEffectiveDay:source.effectiveDay,memberMatches:source.memberId===row.memberId})}});
      next=verified?'investigated':'blocked';owner='Eligibility agent (rules)';
      message=verified?`Member service matched the fictional member to verified source ${source.id}. Stored enrollment starts ${row.enrollment.effectiveDay}; the source says ${source.effectiveDay}. Handed the case to eligibility.`:'The source could not verify this member and effective date. No correction was applied.';
      if(!verified)question='Verified enrollment evidence is missing or inconsistent. Supply a source reference for investigation; a Slack answer alone will not change coverage.';
    } else if(row.stage==='investigated') {
      const investigation=JSON.parse(row.serviceCase?.investigation??'{}');
      if(!source.verified||source.memberId!==row.memberId||source.memberId!==row.enrollment.memberId||!validDay(source.effectiveDay)||source.effectiveDay>row.day||!investigation.verified||investigation.sourceId!==source.id||investigation.sourceEffectiveDay!==source.effectiveDay)throw Error('Verified eligibility evidence changed; correction refused.');
      const changed=await tx.workforceEnrollment.updateMany({where:{journeyId:id,version:row.enrollment.version,effectiveDay:row.enrollment.effectiveDay},data:{effectiveDay:source.effectiveDay,version:{increment:1},correctionEvidence:JSON.stringify({sourceId:source.id,before:row.enrollment.effectiveDay,after:source.effectiveDay,authority:source.authority})}});
      if(changed.count!==1)throw Error('Enrollment changed during correction.');
      next='corrected';owner='Synthetic pharmacy adapter (rules)';message=`Eligibility persisted the evidence-backed correction: ${row.enrollment.effectiveDay} → ${source.effectiveDay}. Enrollment version ${row.enrollment.version+1}. Handed off for a claim retry using a fresh database read.`;
    } else if(row.stage==='corrected') {
      const outcome=engine(context());errors=verifyOutcome(outcome,null,0);
      const claimId=`${id}:attempt:1`;
      await tx.workforceClaim.create({data:{id:claimId,journeyId:id,attempt:1,outcome:JSON.stringify(outcome),enrollmentVersion:row.enrollment.version}});
      if(!errors.length) {
        await tx.workforceLedgerEntry.createMany({data:[{id:`${claimId}:receivable`,claimId,account:'sponsor_receivable',amountCents:outcome.planPaidCents},{id:`${claimId}:payable`,claimId,account:'pharmacy_payable',amountCents:-outcome.pharmacyPaidCents}]});
        await tx.workforceEnrollment.update({where:{journeyId:id},data:{oopCents:{increment:outcome.patientPayCents}}});
      }
      next='paid';owner='Independent journey verifier (rules)';message=`Stored retry response ${outcome.responseStatus}: member ${outcome.patientPayCents}¢, plan ${outcome.planPaidCents}¢. ${errors.length?'Financial posting withheld because the outcome did not match the fixture.':'Recorded synthetic receivable/payable and member accumulator once.'} Case remains open pending independent verification.`;
    } else if(row.stage==='paid') {
      const first=row.claims.find(c=>c.attempt===0),last=row.claims.find(c=>c.attempt===1);
      const initial=first?JSON.parse(first.outcome) as AdjudicationOutcome:null;
      const paid=last?JSON.parse(last.outcome) as AdjudicationOutcome:null;
      // Fixed, independent fixture expectations, not another engine invocation.
      if(row.claims.length!==2||!initial||initial.responseStatus!=='R'||!initial.rejectCodes.includes('67')||initial.planPaidCents!==0||initial.patientPayCents!==0||initial.pharmacyPaidCents!==0)errors.push('Expected exactly one eligibility rejection and one retry.');
      if(!paid||paid.responseStatus!=='P'||paid.totalAllowedCents!==2500||paid.totalBilledCents!==2500||paid.patientPayCents!==500||paid.planPaidCents!==2000||paid.pharmacyPaidCents!==2000)errors.push('Retry does not match the independently specified $25 allowed / $5 member / $20 plan and pharmacy obligation.');
      if(row.enrollment.effectiveDay!==`${row.day.slice(0,4)}-01-01`||row.enrollment.version!==1||row.enrollment.oopCents!==500||last?.enrollmentVersion!==1)errors.push('Persisted enrollment, version or member accumulator does not reconcile.');
      const entries=last?.entries??[];
      if(first?.entries.length||entries.length!==2||entries.find(e=>e.account==='sponsor_receivable')?.amountCents!==2000||entries.find(e=>e.account==='pharmacy_payable')?.amountCents!==-2000||entries.reduce((n,e)=>n+e.amountCents,0)!==0)errors.push('Synthetic double-entry obligation ledger does not reconcile.');
      if(!row.serviceCase?.investigation||!row.enrollment.correctionEvidence)errors.push('Investigation or correction evidence missing.');
      verification={checkedAt:new Date().toISOString(),passed:!errors.length,errors,claims:row.claims.map(c=>c.id),enrollmentVersion:row.enrollment.version,memberOopCents:row.enrollment.oopCents,ledgerEntryIds:entries.map(e=>e.id),expected:{allowedCents:2500,memberCents:500,planReceivableCents:2000,pharmacyPayableCents:2000},scope:'Additional isolated synthetic journey; no real pharmacy call or cash movement.'};
      next='verified';owner='Member service agent (rules)';message='Independent verification passed: persisted enrollment, rejected attempt, paid retry, member accumulator and balanced obligations reconcile. Closed the service case with the paid claim ID. Synthetic access restored; no cash moved.';
      if(!errors.length)await tx.workforceServiceCase.update({where:{journeyId:id},data:{status:'resolved',resolvedClaimId:last!.id,closedAt:new Date()}});
    } else throw Error('Unknown journey stage.');
    if(errors.length) {
      next='failed';owner='Independent journey verifier (rules)';message=`Journey verification failed; case remains unresolved. ${errors.join(' ')}`;
      verification={passed:false,errors};
      await insertItem(tx,scope,{dedupeKey:`journey-bug:${row.day}:${row.stage}`,kind:'bug',capability:'Eligibility journey correctness',title:`Synthetic eligibility journey mismatch — ${row.day}`,description:message,priority:0,evidence:[{label:'Persistent reproduction',detail:JSON.stringify({journeyId:id,stage:row.stage,errors})}]},owner);
    }
    const item=await tx.workforceItem.findUniqueOrThrow({where:{id:row.itemId}});
    const evidence=JSON.parse(item.evidence);
    if(verification)evidence.push({label:'Independent persisted journey verification',detail:JSON.stringify(verification)});
    await tx.workforceItem.update({where:{id:item.id},data:{owner,stage:next==='verified'?'review':next==='paid'?'verifying':'implementing',nextStep:next==='verified'?'Inspect verification evidence; service conversation dispatched.':next==='paid'?'Verify persisted claim, accumulator and ledger.':next==='blocked'?'Answer the recorded source-evidence question.':next==='failed'?'Investigate the recorded verification failure.':'Execute the next recorded eligibility journey step.',status:next==='verified'?'done':next==='blocked'?'needs_input':next==='failed'?'failed':'in_progress',question:question??null,revision:{increment:1},leaseUntil:['verified','blocked','failed'].includes(next)?null:new Date(Date.now()+2*3600000),evidence:JSON.stringify(evidence)}});
    await recordWorkforceEvent(tx,item.id,owner,message);
    const updated=await tx.workforceJourney.update({where:{id},data:{stage:next,revision:{increment:1},...(verification?{verification:JSON.stringify(verification)}:{})}});
    if(['verified','blocked'].includes(next)){const serviceCase=await tx.workforceServiceCase.findUnique({where:{journeyId:id}});await createServiceSession(tx,scope,persistentServiceSource({...updated,serviceCase}));}
    if(!['verified','blocked','failed'].includes(next))await enqueueStep(tx,id,updated.revision);
    return {id,stage:next,revision:updated.revision};
  },{timeout:15000,maxWait:20000});
}
