import type { SimulationRecord } from '@/generated/prisma';
import { determinePA } from '@/lib/pa/engine';
import type { CriteriaTreeDef } from '@/lib/pa/criteria';
import { atPlus, DAY, expectedClaim, hydrateContext, verifyClaim, type Claim, type Conversation, type Member, type Provenance } from './domain';
import { createRecord, change, dataOf, event, hasVerifiedAccess, key, qa, task, taskKey, type Tx } from './store';
import { reverseClaim, submitClaim } from './claims';
import { processFinance } from './finance';

export const syntheticCriteria:CriteriaTreeDef={id:'fictional-pa-v1',name:'Fictional documented trial requirement',scopeLabel:'Synthetic simulation only',drugPatterns:['FICTIONAL'],formId:'fictional-v1',url:'',defaultApprovalDays:180,startStep:1,steps:[{step:1,question:'Does the submitted fictional record document the required prior trial?',predicate:'request.answerYes',args:{field:'priorTrial'},citation:'Fictional contract criteria v1; not clinical guidance',yes:{outcome:'approve',days:180},no:{outcome:'deny',reason:'Required fictional trial is not documented.'}}]};
type Issue={claimId:string;reason:string;owner:string;accessVerified:boolean;resolvedClaimId?:string;contacts:number};
type PA={caseId:string;claimId:string;documents:{id:string;text:string;priorTrial:boolean|null;conflict:boolean}[];decision?:ReturnType<typeof determinePA>;reviewer:string;criteriaVersion:string;expectedApproval:boolean;approvedUntil?:string};

export async function verifyAccess(tx:Tx,row:SimulationRecord,at:Date){
 const claim=dataOf<Claim>(row);if(claim.reversed||claim.findings.length||claim.outcome.responseStatus!=='P')return;
 const member=dataOf<Member>(await tx.simulationRecord.findUniqueOrThrow({where:{id:claim.memberId}}));
 const posting=await tx.simulationRecord.findUnique({where:{id:key(row.environmentId,`journal:${row.id}:adjudication`)}});
 const entries=posting?dataOf<{entries:{account:string;cents:number}[]}>(posting).entries:[];
 const independentlyExpected=expectedClaim(hydrateContext(claim.input));
 const findings:string[]=verifyClaim(claim.outcome,independentlyExpected);
 if(!member.fills.some(fill=>fill.claimId===row.id))findings.push('Persisted fill is missing.');
 if(member.year===row.occurredAt.toISOString().slice(0,4)&&member.oop<claim.startingOop+claim.oopDelta)findings.push('Persisted accumulator does not corroborate claim.');
 if(entries.length!==2||!entries.some(e=>e.account==='employer_receivable'&&e.cents===claim.expected.plan)||!entries.some(e=>e.account==='pharmacy_payable'&&e.cents===-claim.expected.plan))findings.push('Persisted claim obligations do not match independent expectation.');
 if(findings.length){await qa(tx,row,findings,at);await change(tx,row,'verification_failed',{...claim,findings:[...claim.findings,...findings]},at);return;}
 await change(tx,row,'access_verified',{...claim,accessVerified:true},at,'Independent access verifier');
 await event(tx,row,'synthetic_dispense_confirmed','Simulated pharmacy',at,{claimId:row.id,notRealDispensing:true,financialChecks:'passed'});
 const root=claim.originalId??row.id;
 const issues=await tx.simulationRecord.findMany({where:{environmentId:row.environmentId,kind:'case',parentId:root}});
 for(const issue of issues){await change(tx,issue,'resolved',{...dataOf<Issue>(issue),resolvedClaimId:row.id,accessVerified:true},at,'Independent access verifier');
  const conversations=await tx.simulationRecord.findMany({
   where:{environmentId:row.environmentId,kind:'conversation',parentId:issue.id},
   orderBy:[{occurredAt:'desc'},{id:'desc'}],
  });
  const source=conversations.find(contact=>!dataOf<Conversation>(contact).accessCallback);
  if(source)await task(tx,source,'callback',at,'business',row.id);
 }
}
async function queueAccessCallback(tx:Tx,source:SimulationRecord,at:Date,taskId?:string){
 const environment=source.environmentId;
 const original=dataOf<Conversation>(source);
 if(original.accessCallback)return;
 const issue=await tx.simulationRecord.findFirstOrThrow({where:{id:original.caseId,environmentId:environment,kind:'case'}});
 const claimId=dataOf<Issue>(issue).resolvedClaimId;
 if(!claimId)return;
 if(taskId&&taskId!==taskKey(source,'callback',claimId))return;
 const claim=await tx.simulationRecord.findFirst({where:{id:claimId,environmentId:environment,kind:'claim'}});
 if(!claim||!hasVerifiedAccess(issue,claim))return;
 const data:Conversation={
  claimId:original.claimId,caseId:issue.id,callerType:original.callerType,persona:original.persona,
  serviceVariant:original.serviceVariant,phase:'agent',exchanges:0,messages:[],receipts:[],runs:[],evaluations:[],
  accessCallback:{sourceContactId:source.id,verifiedClaimId:claim.id},
 };
 const callback=await createRecord(tx,{
  id:key(environment,`access-callback:${issue.id}:${claim.id}`),environmentId:environment,kind:'conversation',
  status:'queued',at,provenance:source.provenance as Provenance,parentId:issue.id,
  memberId:source.memberId!,employerId:source.employerId!,data,
 });
 await task(tx,callback,'conversation',at,'ai');
}
export async function processBusiness(tx:Tx,row:SimulationRecord,action:string,at:Date,taskId?:string){
 const environment=row.environmentId,provenance=row.provenance as Provenance;
 // A delayed request must not overwrite a later, independently verified retry.
 // Reversals clear accessVerified and therefore still permit investigation.
 if(['eligibility_review','pa_intake','followup_retry','pa_decide','appeal_intake','appeal_decide'].includes(action)){
  const caseId=row.kind==='case'?row.id:dataOf<PA>(row).caseId;
  const issue=caseId?await tx.simulationRecord.findUnique({where:{id:caseId}}):null;
  const d=issue?dataOf<Issue>(issue):null;
  if(issue?.environmentId===environment&&d?.accessVerified&&d.resolvedClaimId){
   const resolved=await tx.simulationRecord.findUnique({where:{id:d.resolvedClaimId}});
   if(resolved&&hasVerifiedAccess(issue,resolved)){
    await event(tx,row,'obsolete_request_skipped','Business workflow',at,{action,caseId:issue.id,resolvedClaimId:resolved.id,reason:'Access already independently verified.'});
    return;
   }
  }
 }
 if(action==='dispense')return verifyAccess(tx,row,at);
 if(action==='reverse')return reverseClaim(tx,row,at);
 if(['invoice','collect','remit','rebate','rebate_receive','close_period','resolve_variance'].includes(action))return processFinance(tx,row,action,at);
 if(action==='callback'){
  return queueAccessCallback(tx,row,at,taskId);
 }
 if(action==='eligibility_review'){
  const issue=dataOf<Issue>(row),claimRow=await tx.simulationRecord.findUniqueOrThrow({where:{id:issue.claimId}}),claim=dataOf<Claim>(claimRow);
  if(claim.scenario==='missing_enrollment'){await change(tx,row,'blocked_missing_evidence',{...issue,owner:'Enrollment investigator'},at);return;}
  if(!['eligibility','late_feed','retroactive_feed','network'].includes(claim.scenario)){await change(tx,row,'review_pending',{...issue,owner:'Benefit reviewer'},at);return;}
  const feed=await createRecord(tx,{id:key(environment,`feed:${row.id}`),environmentId:environment,kind:'feed',parentId:row.id,memberId:row.memberId!,employerId:row.employerId!,status:'verified',at,provenance,data:{source:claim.scenario==='network'?'Fictional network directory':'Fictional sponsor enrollment feed',memberId:row.memberId,effectiveFrom:claimRow.occurredAt.toISOString(),version:1,correctionSupported:true}});
  if(claim.scenario!=='network'){
   const memberRow=await tx.simulationRecord.findUniqueOrThrow({where:{id:row.memberId!}}),member=dataOf<Member>(memberRow);
   await change(tx,memberRow,'active',{...member,enrollment:{effectiveFrom:claimRow.occurredAt.toISOString(),missing:false,version:(member.enrollment?.version??0)+1,sourceId:feed.id}},at,'Verified sponsor feed correction');
  }
  await change(tx,row,'retry_pending',{...issue,sourceEvidenceId:feed.id,owner:'Claims operations'},at);
  await submitClaim(tx,environment,`retry:${claimRow.id}`,0,claim.scenario,at,provenance,claimRow);return;
 }
 if(action==='pa_intake'){
  const issue=dataOf<Issue>(row),claim=dataOf<Claim>(await tx.simulationRecord.findUniqueOrThrow({where:{id:issue.claimId}}));
  const pa=await createRecord(tx,{id:key(environment,`pa:${row.id}`),environmentId:environment,kind:'pa',parentId:row.id,memberId:row.memberId!,employerId:row.employerId!,status:'awaiting_documents',at,provenance,dueAt:atPlus(at,3),data:{caseId:row.id,claimId:issue.claimId,documents:[],reviewer:'Simulated clinical reviewer',criteriaVersion:syntheticCriteria.id,expectedApproval:!['pa_deny','appeal_overturn','appeal_upheld','clinical_review'].includes(claim.scenario)} satisfies PA});
  await change(tx,row,'review_pending',{...issue,owner:'PA intake',paId:pa.id},at);
  await task(tx,pa,'pa_documents',atPlus(at,claim.scenario==='pa_missing'?2:0.25));return;
 }
 if(action==='pa_documents'){
  const pa=dataOf<PA>(row),claim=dataOf<Claim>(await tx.simulationRecord.findUniqueOrThrow({where:{id:pa.claimId}}));
  if(claim.scenario==='clinical_review'){await change(tx,row,'awaiting_specialist',pa,at);return;}
  const conflict=claim.scenario==='pa_conflict';
  const next={...pa,documents:[{id:`document-${row.id}`,text:conflict?'Two fictional notes disagree about the required trial.':pa.expectedApproval?'Fictional chart documents completion of the required prior trial.':'Fictional chart states the required prior trial has not occurred.',priorTrial:conflict?null:pa.expectedApproval,conflict}]};
  await change(tx,row,conflict?'conflicting_evidence':'ready_for_review',next,at,'Simulated prescriber');
  if(!conflict)await task(tx,row,'pa_decide',atPlus(at,0.25));return;
 }
 if(action==='pa_decide'||action==='appeal_decide'){
  const pa=dataOf<PA>(row);if(!pa.documents.length||pa.documents.some(d=>d.conflict||d.priorTrial===null))throw Error('Clinical determination requires unambiguous evidence.');
  const decision=determinePA(syntheticCriteria,{answers:{priorTrial:pa.documents[0].priorTrial},memberDiagnosisCodes:[],filledDrugNames:[]});
  if((decision.outcome==='Approved')!==pa.expectedApproval)throw Error('Independent scenario reviewer disagrees with criteria traversal.');
  const next={...pa,decision,...(decision.outcome==='Approved'?{approvedUntil:atPlus(at,180).toISOString()}:{})};
  await change(tx,row,decision.outcome.toLowerCase(),next,at,'Simulated clinical reviewer');
  const issue=await tx.simulationRecord.findUniqueOrThrow({where:{id:pa.caseId}}),claimRow=await tx.simulationRecord.findUniqueOrThrow({where:{id:pa.claimId}}),claim=dataOf<Claim>(claimRow);
  await event(tx,row,'decision_notification','Synthetic notification adapter',at,{caseId:issue.id,decision:decision.outcome,externalNotificationSent:false});
  if(decision.outcome==='Approved'){
   await change(tx,issue,'retry_pending',{...dataOf<Issue>(issue),decisionId:row.id},at);
   await submitClaim(tx,environment,`retry:${claimRow.id}`,0,claim.scenario,at,provenance,claimRow);
   await task(tx,row,'pa_expire',atPlus(at,180));
  }else{
   await change(tx,issue,'denied_unresolved',{...dataOf<Issue>(issue),decisionId:row.id},at);
   if(action!=='appeal_decide'&&claim.scenario.startsWith('appeal_'))await task(tx,row,'appeal_intake',atPlus(at,1));
  }return;
 }
 if(action==='appeal_intake'){
  const pa=dataOf<PA>(row),claim=dataOf<Claim>(await tx.simulationRecord.findUniqueOrThrow({where:{id:pa.claimId}}));
  const overturn=claim.scenario==='appeal_overturn';
  const appeal=await createRecord(tx,{id:key(environment,`appeal:${row.id}`),environmentId:environment,kind:'appeal',parentId:row.id,memberId:row.memberId!,employerId:row.employerId!,status:'review_pending',at,dueAt:atPlus(at,7),provenance,data:{...pa,decision:undefined,expectedApproval:overturn,reviewer:'Independent simulated appeal reviewer',documents:[{id:`appeal-evidence-${row.id}`,text:overturn?'Additional fictional documentation establishes the required trial.':'Additional fictional documentation still does not establish the required trial.',priorTrial:overturn,conflict:false}]}});
  await task(tx,appeal,'appeal_decide',atPlus(at,2));return;
 }
 if(action==='pa_expire'){await change(tx,row,'expired',dataOf<PA>(row),at);return;}
 if(action==='followup_retry'){
  const issue=dataOf<Issue>(row),claimRow=await tx.simulationRecord.findUniqueOrThrow({where:{id:issue.claimId}}),claim=dataOf<Claim>(claimRow);
  if(claim.scenario!=='early_refill'||at.getTime()<claimRow.occurredAt.getTime()+18*DAY)throw Error('Refill is not yet eligible.');
  await submitClaim(tx,environment,`retry:${claimRow.id}`,0,claim.scenario,at,provenance,claimRow);return;
 }
 throw Error(`Unsupported simulation action: ${action}`);
}
