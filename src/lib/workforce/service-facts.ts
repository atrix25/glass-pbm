import {adjudicate} from '@/lib/engine/adjudicate';
import {syntheticContext,type WorldEvent} from './simulation';
import {batchContacts} from './call-report';
import {addDays} from './domain';
import type {ServiceFact} from '@/lib/agents/member-service/synthetic';

export type ServiceSource={contactId:string;day:string;scenario:string;memberId:string;memberText:string;facts:ServiceFact[];accessVerified:boolean;eligibleDay?:string;lastFillDay?:string;sourceVersion:number};
export function serviceSource(day:string,events:WorldEvent[],contactId:string,sourceVersion:number):ServiceSource {
 if(sourceVersion!==1&&sourceVersion!==2)throw Error('Unsupported synthetic scenario version; no policy assumptions made.');
 const call=events.find(e=>e.id===contactId&&e.kind==='member_call');if(!call)throw Error('Contact not found.');
 const timeline=events.filter(e=>e.journey===call.journey),received=timeline.find(e=>e.kind==='claim_received'),claim=timeline.find(e=>e.id===call.data.claimEventId&&e.kind==='claim_adjudicated');
 if(sourceVersion===2&&received?.data.sourceVersion!==2)throw Error('Scenario version 2 contact source snapshot is missing.');
 if(!received||!claim||claim.data.checksPassed!==true)throw Error('Claim evidence is missing or failed its independent checks.');
 const scenario=String(call.data.scenario),memberId=String(received.data.memberId);
 const c=batchContacts(day,events).find(c=>c.id===contactId)!;
 const source:ServiceSource={contactId,day,scenario,memberId,memberText:call.detail,sourceVersion,facts:[
  {id:'claim',text:`Recorded contact ${contactId}, scenario ${scenario}, initial claim status ${claim.data.status}, rejection ${JSON.stringify(claim.data.rejectCodes)}.`},
  {id:'outcome',text:`Access outcome before this service interaction: ${c.outcome}. Recorded workflow action: ${c.action}. This is a separate service interaction started after the stored scenario.`},
  {id:'authority',text:'Fictional member and pharmacy only. No clinical approval, benefit override, external phone call, real payment or prescriber notification is authorized.'}
 ],accessVerified:c.outcome==='verified resolved'};
 const lifecycle=timeline.find(e=>e.kind==='lifecycle_source');
 if(lifecycle)source.facts.push({id:'lifecycle-source',text:`Recorded fictional coverage and prescription input: ${JSON.stringify(lifecycle.data)}. Future effective dates are not current coverage; a fill gap does not prove medication consumption or clinical nonadherence.`});
 if(scenario==='refill_early'){
  const ctx=syntheticContext(day,{id:memberId,oop:Number(received.data.fixtureOopCents??0)});
  const lastFillDay=addDays(day,-5);ctx.priorFills=[{drugId:ctx.drug.id,dateOfService:new Date(`${lastFillDay}T12:00:00Z`),daysSupply:30,quantityDispensed:30}];
  const out=adjudicate(ctx),trace=out.trace.find(t=>t.ruleId==='um.refill-too-soon');
  const output=trace?.output as {eligibleRefillDate?:string}|undefined;
  if(out.responseStatus!=='R'||!out.rejectCodes.includes('79')||!output?.eligibleRefillDate)throw Error('Versioned refill fixture does not reproduce the recorded rejection.');
  source.eligibleDay=output.eligibleRefillDate;source.lastFillDay=lastFillDay;
  source.facts.push({id:'refill-policy',text:`Version 1 synthetic fixture reconstructed and checked by the adjudication engine: prior fill ${lastFillDay}, 30-day supply, 75% refill threshold. ${trace!.detail} This is fixture policy, not a clinical instruction or real member history.`});
 }
 const review:Record<string,string>={prior_auth:'Prior authorization is required. No clinical approval or prescriber response is recorded. An internal review can be prepared; access remains unresolved.',quantity_limit:'The fixture quantity limit blocked this claim. An internal benefit/clinical review can be prepared. No quantity exception is approved.',excluded:'The fixture plan excludes this benefit. An internal benefit review can be prepared. No coverage exception is approved.'};
 if(review[scenario])source.facts.push({id:'review-policy',text:review[scenario]});
 return source;
}
export function followupQuestion(source:ServiceSource){
 if(source.accessVerified)return 'Thank you. Can you confirm what was actually completed and whether anything remains open?';
 if(source.scenario==='refill_early')return `I have enough medicine until ${source.eligibleDay}. Please arrange the synthetic retry for that date, and tell me what is still pending.`;
 return 'Please prepare the review request. Tell me what remains unresolved; I understand this is not an approval.';
}

export function persistentServiceSource(row:{itemId:string;day:string;memberId:string;stage:string;verification:string|null;serviceCase:{transcript:string}|null}):ServiceSource{
 if(!['verified','blocked'].includes(row.stage)||!row.serviceCase)throw Error('Persistent journey evidence is not ready for service.');
 const verification=JSON.parse(row.verification??'null'),accessVerified=row.stage==='verified'&&verification?.passed===true;
 if(row.stage==='verified'&&!accessVerified)throw Error('Persistent journey verification missing.');
 const transcript=JSON.parse(row.serviceCase.transcript) as {text:string}[];
 return {contactId:row.itemId,day:row.day,scenario:'eligibility',memberId:row.memberId,memberText:transcript[0]?.text??'Please explain the eligibility problem.',sourceVersion:1,accessVerified,facts:[
  {id:'claim',text:`Persistent synthetic eligibility contact ${row.itemId}. Stage: ${row.stage}.`},
  {id:'outcome',text:accessVerified?'The evidence-backed enrollment correction and paid retry already passed independent persisted-claim, accumulator and balanced-ledger checks before this service interaction. No new prescription fill is performed by this conversation.':'Eligibility source evidence is missing or inconsistent. Coverage has not been corrected; access remains unresolved.'},
  {id:'authority',text:'Fictional member and pharmacy only. Internal reviews can be prepared; no real clinical decision, external notification, cash movement or unverified benefit override.'}
 ]};
}
