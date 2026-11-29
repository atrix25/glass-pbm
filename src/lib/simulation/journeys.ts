import { prisma } from '@/lib/db';
import { dataOf, environmentId } from './store';
import { reviewSignals, type ReviewedConversation } from './review';

export async function reviewQueue(before?:string){
 const scope=environmentId();
 if(before&&!await prisma.simulationRecord.findFirst({where:{environmentId:scope,id:before,kind:'conversation'}}))throw Error('Invalid review cursor.');
 const records=await prisma.simulationRecord.findMany({where:{environmentId:scope,kind:'conversation'},orderBy:[{occurredAt:'desc'},{id:'desc'}],take:51,...(before?{cursor:{id:before},skip:1}:{})});
 const rows=records.slice(0,50).map(r=>{const d=dataOf<ReviewedConversation>(r);return {...r,data:d,signals:reviewSignals(d)};});
 const caseIds=rows.map(r=>r.data.caseId);
 const cases=await prisma.simulationRecord.findMany({where:{environmentId:scope,kind:'case',id:{in:caseIds}},select:{id:true,status:true}});
 const caseMap=new Map(cases.map(c=>[c.id,c.status]));
 return {rows:rows.map(r=>({...r,caseStatus:caseMap.get(r.data.caseId)??'unknown'})),nextCursor:records.length>50?records[49].id:null};
}

/** Follow only causal descendants and explicit invoice references, never an employer-wide join. */
export async function memberJourney(memberId:string){
 const scope=environmentId();
 const member=await prisma.simulationRecord.findFirst({where:{id:memberId,environmentId:scope,kind:'member'}});if(!member)return null;
 const records=await prisma.$queryRaw<{id:string}[]>`
 WITH RECURSIVE linked AS (
  SELECT r.id FROM "SimulationRecord" r WHERE r."environmentId"=${scope} AND (r."memberId"=${memberId} OR r.id=${memberId})
  UNION
  SELECT r.id FROM linked l
  JOIN "SimulationRecord" s ON s.id=l.id AND s."environmentId"=${scope}
  JOIN "SimulationRecord" r ON r."parentId"=l.id OR r.id=s."data"::jsonb->>'invoiceId' OR r.id=s."data"::jsonb->>'creditInvoiceId'
  WHERE r."environmentId"=${scope}
 ) SELECT id FROM linked LIMIT 2001`;
 const ids=records.slice(0,2000).map(r=>r.id);
 const [rows,events,tasks]=await Promise.all([
  prisma.simulationRecord.findMany({where:{environmentId:scope,id:{in:ids}},orderBy:[{occurredAt:'asc'},{id:'asc'}]}),
  prisma.simulationEvent.findMany({where:{environmentId:scope,entityId:{in:ids}},orderBy:[{occurredAt:'desc'},{id:'desc'}],take:301}),
  prisma.simulationTask.findMany({where:{environmentId:scope,entityId:{in:ids},status:{not:'done'}},orderBy:{dueAt:'asc'},take:101}),
 ]);
 return {member:{...member,data:dataOf<{name:string;oop:number;deductible:number}>(member)},rows:rows.map(r=>({...r,data:dataOf<Record<string,unknown>>(r),shared:!r.memberId&&r.id!==memberId})),events:events.slice(0,300),tasks:tasks.slice(0,100),truncated:records.length>2000||events.length>300||tasks.length>100};
}
