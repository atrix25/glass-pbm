import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import type { SimulationTask } from '@/generated/prisma';
import { MINUTE, atPlus, minute, scenarioAt, type Claim, type Conversation } from './domain';
import { createRecord, dataOf, environmentId, event, key, lock, qa, task } from './store';
import { submitClaim } from './claims';
import { processBusiness } from './business';

export async function createContact(tx:Parameters<typeof createRecord>[0],claimRow:Awaited<ReturnType<typeof submitClaim>>,identity:string,at:Date){
 const environment=claimRow.environmentId,claim=dataOf<Claim>(claimRow);
 const issue=await createRecord(tx,{id:key(environment,`case:${claimRow.id}`),environmentId:environment,kind:'case',parentId:claimRow.id,memberId:claimRow.memberId!,employerId:claimRow.employerId!,status:claim.accessVerified?'resolved':'open',at,provenance:'live',data:{claimId:claimRow.id,reason:claim.scenario,owner:'AI member service',accessVerified:claim.accessVerified,contacts:0,...(claim.accessVerified?{resolvedClaimId:claimRow.id}:{})}});
 const id=key(environment,identity),old=await tx.simulationRecord.findUnique({where:{id}});if(old)return old;
 const d=dataOf<{contacts:number} & Record<string,unknown>>(issue);
 await tx.simulationRecord.update({where:{id:issue.id},data:{data:JSON.stringify({...d,contacts:(d.contacts??0)+1})}});
 const conversation:Conversation={claimId:claimRow.id,caseId:issue.id,callerType:at.getUTCMinutes()%4===0?'pharmacy':'member',persona:`Fictional caller ${claimRow.memberId}. You know only that ${claim.outcome.responseStatus==='R'?'the pharmacy reported a rejection':'you want to understand the cost and status of a prescription'}. ${claim.scenario==='urgent_contact'?'You are worried about running out and want review, without asking for dosage advice.':'Ask for an explanation and a practical next step.'} ${d.contacts?'You have contacted service about this issue before.':'This is your first contact.'} Do not know internal claim calculations, future decisions or expected outcomes.`,messages:[],phase:'caller',exchanges:0,receipts:[],runs:[],evaluations:[]};
 const row=await createRecord(tx,{id,environmentId:environment,kind:'conversation',parentId:issue.id,memberId:claimRow.memberId!,employerId:claimRow.employerId!,status:'queued',at,provenance:'live',data:conversation});
 await task(tx,row,'conversation',at,'ai');return row;
}
export async function scheduleSimulation(now=new Date(),environment=environmentId()){
 return prisma.$transaction(async tx=>{
  const found=await tx.simulationEnvironment.findUnique({where:{id:environment}});if(!found)return {minutes:0};
  const env=await lock(tx,environment);
  // A late scheduler tick must not move the last observed heartbeat backwards.
  if(!env.heartbeatAt||env.heartbeatAt<now)await tx.simulationEnvironment.update({where:{id:environment},data:{heartbeatAt:now}});
  if(!env.enabled)return {minutes:0};
  const through=minute(now);let cursor=env.cursor??new Date(through.getTime()-MINUTE),minutes=0;
  while(cursor<through&&minutes<5){
   cursor=new Date(cursor.getTime()+MINUTE);const ordinal=Math.floor(cursor.getTime()/MINUTE),claims=[];
   for(let i=0;i<env.claimsPerMinute;i++)claims.push(await submitClaim(tx,environment,`arrival:${ordinal}:${i}`,ordinal*60+i,scenarioAt(ordinal*env.claimsPerMinute+i),cursor,'live'));
   for(let i=0;i<env.contactsPerMinute;i++){
    const rejects=claims.filter(row=>row.status==='rejected');
    let claim=(rejects.length?rejects:claims)[i%(rejects.length||claims.length)];
    // A real repeat contact reuses the prior case; it is not just a scenario label.
    if(ordinal%7===0){
     const prior=await tx.simulationRecord.findFirst({where:{environmentId:environment,kind:'conversation',occurredAt:{lt:cursor}},orderBy:{occurredAt:'desc'}});
     if(prior){const original=await tx.simulationRecord.findFirst({where:{id:dataOf<Conversation>(prior).claimId,environmentId:environment}});if(original)claim=original;}
    }
    await createContact(tx,claim,`contact:${ordinal}:${i}`,cursor);
   }
   if(now.getTime()-cursor.getTime()>2*MINUTE)await event(tx,claims[0],'arrival_recovered','Minute scheduler',cursor,{processedAt:now.toISOString(),lagMs:now.getTime()-cursor.getTime()});
   minutes++;
  }
  await tx.simulationEnvironment.update({where:{id:environment},data:{cursor}});return {minutes,cursor};
 },{timeout:60000,maxWait:10000});
}
export async function seedSimulationDay(environment=environmentId()){
 return prisma.$transaction(async tx=>{
  const env=await lock(tx,environment);if(env.seedThrough>=90)return {complete:true};
  const at=atPlus(minute(env.createdAt),env.seedThrough-90);
  for(let i=0;i<8;i++)await submitClaim(tx,environment,`seed:${env.seedThrough}:${i}`,env.seedThrough*8+i,scenarioAt(env.seedThrough*8+i),new Date(at.getTime()+i*MINUTE),'seeded');
  await tx.simulationEnvironment.update({where:{id:environment},data:{seedThrough:{increment:1}}});
  return {complete:env.seedThrough+1===90,days:env.seedThrough+1};
 },{timeout:60000,maxWait:10000});
}
export async function runBusinessTask(now=new Date(),environment=environmentId()){
 let selected:SimulationTask|null=null;
 try{return await prisma.$transaction(async tx=>{
  const found=await tx.simulationEnvironment.findUnique({where:{id:environment}});if(!found)return false;
  await lock(tx,environment);
  selected=await tx.simulationTask.findFirst({where:{environmentId:environment,lane:'business',status:'pending',dueAt:{lte:now}},orderBy:[{dueAt:'asc'},{id:'asc'}]});
  if(!selected)return false;
  const row=await tx.simulationRecord.findFirstOrThrow({where:{id:selected.entityId,environmentId:environment}});
  // Seeded replay uses historical business time; createdAt records the actual insertion time.
  const at=row.provenance==='seeded'?selected.dueAt:now;
  await processBusiness(tx,row,selected.action,at,selected.id);
  await tx.simulationTask.update({where:{id:selected.id},data:{status:'done',attempts:{increment:1},error:null}});return true;
 },{timeout:30000,maxWait:10000});}catch(error){
  const failed=selected as SimulationTask|null;
  if(failed)await prisma.$transaction(async tx=>{
   await lock(tx,environment);
   const current=await tx.simulationTask.findUniqueOrThrow({where:{id:failed.id}});if(current.status!=='pending')return;
   await tx.simulationTask.update({where:{id:failed.id},data:{status:current.attempts>=2?'failed':'pending',attempts:{increment:1},dueAt:new Date(now.getTime()+MINUTE),error:error instanceof Error?error.message:'Workflow failed'}});
   if(current.attempts>=2){const row=await tx.simulationRecord.findUniqueOrThrow({where:{id:current.entityId}});await qa(tx,row,[`Task ${current.action} failed after three attempts. ${error instanceof Error?error.message:'Workflow failed'}`],now);}
  });
  throw error;
 }
}
export async function claimConversationTask(now=new Date(),environment=environmentId()){
 return prisma.$transaction(async tx=>{
  const found=await tx.simulationEnvironment.findUnique({where:{id:environment}});if(!found)return null;
  const env=await lock(tx,environment);
  // Check the pause under the same lock as the claim. Isolated lab runs have
  // their own controls and deliberately keep live arrivals disabled.
  if(environment===environmentId()&&!env.enabled)return null;
  const stale=await tx.simulationTask.findMany({where:{environmentId:environment,lane:'ai',status:'running',leaseUntil:{lt:now}}});
  for(const t of stale)await tx.simulationTask.update({where:{id:t.id},data:{status:t.attempts>=3?'failed':'pending',leaseToken:null,leaseUntil:null,error:'Conversation worker lease expired; recorded turns are retained.'}});
  const next=await tx.simulationTask.findFirst({where:{environmentId:environment,lane:'ai',status:'pending',dueAt:{lte:now}},orderBy:[{dueAt:'asc'},{id:'asc'}]});if(!next)return null;
  return tx.simulationTask.update({where:{id:next.id},data:{status:'running',attempts:{increment:1},leaseToken:randomUUID(),leaseUntil:new Date(now.getTime()+3*MINUTE)}});
 });
}
