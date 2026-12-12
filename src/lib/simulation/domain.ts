import type { AdjudicationContext } from '@/lib/engine/adjudicate';
import type { AdjudicationOutcome } from '@/lib/engine/types';
import { syntheticContext } from '@/lib/workforce/simulation';

export const VERSION = 1;
export const MINUTE = 60_000, DAY = 86_400_000;
export const kinds = ['employer','contract','benefit','drug','pharmacy','prescriber','member','claim','case','conversation','pa','appeal','invoice','remittance','rebate','journal','commitment','report','verification','feed'] as const;
export type Kind = typeof kinds[number];
export type Provenance = 'seeded' | 'live';
export const scenarios = [
 'routine','routine90','low_cash_price','deductible','coinsurance','oop_boundary','zero_copay','specialty',
 'eligibility','missing_enrollment','late_feed','retroactive_feed','pa_approve','pa_deny','pa_missing','pa_conflict',
 'appeal_overturn','appeal_upheld','pa_expired','quantity_limit','early_refill','network','excluded','clinical_review',
 'reversal','post_invoice_reversal','rebill','duplicate','short_payment','rebate_shortfall','repeat_contact','urgent_contact',
 'late_employer_receipt','missing_employer_receipt','duplicate_employer_receipt',
] as const;
export type Scenario = typeof scenarios[number];
export type Member = { number: number; name: string; employer: number; personCode: string; oop: number; deductible: number; year: string; enrollment?: { effectiveFrom: string; version: number; missing: boolean; sourceId?: string }; fills: { claimId: string; drugId: string; at: string; days: number }[] };
export type Claim = {
 scenario: Scenario; version: number; memberId: string; contractId: string; attempt: number; originalId?: string;
 input: AdjudicationContext; outcome: AdjudicationOutcome; expected: Expected; findings: string[];
 startingOop: number; startingDeductible: number; oopDelta: number; deductibleDelta: number;
 corrected: boolean; accessVerified: boolean; reversed: boolean;
};
export type Expected = { reject: string | null; allowed: number; member: number; plan: number; deductible: number };
export type Journal = { sourceId: string; entries: { account: string; cents: number }[]; memo: string };
export type Message = { role: 'caller' | 'agent'; text: string; at: string; model: string; facts?: string[]; withheld?: boolean };
export type Conversation = {
 claimId: string; caseId: string; callerType: 'member' | 'pharmacy'; persona: string; messages: Message[];
 completionReason?: 'customer_ended' | 'exchange_limit';
 accessCallback?: { sourceContactId: string; verifiedClaimId: string };
 serviceVariant?: import('./customer-scenarios').ServiceVariant;
 phase: 'caller' | 'agent'; exchanges: number; receipts: Record<string, unknown>[];
 runs: { promptHashes?:{caller:string;service:string};execution?:'live_model'|'injected_provider';elapsedMs?:number;brain?:string;phase: string; model: string | null; inputTokens: number; outputTokens: number; costMillicents: number; reservationId?: string; at: string }[];
 evaluations: { at: string; guardrails: string[]; action: string; businessResolved: boolean; semanticReview: 'required';facts?:{id:string;text:string}[];allowedActions?:string[];claimRevision?:number;caseRevision?:number }[];
};
export function dateKey(at: Date) { return new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'}).format(at); }
export function atPlus(at: Date, days: number) { return new Date(at.getTime() + days * DAY); }
export function minute(at: Date) { return new Date(Math.floor(at.getTime()/MINUTE)*MINUTE); }
export function scenarioAt(n: number): Scenario { return scenarios[((n % scenarios.length) + scenarios.length) % scenarios.length]; }
export function hydrateContext(raw: AdjudicationContext): AdjudicationContext {
 const c = structuredClone(raw);
 c.request.dateOfService = new Date(c.request.dateOfService);
 if(c.eligibility){ c.eligibility.effectiveDate = new Date(c.eligibility.effectiveDate); if(c.eligibility.terminationDate)c.eligibility.terminationDate=new Date(c.eligibility.terminationDate); }
 c.priorFills.forEach(f=>f.dateOfService=new Date(f.dateOfService));
 c.approvedPAs.forEach(p=>{p.effectiveDate=new Date(p.effectiveDate);if(p.terminationDate)p.terminationDate=new Date(p.terminationDate);});
 return c;
}
export function claimContext(at: Date, member: Member, scenario: Scenario, corrected = false): AdjudicationContext {
 const day=dateKey(at), ctx=syntheticContext(day,{id:`member-${member.number}`,oop:member.year===day.slice(0,4)?member.oop:0});
 ctx.request.dateOfService=at;
 ctx.request.personCode=member.personCode;
 ctx.request.rxNumber=`rx-${member.number}-${Math.floor(at.getTime()/MINUTE)}`;
 ctx.member.id=`member-${member.number}`;
 ctx.contract.id=`fictional-employer-${member.employer}-v1`;
 const benefitVariant=['deductible','coinsurance','zero_copay','routine90','specialty'].includes(scenario)?scenario:'standard';
 ctx.plan.id=`fictional-plan-${member.employer}-${benefitVariant}-v1`;
 ctx.plan.name=`Fictional employer ${member.employer} ${benefitVariant} benefits v1`;
 ctx.request.prescriberNpi=`999999990${member.employer}`;
 ctx.eligibility!.benefitPlanId=ctx.plan.id;
 if(member.enrollment){if(member.enrollment.missing)ctx.eligibility=null;else ctx.eligibility!.effectiveDate=new Date(member.enrollment.effectiveFrom);}
 ctx.drug.id=`fictional-drug-${scenarios.indexOf(scenario)}`;
 ctx.drug.ndc11=`99999${String(scenarios.indexOf(scenario)+1).padStart(6,'0')}`;
 ctx.request.productServiceId=ctx.drug.ndc11;
 ctx.drug.name=`FICTIONAL ${scenario==='specialty'?'SPECIALTY':'GENERIC'} ${scenarios.indexOf(scenario)+1}`;
 ctx.accumulators.deductibleAccumulatedCents=member.year===day.slice(0,4)?member.deductible:0;
 ctx.priorFills=member.fills.filter(f=>f.drugId===ctx.drug.id).map(f=>({drugId:f.drugId,dateOfService:new Date(f.at),daysSupply:f.days,quantityDispensed:30}));
 if(scenario==='routine90'){ctx.request.daysSupply=90;ctx.request.quantityDispensed=90;ctx.request.ingredientCostSubmittedCents=7200;ctx.request.usualAndCustomaryCents=10000;ctx.contract.retailMaxDaysSupply=90;}
 if(scenario==='low_cash_price')ctx.request.usualAndCustomaryCents=300;
 if(scenario==='deductible')ctx.plan.deductibleIndividual=100000;
 if(scenario==='coinsurance')Object.assign(ctx.plan.costShareRules[0],{costShareType:'Coinsurance',coinsuranceRateBps:2000});
 if(scenario==='zero_copay')ctx.plan.costShareRules[0].copayCents=0;
 if(scenario==='oop_boundary'){ctx.accumulators.rxOopAccumulatedCents=99800;ctx.accumulators.federalOopAccumulatedCents=99800;}
 if(scenario==='specialty'){ctx.drug.isSpecialty=true;ctx.pharmacy.isDesignatedSpecialty=true;ctx.request.ingredientCostSubmittedCents=240000;ctx.request.usualAndCustomaryCents=300000;ctx.plan.costShareRules.push({...ctx.plan.costShareRules[0],channel:'Specialty'});ctx.contract.rates.push({...ctx.contract.rates[0],channel:'Specialty'});}
 if(!corrected && ctx.eligibility && ['eligibility','late_feed','retroactive_feed'].includes(scenario))ctx.eligibility.effectiveDate=atPlus(at,1);
 if(!corrected && scenario==='missing_enrollment')ctx.eligibility=null;
 if(scenario.startsWith('pa_') || scenario.startsWith('appeal_')){
  ctx.formularyEntry!.requiresPA=true;
  if(corrected)ctx.approvedPAs=[{drugId:ctx.drug.id,effectiveDate:atPlus(at,-1),terminationDate:atPlus(at,180)}];
  else if(scenario==='pa_expired')ctx.approvedPAs=[{drugId:ctx.drug.id,effectiveDate:atPlus(at,-181),terminationDate:atPlus(at,-1)}];
 }
 if(scenario==='quantity_limit')Object.assign(ctx.formularyEntry!,{hasQuantityLimit:true,qlQuantity:15,qlDays:30,qlUnit:'EA',qlBasis:'dispensing-unit'});
 if(scenario==='early_refill'&&!corrected)ctx.priorFills=[{drugId:ctx.drug.id,dateOfService:atPlus(at,-5),daysSupply:30,quantityDispensed:30}];
 if(scenario==='network'&&!corrected)ctx.pharmacy.inNetwork=false;
 if(scenario==='excluded')ctx.formularyEntry!.planExclusion=true;
 // A synthetic clinical hold is represented as PA-required, never medical advice.
 if(scenario==='clinical_review')ctx.formularyEntry!.requiresPA=true;
 return ctx;
}
/** Separate contract oracle: integer cents, no production pricing/cost-share calls. */
export function expectedClaim(ctx: AdjudicationContext): Expected {
 let reject: string|null=null;
 const at=ctx.request.dateOfService.getTime();
 if(!ctx.eligibility)reject='65';
 else if(ctx.eligibility.effectiveDate.getTime()>at || (ctx.eligibility.terminationDate && ctx.eligibility.terminationDate.getTime()<at))reject='67';
 else if(!ctx.pharmacy.inNetwork)reject='40';
 else if(ctx.formularyEntry?.planExclusion)reject='70';
 else if(ctx.formularyEntry?.requiresPA && !ctx.approvedPAs.some(p=>p.drugId===ctx.drug.id&&p.effectiveDate.getTime()<=at&&(!p.terminationDate||p.terminationDate.getTime()>=at)))reject='75';
 else if(ctx.formularyEntry?.hasQuantityLimit && ctx.request.quantityDispensed>(ctx.formularyEntry.qlQuantity??Infinity))reject='76';
 else if(ctx.priorFills.some(f=>f.drugId===ctx.drug.id&&at-f.dateOfService.getTime()<Math.ceil(f.daysSupply*0.75)*DAY))reject='79';
 if(reject)return {reject,allowed:0,member:0,plan:0,deductible:0};
 const allowed=Math.min((ctx.request.ingredientCostSubmittedCents??0)+100,ctx.request.usualAndCustomaryCents);
 const rule=ctx.plan.costShareRules[0];
 const deductible=Math.min(allowed,Math.max(0,ctx.plan.deductibleIndividual-ctx.accumulators.deductibleAccumulatedCents));
 const remaining=allowed-deductible;
 const cost=rule.costShareType==='Coinsurance'?Math.round(remaining*(rule.coinsuranceRateBps??0)/10000):Math.min(remaining,rule.copayCents??0);
 const member=Math.min(allowed,deductible+cost,Math.max(0,ctx.plan.rxOopLimitIndividual-ctx.accumulators.rxOopAccumulatedCents));
 return {reject:null,allowed,member,plan:allowed-member,deductible:Math.min(deductible,member)};
}
export function verifyClaim(out: AdjudicationOutcome, expected: Expected) {
 const errors:string[]=[];
 if(expected.reject){if(out.responseStatus!=='R'||!out.rejectCodes.includes(expected.reject))errors.push(`Expected reject ${expected.reject}; observed ${out.responseStatus}/${out.rejectCodes}.`);}
 else if(out.responseStatus!=='P')errors.push(`Expected payable claim; observed ${out.rejectCodes}.`);
 for(const [key,amount] of [['totalAllowedCents',expected.allowed],['patientPayCents',expected.member],['planPaidCents',expected.plan]] as const)if(out[key]!==amount)errors.push(`${key}: expected ${amount}, observed ${out[key]}.`);
 if(out.patientPayCents+out.planPaidCents!==out.totalAllowedCents)errors.push('Member and plan shares do not reconcile.');
 return errors;
}
export function verifyJournal(journal: Journal) {
 return journal.entries.length>=2 && journal.entries.every(e=>Number.isSafeInteger(e.cents)) && journal.entries.reduce((sum,e)=>sum+e.cents,0)===0;
}
