import { adjudicate } from '@/lib/engine/adjudicate';
import { atPlus, claimContext, dateKey, expectedClaim, verifyClaim, verifyJournal, type Member, type Claim, type Journal, type Scenario, type Provenance } from './domain';
import { createRecord, change, dataOf, event, key, qa, task, type Tx } from './store';
import type { SimulationRecord } from '@/generated/prisma';

export async function journal(tx:Tx,source:SimulationRecord,suffix:string,entries:Journal['entries'],at:Date,memo:string){
 const value={sourceId:source.id,entries,memo};if(!verifyJournal(value))throw Error('Unbalanced synthetic journal.');
 return createRecord(tx,{id:key(source.environmentId,`journal:${source.id}:${suffix}`),environmentId:source.environmentId,kind:'journal',parentId:source.id,memberId:source.memberId??undefined,employerId:source.employerId??undefined,status:'balanced',at,provenance:source.provenance as Provenance,data:value});
}
export async function ensureMember(tx:Tx,environment:string,n:number,at:Date,provenance:Provenance){
 const number=((n%250000)+250000)%250000,employer=number%10,id=key(environment,`member:${number}`),employerId=key(environment,`employer:${employer}`);
 await createRecord(tx,{id:employerId,environmentId:environment,kind:'employer',status:'active',at,provenance,data:{name:`Fictional Employer ${employer+1}`,contractVersion:1,coveredLives:25000}});
 await createRecord(tx,{id:key(environment,`contract:${employer}`),environmentId:environment,kind:'contract',parentId:employerId,employerId,status:'active',at,provenance,data:{version:1,effectiveFrom:'2020-01-01',pricing:'Lesser of submitted ingredient plus 100 cents or pharmacy cash price; pass-through',memberCopayCents:500,oopLimitCents:100000,rebatePerEligibleClaimCents:200,rebateGuaranteeCents:200,rebatePassThroughBps:10000,feePerClaimCents:50,benefitVariants:{standard:{copayCents:500},deductible:{deductibleCents:100000,copayCents:500},coinsurance:{rateBps:2000},zero_copay:{copayCents:0},routine90:{maxDays:90,copayCents:500},specialty:{designatedChannel:true,copayCents:500}},invoiceDays:1,paymentDays:14,rebateDays:60,fictional:true}});
 return createRecord(tx,{id,environmentId:environment,kind:'member',employerId,status:'active',at,provenance,data:{number,name:`Fictional Member ${number+1}`,employer,personCode:number%4===0?'02':'01',oop:0,deductible:0,year:dateKey(at).slice(0,4),enrollment:{effectiveFrom:'2020-01-01T00:00:00.000Z',version:0,missing:false},fills:[]} satisfies Member});
}
export async function submitClaim(tx:Tx,environment:string,identity:string,n:number,scenario:Scenario,at:Date,provenance:Provenance,previous?:SimulationRecord){
 const id=key(environment,identity),old=await tx.simulationRecord.findUnique({where:{id}});if(old)return old;
 const m=previous?await tx.simulationRecord.findUniqueOrThrow({where:{id:previous.memberId!}}):await ensureMember(tx,environment,n,at,provenance);
 const member=dataOf<Member>(m),prior=previous?dataOf<Claim>(previous):null;
 if(!previous&&['eligibility','late_feed','retroactive_feed','missing_enrollment'].includes(scenario)){
  member.enrollment={effectiveFrom:atPlus(at,1).toISOString(),version:(member.enrollment?.version??0)+1,missing:scenario==='missing_enrollment'};
  await change(tx,m,member.enrollment.missing?'enrollment_missing':'future_enrollment',member,at,'Injected sponsor enrollment scenario');
 }
 if(previous&&['eligibility','late_feed','retroactive_feed','missing_enrollment'].includes(scenario)&&(!member.enrollment?.sourceId||member.enrollment.missing||new Date(member.enrollment.effectiveFrom)>at))throw Error('Retry requires a persisted, evidenced enrollment correction.');
 if(previous&&(scenario.startsWith('pa_')||scenario.startsWith('appeal_'))){
  const approvals=await tx.simulationRecord.findMany({where:{environmentId:environment,memberId:m.id,kind:{in:['pa','appeal']},status:'approved'}});
  if(!approvals.some(p=>{const d=dataOf<{claimId:string;approvedUntil?:string}>(p);return d.claimId===previous.id&&d.approvedUntil&&new Date(d.approvedUntil)>=at;}))throw Error('Retry requires a current persisted approval for this claim.');
 }

 const ctx=claimContext(at,member,scenario,!!previous);
 await createRecord(tx,{id:key(environment,ctx.plan.id),environmentId:environment,kind:'benefit',parentId:key(environment,`contract:${member.employer}`),employerId:m.employerId!,status:'active',at,provenance,data:{...ctx.plan,version:1,effectiveFrom:'2020-01-01'}});
 await createRecord(tx,{id:key(environment,ctx.drug.id),environmentId:environment,kind:'drug',status:'active',at,provenance,data:{...ctx.drug,formulary:ctx.formularyEntry,version:1}});
 await createRecord(tx,{id:key(environment,`pharmacy:${member.employer}:${scenario==='network'?'outside':'inside'}`),environmentId:environment,kind:'pharmacy',employerId:m.employerId!,status:ctx.pharmacy.inNetwork?'participating':'out_of_network',at,provenance,data:{...ctx.pharmacy,networkVersion:1}});
 await createRecord(tx,{id:key(environment,`prescriber:${member.employer}`),environmentId:environment,kind:'prescriber',status:'active',at,provenance,data:{npi:ctx.request.prescriberNpi,name:`Fictional Prescriber ${member.employer+1}`}});
 const expected=expectedClaim(ctx),outcome=adjudicate(ctx),findings=verifyClaim(outcome,expected);
 if(!previous&&['oop_boundary','early_refill'].includes(scenario))await createRecord(tx,{id:key(environment,`opening-evidence:${id}`),environmentId:environment,kind:'feed',parentId:id,memberId:m.id,employerId:m.employerId!,status:'fixture_opening_balance',at,provenance,data:{source:'Versioned synthetic opening-history fixture; not derived from processed claims',scenario,accumulators:ctx.accumulators,priorFills:ctx.priorFills}});

 const deductibleDelta=Math.round((outcome.costShare?.appliedToDeductibleMicros??0)/10000);
 const claim:Claim={scenario,version:1,memberId:m.id,contractId:key(environment,`contract:${member.employer}`),attempt:(prior?.attempt??-1)+1,originalId:previous?.id,input:ctx,outcome,expected,findings,startingOop:ctx.accumulators.rxOopAccumulatedCents,startingDeductible:ctx.accumulators.deductibleAccumulatedCents,oopDelta:outcome.patientPayCents,deductibleDelta,corrected:!!previous,accessVerified:false,reversed:false};
 if(deductibleDelta!==expected.deductible)findings.push(`Deductible credit expected ${expected.deductible}, observed ${deductibleDelta}.`);
 const row=await createRecord(tx,{id,environmentId:environment,kind:'claim',parentId:previous?.id,memberId:m.id,employerId:m.employerId!,status:findings.length?'verification_failed':outcome.responseStatus==='P'?'adjudicated_payable':'rejected',at,provenance,data:claim});
 await qa(tx,row,findings,at);
 if(outcome.responseStatus==='P'&&!findings.length){
  const next:Member={...member,year:dateKey(at).slice(0,4),oop:claim.startingOop+outcome.patientPayCents,deductible:claim.startingDeductible+deductibleDelta,fills:[...member.fills,{claimId:id,drugId:ctx.drug.id,at:at.toISOString(),days:ctx.request.daysSupply}].slice(-100)};
  await change(tx,m,'active',next,at,'Accumulator posting');
  await journal(tx,row,'adjudication',[{account:'employer_receivable',cents:outcome.planPaidCents},{account:'pharmacy_payable',cents:-outcome.planPaidCents}],at,'Claim obligation; no cash or dispensing implied.');
  await task(tx,row,'dispense',new Date(at.getTime()+30*60000));
  await task(tx,row,'invoice',atPlus(at,1));
  await task(tx,row,'rebate',atPlus(at,30));
  if(['reversal','rebill'].includes(scenario))await task(tx,row,'reverse',new Date(at.getTime()+60*60000));
  if(scenario==='post_invoice_reversal')await task(tx,row,'reverse',atPlus(at,20));
 }else if(outcome.responseStatus==='R'){
  const issue=await createRecord(tx,{id:key(environment,`case:${id}`),environmentId:environment,kind:'case',parentId:id,memberId:m.id,employerId:m.employerId!,status:'open',at,provenance,data:{claimId:id,reason:scenario,owner:'Member service',accessVerified:false,contacts:0}});
  if(scenario.startsWith('pa_')||scenario.startsWith('appeal_')||scenario==='clinical_review')await task(tx,issue,'pa_intake',new Date(at.getTime()+20*60000));
  if(['late_feed','retroactive_feed'].includes(scenario))await task(tx,issue,'eligibility_review',atPlus(at,1));
 }
 await event(tx,row,'claim_checked','Independent contract verifier',at,{expected,findings});return row;
}
export async function reverseClaim(tx:Tx,row:SimulationRecord,at:Date){
 const claim=dataOf<Claim>(row);if(claim.reversed||claim.outcome.responseStatus!=='P'||claim.findings.length)return;
 const memberRow=await tx.simulationRecord.findUniqueOrThrow({where:{id:row.memberId!}}),member=dataOf<Member>(memberRow);
 if(member.year===dateKey(row.occurredAt).slice(0,4)){
  if(member.oop<claim.oopDelta||member.deductible<claim.deductibleDelta)throw Error('Reversal would corrupt accumulators.');
  member.oop-=claim.oopDelta;member.deductible-=claim.deductibleDelta;
 }
 member.fills=member.fills.filter(fill=>fill.claimId!==row.id);
 await change(tx,memberRow,'active',member,at,'Reversal');
 await journal(tx,row,'reversal',[{account:'employer_receivable',cents:-claim.outcome.planPaidCents},{account:'pharmacy_payable',cents:claim.outcome.planPaidCents}],at,'Reversal offsets claim obligation.');
 const reversed=await change(tx,row,'reversed',{...claim,reversed:true,accessVerified:false},at);
 await task(tx,reversed,'invoice',at, 'business','credit');
 await task(tx,reversed,'rebate',at,'business','credit');
 const cases=await tx.simulationRecord.findMany({where:{environmentId:row.environmentId,kind:'case',OR:[{parentId:row.id},{memberId:row.memberId,status:'resolved'}]}});
 for(const issue of cases){const d=dataOf<Record<string,unknown>>(issue);if(d.resolvedClaimId===row.id||issue.parentId===row.id)await change(tx,issue,'open',{...d,accessVerified:false,reason:'Claim reversed; access requires re-verification.'},at);}
 if(claim.scenario==='rebill')await submitClaim(tx,row.environmentId,`rebill:${row.id}`,0,'routine',at,row.provenance as Provenance,row);
}
