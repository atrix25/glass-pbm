import { createHash } from 'node:crypto';
import { prisma } from '@/lib/db';
import type { Prisma, SimulationRecord } from '@/generated/prisma';
import { workforceScope } from '@/lib/workforce/scope';
import { insertItem } from '@/lib/workforce/mutations';
import { MINUTE, VERSION, minute, type Claim, type Kind, type Provenance } from './domain';
export type Tx = Prisma.TransactionClient;
export const environmentId = () => `${workforceScope()}:continuous-v1`;
export const key = (environment: string, value: string) => `sim-${createHash('sha256').update(`${environment}:${value}`).digest('hex').slice(0,32)}`;
export const dataOf = <T>(row: {data:string}): T => JSON.parse(row.data) as T;
export function hasVerifiedAccess(issue: SimulationRecord, claimRow: SimulationRecord) {
 if(issue.kind!=='case'||issue.status!=='resolved'||claimRow.kind!=='claim'||claimRow.status!=='access_verified'||issue.environmentId!==claimRow.environmentId||issue.memberId!==claimRow.memberId)return false;
 const outcome=dataOf<{accessVerified?:boolean;resolvedClaimId?:string}>(issue);
 const claim=dataOf<Claim>(claimRow);
 return outcome.accessVerified===true&&outcome.resolvedClaimId===claimRow.id&&claim.accessVerified&&!claim.reversed&&!claim.findings.length&&claim.outcome.responseStatus==='P';
}
export async function lock(tx: Tx, environment: string) {
 const row=await tx.simulationEnvironment.update({where:{id:environment},data:{id:environment}});
 if(row.version!==VERSION)throw Error('Unsupported simulation environment version.');
 return row;
}
export async function event(tx: Tx, row: SimulationRecord, kind: string, actor: string, at: Date, data: unknown) {
 return tx.simulationEvent.create({data:{environmentId:row.environmentId,entityId:row.id,kind,actor,occurredAt:at,data:JSON.stringify(data)}});
}
export async function createRecord(tx: Tx, input: {id:string;environmentId:string;kind:Kind;status:string;at:Date;provenance:Provenance;data:unknown;parentId?:string;memberId?:string;employerId?:string;dueAt?:Date}) {
 const old=await tx.simulationRecord.findUnique({where:{id:input.id}});if(old)return old;
 const {at,data,...rest}=input;
 const row=await tx.simulationRecord.create({data:{...rest,occurredAt:at,data:JSON.stringify(data)}});
 await event(tx,row,`${row.kind}_created`,'Synthetic business',at,{status:row.status,provenance:row.provenance});
 return row;
}
export async function change(tx: Tx, row: SimulationRecord, status: string, data: unknown, at: Date, actor='Scenario workflow') {
 const next=await tx.simulationRecord.update({where:{id:row.id},data:{status,data:JSON.stringify(data),revision:{increment:1}}});
 await event(tx,next,`${row.kind}_${status}`,actor,at,{previousStatus:row.status,status});return next;
}
export const taskKey = (row: SimulationRecord, action: string, suffix: string) => key(row.environmentId,`task:${row.id}:${action}:${suffix}`);
export async function task(tx: Tx, row: SimulationRecord, action: string, dueAt: Date, lane='business', suffix='') {
 const id=taskKey(row,action,suffix);
 return tx.simulationTask.upsert({where:{id},create:{id,environmentId:row.environmentId,entityId:row.id,action,lane,dueAt},update:{}});
}
export async function qa(tx: Tx, row: SimulationRecord, findings: string[], at: Date) {
 if(!findings.length)return;
 await createRecord(tx,{id:key(row.environmentId,`verification:${row.id}:${row.revision}`),environmentId:row.environmentId,kind:'verification',status:'failed',at,provenance:row.provenance as Provenance,parentId:row.id,data:{findings,version:VERSION}});
 if((row.environmentId.includes(':continuous-v1:test:')||row.environmentId.includes(':continuous-v1:contact-test:')))return; // Test findings stay in their isolated run.
 await insertItem(tx,workforceScope(),{dedupeKey:`simulation:${row.id}:${row.revision}`,kind:'bug',capability:'Continuous simulation',title:`Verify ${row.kind}: ${row.id}`,description:findings.join('\n'),owner:'Simulation QA',priority:1,status:'queued',evidence:[{label:'Simulation record',detail:`/simulation/${row.id}`},{label:'Independent findings',detail:findings.join('\n')} ]},'Simulation verifier',true);
}
export async function initializeSimulation() {
 const id=environmentId();
 return prisma.simulationEnvironment.upsert({where:{id},create:{id,scope:workforceScope()},update:{}});
}
export async function configureSimulation(input:{enabled:boolean;claimsPerMinute?:number;contactsPerMinute?:number}, now=new Date()) {
 await initializeSimulation();
 for(const [name,max] of [['claimsPerMinute',60],['contactsPerMinute',10]] as const)if(input[name]!==undefined&&(!Number.isInteger(input[name])||input[name]!<1||input[name]!>max))throw Error(`Invalid ${name}.`);
 return prisma.$transaction(async tx=>{
  const env=await lock(tx,environmentId());
  const row=await tx.simulationEnvironment.update({where:{id:env.id},data:{...input,...(input.enabled&&!env.enabled?{cursor:new Date(minute(now).getTime()-MINUTE)}:{})}});
  await tx.simulationEvent.create({data:{environmentId:env.id,entityId:env.id,kind:'control_changed',actor:'Operator',occurredAt:now,data:JSON.stringify(input)}});return row;
 });
}
export async function retrySimulationTask(id:string, now=new Date()) {
 const updated=await prisma.simulationTask.updateMany({where:{id,environmentId:environmentId(),status:'failed'},data:{status:'pending',attempts:0,error:null,leaseUntil:null,leaseToken:null,dueAt:now}});
 if(!updated.count)throw Error('Only a failed task in this environment can be retried.');return {id,retried:true};
}

export async function reviewConversation(input:{id:string;revision:number;verdict:'accurate'|'inaccurate';note:string},actor:string,now=new Date()){
 return prisma.$transaction(async tx=>{
  await lock(tx,environmentId());
  const row=await tx.simulationRecord.findFirstOrThrow({where:{id:input.id,environmentId:environmentId(),kind:'conversation'}});
  if(row.revision!==input.revision)throw Error('This conversation changed. Review the newest transcript before submitting.');
  const data=dataOf<import('./domain').Conversation>(row);
  if(!data.messages.some(m=>m.role==='agent'&&!m.withheld))throw Error('No delivered agent response to review.');
  const review={verdict:input.verdict,note:input.note,actor,at:now.toISOString(),messageCount:data.messages.length,sourceRevision:row.revision};
  const next=await change(tx,row,row.status,{...data,responseReview:review},now,actor);
  await createRecord(tx,{id:key(row.environmentId,`human-review:${row.id}:${row.revision}`),environmentId:row.environmentId,kind:'verification',parentId:row.id,status:`human_${input.verdict}`,at:now,provenance:row.provenance as Provenance,data:review});
  if(input.verdict==='inaccurate')await qa(tx,next,[`Human reviewer ${actor}: ${input.note}`],now);
  return {id:row.id,review};
 });
}
