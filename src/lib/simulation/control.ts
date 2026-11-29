import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { createRecord, dataOf, environmentId, event, key, lock, task, type Tx } from './store';
import { submitClaim } from './claims';
import { processBusiness } from './business';
import { DAY, expectedClaim, hydrateContext, verifyClaim, verifyJournal, type Claim, type Journal } from './domain';
export const controlScenarios=['routine','eligibility','pa_approve','appeal_overturn','post_invoice_reversal'] as const;
export const controlFaults=['none','delay_documents','duplicate','incorrect_payment'] as const;
export type ControlConfig={scenario:typeof controlScenarios[number];seed:number;fault:typeof controlFaults[number]};
type Run=ControlConfig & {version:1;start:string;clock:string;claimId:string;actor:string;replayOf?:string;faultApplied:boolean;expected:{initialReject:string|null;allowed:number;member:number;plan:number;final:string}};
const prefix=()=>`${environmentId()}:test:`;
const metaId=(id:string)=>key(id,'control-run');
async function getRun(tx:Tx,id:string){
 if(!id.startsWith(prefix()))throw Error('Test run not found.');
 const row=await tx.simulationRecord.findFirst({where:{id:metaId(id),environmentId:id,kind:'report'}});if(!row)throw Error('Test run not found.');return row;
}
export async function launchRun(config:ControlConfig,actor:string,replayOf?:string){
 const id=prefix()+randomUUID(),start=new Date('2026-11-27T12:00:00Z');
 return prisma.$transaction(async tx=>{
  if(replayOf){const prior=dataOf<Run>(await getRun(tx,replayOf));config={scenario:prior.scenario,seed:prior.seed,fault:prior.fault};}
  await tx.simulationEnvironment.create({data:{id,scope:id,enabled:false,seedThrough:90,cursor:start}});
  const claim=await submitClaim(tx,id,'initial',config.seed,config.scenario,start,'seeded');
  if(config.scenario==='eligibility'){const issue=await tx.simulationRecord.findUniqueOrThrow({where:{id:key(id,`case:${claim.id}`)}});await task(tx,issue,'eligibility_review',new Date(start.getTime()+60*60000));}
  if(config.fault==='duplicate')await submitClaim(tx,id,'initial',config.seed,config.scenario,start,'seeded');
  if(config.fault==='incorrect_payment'){const d=dataOf<Claim>(claim);d.outcome.planPaidCents+=1;await tx.simulationRecord.update({where:{id:claim.id},data:{data:JSON.stringify(d),revision:{increment:1}}});}
  const rejected=config.scenario==='eligibility'?'67':['pa_approve','appeal_overturn'].includes(config.scenario)?'75':null;
  const data:Run={...config,version:1,start:start.toISOString(),clock:start.toISOString(),claimId:claim.id,actor,replayOf,faultApplied:config.fault!=='delay_documents',expected:{initialReject:rejected,allowed:rejected?0:2500,member:rejected?0:500,plan:rejected?0:2000,final:config.scenario==='post_invoice_reversal'?'reversed':'access_verified'}};
  await createRecord(tx,{id:metaId(id),environmentId:id,kind:'report',status:'test_run',at:start,provenance:'seeded',data});
  await event(tx,claim,'test_launched',actor,start,{config,expected:data.expected,accelerated:true});return {id};
 },{timeout:60000,maxWait:10000});
}
export async function advanceRun(id:string,revision:number,mode:'next'|'day'|'finish',actor:string){
 return prisma.$transaction(async tx=>{
  await getRun(tx,id);await lock(tx,id);
  const row=await getRun(tx,id);if(row.revision!==revision)throw Error('Run changed. Refresh before advancing again.');
  const d=dataOf<Run>(row),clock=new Date(d.clock);
  const horizon=mode==='next'?null:new Date(mode==='finish'?new Date(d.start).getTime()+90*DAY:clock.getTime()+DAY);
  let steps=0;
  while(steps<(mode==='next'?1:40)){
   const next=await tx.simulationTask.findFirst({where:{environmentId:id,lane:'business',status:'pending',...(horizon?{dueAt:{lte:horizon}}:{})},orderBy:[{dueAt:'asc'},{id:'asc'}]});if(!next)break;
   const entity=await tx.simulationRecord.findUniqueOrThrow({where:{id:next.entityId}});
   if(d.fault==='delay_documents'&&!d.faultApplied&&next.action==='pa_documents'){
    const delayed=new Date(next.dueAt.getTime()+3*DAY);await tx.simulationTask.update({where:{id:next.id},data:{dueAt:delayed}});d.faultApplied=true;
    await event(tx,entity,'test_delay_injected',actor,next.dueAt,{newDueAt:delayed.toISOString(),days:3});
   }else{
    await processBusiness(tx,entity,next.action,next.dueAt);
    await tx.simulationTask.update({where:{id:next.id},data:{status:'done',attempts:{increment:1}}});
   }
   d.clock=new Date(Math.max(new Date(d.clock).getTime(),next.dueAt.getTime())).toISOString();steps++;
  }
  const remaining=horizon?await tx.simulationTask.count({where:{environmentId:id,lane:'business',status:'pending',dueAt:{lte:horizon}}}):0;
  if(horizon&&!remaining)d.clock=new Date(Math.max(new Date(d.clock).getTime(),horizon.getTime())).toISOString();
  await tx.simulationRecord.update({where:{id:row.id},data:{data:JSON.stringify(d),revision:{increment:1}}});
  await tx.simulationEnvironment.update({where:{id},data:{cursor:new Date(d.clock)}});
  await event(tx,row,'test_advanced',actor,new Date(d.clock),{mode,steps,remaining});return {id,steps,remaining};
 },{timeout:60000,maxWait:10000});
}
export async function controlSnapshot(id?:string){
 const runs=await prisma.simulationEnvironment.findMany({where:{id:{startsWith:prefix()}},orderBy:{createdAt:'desc'},take:30});
 if(!id)return {runs,run:null};
 const meta=await getRun(prisma,id),config=dataOf<Run>(meta);
 const [records,tasks,events]=await Promise.all([
  prisma.simulationRecord.findMany({where:{environmentId:id,id:{not:meta.id}},orderBy:[{occurredAt:'asc'},{id:'asc'}]}),
  prisma.simulationTask.findMany({where:{environmentId:id},orderBy:[{dueAt:'asc'},{id:'asc'}]}),
  prisma.simulationEvent.findMany({where:{environmentId:id},orderBy:{id:'desc'},take:100}),
 ]);
 const claims=records.filter(r=>r.kind==='claim');const initial=dataOf<Claim>(claims.find(r=>r.id===config.claimId)!);
 const actualInitial={initialReject:initial.outcome.rejectCodes[0]??null,allowed:initial.outcome.totalAllowedCents,member:initial.outcome.patientPayCents,plan:initial.outcome.planPaidCents};
 const final=claims.some(r=>r.status===config.expected.final);
 const findings=claims.flatMap(r=>{const c=dataOf<Claim>(r);return verifyClaim(c.outcome,expectedClaim(hydrateContext(c.input))).map(f=>`${r.id}: ${f}`);});
 const journalFailures=records.filter(r=>r.kind==='journal'&&!verifyJournal(dataOf<Journal>(r))).map(r=>r.id);
 const pending=tasks.filter(t=>t.status==='pending'&&t.dueAt.getTime()<=new Date(config.start).getTime()+90*DAY).length;
 const balances=new Map<string,number>();
 for(const r of records.filter(r=>r.kind==='journal'))for(const entry of dataOf<Journal>(r).entries)balances.set(entry.account,(balances.get(entry.account)??0)+entry.cents);
 const unsettled=['employer_receivable','pharmacy_payable','manufacturer_receivable','employer_rebate_payable'].filter(account=>(balances.get(account)??0)!==0);
 const settledBeforeReversal=tasks.some(t=>t.action==='remit'&&t.status==='done'&&tasks.some(reverse=>reverse.action==='reverse'&&reverse.status==='done'&&t.dueAt<reverse.dueAt));
 const decisionChecks=config.scenario==='pa_approve'?[{kind:'pa',status:'approved'}]:config.scenario==='appeal_overturn'?[{kind:'pa',status:'denied'},{kind:'appeal',status:'approved'}]:[];
 const decisionOf=(r:typeof records[number])=>dataOf<{decision?:{outcome:string}}>(r).decision?.outcome.toLowerCase()??r.status;
 const checks=[
  ...decisionChecks.map(check=>({label:`${check.kind} decision`,expected:check.status,actual:records.filter(r=>r.kind===check.kind).map(decisionOf).join(', ')||'Not reached',status:records.some(r=>r.kind===check.kind&&decisionOf(r)===check.status)?'passed':pending?'pending':'failed'})),
  ...(config.scenario==='post_invoice_reversal'?[{label:'Settlement before reversal',expected:'Remittance executed before reversal',actual:settledBeforeReversal?'Remittance executed before reversal':'Not established',status:settledBeforeReversal?'passed':pending?'pending':'failed'}]:[]),
  {label:'Outstanding financial balances',expected:'Zero receivables and payables at day 90',actual:unsettled.map(account=>`${account}: ${balances.get(account)} cents`).join('; ')||'Zero',status:unsettled.length?(pending?'pending':'failed'):'passed'},
  ...(['initialReject','allowed','member','plan'] as const).map(field=>({label:`Initial ${field}`,expected:String(config.expected[field]),actual:String(actualInitial[field]),status:config.expected[field]===actualInitial[field]?'passed':'failed'})),
  {label:'Independent claim verification',expected:'No mismatches',actual:findings.join('; ')||'No mismatches',status:findings.length?'failed':'passed'},
  {label:'Balanced journals',expected:'All balanced',actual:journalFailures.join(', ')||'All balanced',status:journalFailures.length?'failed':'passed'},
  {label:'Business outcome',expected:config.expected.final,actual:claims.map(r=>r.status).join(', '),status:final?'passed':pending?'pending':'failed'},
  {label:'Pharmacy settlement',expected:'Settled remittance',actual:records.filter(r=>r.kind==='remittance').map(r=>r.status).join(', ')||'Not reached',status:records.some(r=>r.kind==='remittance'&&r.status==='settled')?'passed':pending?'pending':'failed'},
 ];
 return {runs,run:{id,revision:meta.revision,config,checks,pending,records:records.map(r=>({...r,data:dataOf<Record<string,unknown>>(r)})),tasks,events:events.map(e=>({...e,data:dataOf<Record<string,unknown>>(e)}))}};
}
