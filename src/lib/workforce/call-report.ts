import type { WorldEvent } from './simulation';

export type Contact = {
 id:string; day:string; occurredAt?:string; reason:string; source:'daily scenario'|'persistent journey';
 service?:{status:string;modelReplies:number;itemId:string;outcome:string;startedAt:string};
 owner:string; outcome:'verified resolved'|'open'|'unverified'; action:string;
 evidence:string[]; transcript:string[]; retries:number; routed:boolean; link?:string;
};
const reasons:Record<string,string>={eligibility:'Eligibility / coverage date',prior_auth:'Prior authorization',quantity_limit:'Quantity limit',refill_early:'Refill too soon',network:'Out-of-network pharmacy',excluded:'Benefit exclusion'};
export function batchContacts(day:string,events:WorldEvent[]):Contact[]{
 const groups=new Map<string,WorldEvent[]>();
 for(const e of events){const list=groups.get(e.journey)??[];list.push(e);groups.set(e.journey,list);}
 return events.filter(e=>e.kind==='member_call').map(call=>{
  const timeline=groups.get(call.journey)!;
  const start=timeline.indexOf(call),next=timeline.findIndex((e,i)=>i>start&&e.kind==='member_call');
  const subsequent=timeline.slice(start+1,next<0?undefined:next);
  const claims=subsequent.filter(e=>e.kind==='claim_adjudicated'),last=claims.at(-1);
  const action=subsequent.find(e=>e.kind==='synthetic_resolution');
  const followup=subsequent.find(e=>e.kind==='member_followup');
  const routed=subsequent.some(e=>e.kind==='case_opened');
  const verified=!!(action&&followup&&last?.data.status==='P'&&last.data.checksPassed===true);
  const failedCheck=claims.some(e=>e.data.checksPassed!==true);
  return {id:call.id,day,occurredAt:call.at,reason:reasons[String(call.data.scenario)]??`Other / ${String(call.data.scenario??'unknown')}`,source:'daily scenario',
   owner:action?.actor??'Scenario router',outcome:verified&&!failedCheck?'verified resolved':failedCheck||last?.data.status==='P'?'unverified':'open',
   action:action?.detail??(routed?'Evidence routed to an open case; no resolution demonstrated.':'No resolution action recorded.'),
   evidence:[`Contact event ${call.id}; journey ${call.journey}`,`Original claim event: ${String(call.data.claimEventId??'not recorded')}`,...claims.map(e=>`${e.id}: ${e.detail} Independent checks: ${e.data.checksPassed===true?'passed':'not passed'}.`)],
   transcript:[`${call.actor}: ${call.detail}`,...(followup?[`${followup.actor}: ${followup.detail}`]:[])],retries:claims.length,routed};
 });
}
export type JourneyReportSource={itemId:string;day:string;stage:string;verification:string|null;
 serviceCase:{status:string;transcript:string;resolvedClaimId:string|null}|null;
 enrollment:{oopCents:number;version:number;effectiveDay:string}|null;
 claims:{id:string;attempt:number;createdAt?:Date;outcome:string;entries:{amountCents:number;account:string}[]}[]};
export function journeyContact(j:JourneyReportSource):Contact|null{
 if(!j.serviceCase)return null;
 const v=JSON.parse(j.verification??'null');
 const retry=j.claims.find(c=>c.id===j.serviceCase!.resolvedClaimId),out=retry?JSON.parse(retry.outcome):null;
 const first=j.claims.find(c=>c.attempt===0),initial=first?JSON.parse(first.outcome):null;
 const verified=initial?.responseStatus==='R'&&initial.rejectCodes?.includes('67')&&first?.entries.length===0&&j.claims.length===2&&j.enrollment?.effectiveDay===`${j.day.slice(0,4)}-01-01`&&j.stage==='verified'&&v?.passed===true&&j.serviceCase.status==='resolved'&&retry?.attempt===1&&out?.responseStatus==='P'&&out.patientPayCents===500&&out.planPaidCents===2000&&out.totalAllowedCents===2500&&j.enrollment?.oopCents===500&&j.enrollment.version===1&&retry.entries.length===2&&retry.entries.some(e=>e.account==='sponsor_receivable'&&e.amountCents===2000)&&retry.entries.some(e=>e.account==='pharmacy_payable'&&e.amountCents===-2000);
 return {id:j.itemId,day:j.day,occurredAt:first?.createdAt?.toISOString(),reason:reasons.eligibility,source:'persistent journey',owner:'Eligibility and service workflow (rules)',
  outcome:verified?'verified resolved':j.stage==='failed'||j.stage==='verified'||j.serviceCase.status==='resolved'?'unverified':'open',
  action:`Stage: ${j.stage}. ${j.enrollment?.version?'Enrollment correction persisted.':'Enrollment correction not yet recorded.'} Case: ${j.serviceCase.status}.`,
  evidence:[...j.claims.map(c=>{const o=JSON.parse(c.outcome);return `${c.id}: ${o.responseStatus}; rejection ${(o.rejectCodes??[]).join(',')||'none'}; member ${o.patientPayCents} cents; plan ${o.planPaidCents} cents.`;}),`Stored verification: ${v?.passed===true?'passed':v?.passed===false?'failed':'not recorded'}. Closure, retry, accumulator and ledger corroboration: ${verified?'passed':'not established'}.`],
  transcript:(JSON.parse(j.serviceCase.transcript) as {actor:string;text:string}[]).map(t=>`${t.actor}: ${t.text}`),
  retries:j.claims.filter(c=>c.attempt>0).length,routed:j.stage==='blocked',link:`https://glass-pbm-demo.fly.dev/workforce?item=${j.itemId}`};
}
const count=(rows:Contact[],outcome:Contact['outcome'])=>rows.filter(c=>c.outcome===outcome).length;
export function callScorecard(day:string,rows:Contact[]){
 const resolved=count(rows,'verified resolved');
 const labels=[...new Set(rows.map(c=>c.reason))].sort();
 const owners=[...new Set(rows.map(c=>c.owner))].sort();
 return [`Synthetic member-contact scorecard · ${day}`,
  `${rows.length} contacts · ${resolved} verified resolved · ${count(rows,'open')} open · ${count(rows,'unverified')} unverified`,
  `Verified resolution rate: ${rows.length?`${(resolved/rows.length*100).toFixed(1)}% (${resolved}/${rows.length})`:'not available (no contacts)'}. All recorded contacts are the denominator; escalations are not resolutions.`,
  'Reasons (total / verified resolved / open / unverified):',...labels.map(reason=>{const x=rows.filter(c=>c.reason===reason);return `${reason}: ${x.length} / ${count(x,'verified resolved')} / ${count(x,'open')} / ${count(x,'unverified')}`;}),
  'Workflow performance (verified resolved / contacts handled):',...owners.map(owner=>{const x=rows.filter(c=>c.owner===owner);return `${owner}: ${count(x,'verified resolved')}/${x.length}; ${x.filter(c=>c.routed).length} routed to cases; ${x.reduce((n,c)=>n+c.retries,0)} retry attempts.`;}),
  `Sources: ${rows.filter(c=>c.source==='daily scenario').length} daily scripted contacts + ${rows.filter(c=>c.source==='persistent journey').length} separate persistent contacts.`,
  `AI service coverage: ${rows.filter(c=>(c.service?.modelReplies??0)>0).length} contacts with recorded model replies; ${rows.filter(c=>c.service?.status==='waiting_budget').length} waiting for model allowance. An AI reply is not proof of access resolution.`,
  'Outcomes are current when read; the cohort is grouped by original synthetic contact date.',
  'These are synthetic contact episodes, not recorded phone calls or unique customers. Scripted/rule-based performance is not an LLM service-agent score. CSAT, empathy, real handling time and first-contact resolution are not measured. Reference service-workspace cases, account questions, and linked client complaints are separate workflows.',
  `List every contact: workforce calls ${day} page 1\nInspect one: workforce call <contact-id>`].join('\n');
}
export function callDetail(c:Contact){return [`Synthetic contact ${c.id} · ${c.day}`,`Reason: ${c.reason}\nHandler: ${c.owner}\nOutcome: ${c.outcome}\nSource: ${c.source}`,`Action: ${c.action}`,`Recorded transcript (${c.service?`new service interaction started ${c.service.startedAt}; scripted member, model replies only when recorded; status ${c.service.status}`:"scripted"}):\n${c.transcript.join('\n')}`,`Evidence:\n${c.evidence.join('\n')}`,c.link??'Source: persisted daily simulation events; this contact is not a persistent service-workspace case.'].join('\n\n');}
