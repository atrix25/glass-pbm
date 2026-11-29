import { prisma } from '@/lib/db';
import { modelBudget } from '@/lib/model-budget/store';
import { environmentId, dataOf } from './store';
import type { Kind } from './domain';
export async function simulationSnapshot(){
 const environment=await prisma.simulationEnvironment.findUnique({where:{id:environmentId()}});
 if(!environment)return {environment:null,counts:[],tasks:[],recent:[],budget:null,modelConfigured:Boolean(process.env.OPENAI_API_KEY),oldestWaiting:null,balances:[]};
 const [counts,tasks,recent,budget,oldestWaiting,balances]=await Promise.all([
  prisma.simulationRecord.groupBy({by:['kind','status','provenance'],where:{environmentId:environment.id},_count:true}),
  prisma.simulationTask.groupBy({by:['lane','status'],where:{environmentId:environment.id},_count:true}),
  prisma.simulationEvent.findMany({where:{environmentId:environment.id},orderBy:{id:'desc'},take:30}),
  modelBudget.snapshot().catch(()=>null),
  prisma.simulationTask.findFirst({where:{environmentId:environment.id,status:'pending'},orderBy:{dueAt:'asc'},select:{id:true,dueAt:true,action:true}}),
  prisma.$queryRaw<{account:string;provenance:string;cents:number}[]>`SELECT e->>'account' AS account, r."provenance", SUM((e->>'cents')::bigint)::float8 AS cents FROM "SimulationRecord" r CROSS JOIN LATERAL jsonb_array_elements(r."data"::jsonb->'entries') e WHERE r."environmentId"=${environment.id} AND r.kind='journal' GROUP BY e->>'account',r."provenance" ORDER BY account`,
 ]);
 const sources=await prisma.simulationRecord.findMany({where:{environmentId:environment.id,id:{in:recent.map(e=>e.entityId)}},select:{id:true,provenance:true}});
 const sourceById=new Map(sources.map(row=>[row.id,row.provenance]));
 return {environment,modelConfigured:Boolean(process.env.OPENAI_API_KEY),counts:counts.map(c=>({...c,count:c._count})),tasks:tasks.map(t=>({...t,count:t._count})),recent:recent.map(e=>({...e,provenance:sourceById.get(e.entityId)??'control',data:dataOf<Record<string,unknown>>(e)})),budget,oldestWaiting,balances};
}
export async function simulationRecords(kind?:Kind,before?:string,provenance?:'live'|'seeded',status?:string,employerId?:string,memberId?:string){
 const rows=await prisma.simulationRecord.findMany({where:{environmentId:environmentId(),...(kind?{kind}:{}),...(employerId?{employerId}:{}),...(memberId?{memberId}:{}),...(provenance?{provenance}:{}),...(status?{status}:{})},orderBy:[{occurredAt:'desc'},{id:'desc'}],take:51,...(before?{cursor:{id:before},skip:1}:{})});
 if(before&&!await prisma.simulationRecord.findFirst({where:{id:before,environmentId:environmentId()}}))throw Error('Invalid record cursor.');
 return {rows:rows.slice(0,50).map(row=>{const d=dataOf<Record<string,unknown>>(row);return {id:row.id,kind:row.kind,status:row.status,provenance:row.provenance,occurredAt:row.occurredAt,dueAt:row.dueAt,parentId:row.parentId,memberId:row.memberId,employerId:row.employerId,label:String(d.name??d.title??d.scenario??d.reason??row.kind),amountCents:d.amountCents??(d.outcome as {totalAllowedCents?:number}|undefined)?.totalAllowedCents??null};}),nextCursor:rows.length>50?rows[49].id:null};
}
export async function simulationDetail(id:string){
 const row=await prisma.simulationRecord.findFirst({where:{id,environmentId:environmentId()}});if(!row)return null;
 const [children,events,tasks,parent,member,employer]=await Promise.all([
  prisma.simulationRecord.findMany({where:{environmentId:environmentId(),...(row.kind==='employer'?{employerId:id}:row.kind==='member'?{memberId:id}:{parentId:id})},orderBy:{occurredAt:'desc'},take:100,select:{id:true,kind:true,status:true,occurredAt:true}}),
  prisma.simulationEvent.findMany({where:{environmentId:environmentId(),entityId:id},orderBy:{id:'desc'},take:100}),
  prisma.simulationTask.findMany({where:{environmentId:environmentId(),entityId:id},orderBy:{dueAt:'asc'}}),
  row.parentId?prisma.simulationRecord.findFirst({where:{id:row.parentId,environmentId:environmentId()},select:{id:true,kind:true,status:true}}):null,
  row.memberId?prisma.simulationRecord.findFirst({where:{id:row.memberId,environmentId:environmentId()},select:{id:true,data:true}}):null,
  row.employerId?prisma.simulationRecord.findFirst({where:{id:row.employerId,environmentId:environmentId()},select:{id:true,data:true}}):null,
 ]);
 const relatedIds:string[]=[];const d=dataOf<Record<string,unknown>>(row);
 for(const field of ['claimId','caseId','resolvedClaimId','invoiceId','creditInvoiceId','contractId','remittanceId','decisionId','sourceEvidenceId'])if(typeof d[field]==='string')relatedIds.push(d[field] as string);
 const related=await prisma.simulationRecord.findMany({where:{environmentId:environmentId(),id:{in:relatedIds}},select:{id:true,kind:true,status:true}});
 const cohort=row.kind==='employer'?await employerCohort(row.id):null;
 return {...row,data:d,cohort,children,related,events:events.map(e=>({...e,data:dataOf<Record<string,unknown>>(e)})),tasks,parent,member:member?{id:member.id,...dataOf<{name:string}>(member)}:null,employer:employer?{id:employer.id,...dataOf<{name:string}>(employer)}:null};
}
export async function simulationEvents(after=0){
 const rows=await prisma.simulationEvent.findMany({where:{environmentId:environmentId(),id:{gt:after}},orderBy:{id:'asc'},take:100});return {rows:rows.map(r=>({...r,data:dataOf<Record<string,unknown>>(r)})),nextCursor:rows.at(-1)?.id??after};
}

export async function employerCohort(employerId:string){
 const scope=environmentId();
 const [claims,issues,commitments]=await Promise.all([
  prisma.$queryRaw<{provenance:string;submitted:number;payable:number;rejected:number;reversed:number;accessVerified:number;allowedCents:number;memberCents:number;planCents:number}[]>`SELECT "provenance", COUNT(*)::int AS submitted, COUNT(*) FILTER (WHERE "data"::jsonb->'outcome'->>'responseStatus'='P' AND "status"!='reversed')::int AS payable, COUNT(*) FILTER (WHERE "data"::jsonb->'outcome'->>'responseStatus'='R')::int AS rejected, COUNT(*) FILTER (WHERE "status"='reversed')::int AS reversed, COUNT(*) FILTER (WHERE "status"='access_verified')::int AS "accessVerified", COALESCE(SUM(("data"::jsonb->'outcome'->>'totalAllowedCents')::bigint) FILTER (WHERE "status"!='reversed'),0)::float8 AS "allowedCents", COALESCE(SUM(("data"::jsonb->'outcome'->>'patientPayCents')::bigint) FILTER (WHERE "status"!='reversed'),0)::float8 AS "memberCents", COALESCE(SUM(("data"::jsonb->'outcome'->>'planPaidCents')::bigint) FILTER (WHERE "status"!='reversed'),0)::float8 AS "planCents" FROM "SimulationRecord" WHERE "environmentId"=${scope} AND "employerId"=${employerId} AND kind='claim' GROUP BY "provenance"`,
  prisma.simulationRecord.groupBy({by:['kind','status','provenance'],where:{environmentId:scope,employerId,kind:{in:['case','pa','invoice','remittance','rebate']}},_count:true}),
  prisma.simulationRecord.findMany({where:{environmentId:scope,employerId,kind:'commitment',status:'open'},select:{id:true,dueAt:true,data:true},take:50,orderBy:{dueAt:'asc'}}),
 ]);
 return {asOf:new Date().toISOString(),cohort:{environmentId:scope,employerId,period:'All recorded history; seeded and live reported separately'},claims,work:issues.map(({_count,...i})=>({...i,count:_count})),commitments:commitments.map(c=>({...c,data:dataOf<Record<string,unknown>>(c)})),note:'Submitted includes retries. Payable claims are not evidence of cash settlement. These totals are recomputed from persisted claims; each claim retains its source calculation.'};
}
