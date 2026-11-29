import { prisma } from '@/lib/db';
import { AGENTS } from '@/lib/agents/registry';
import { workforceScope } from './scope';
import { recordedStage } from './stages';

export async function agentDashboard() {
  const scope = workforceScope();
  const [items, total, control, events] = await prisma.$transaction([
    prisma.workforceItem.findMany({where:{scope},take:5000,orderBy:[{updatedAt:'desc'},{id:'asc'}],select:{
      id:true,title:true,owner:true,capability:true,kind:true,status:true,stage:true,nextStep:true,pullRequestUrl:true,
      question:true,priority:true,revision:true,leaseUntil:true,updatedAt:true,
      serviceSession:{select:{status:true,phase:true,turn:true,outcome:true,leaseUntil:true}},
    }}),
    prisma.workforceItem.count({where:{scope}}),
    prisma.workforceControl.findUnique({where:{id:scope},select:{enabled:true,heartbeatAt:true}}),
    prisma.workforceEvent.findMany({where:{item:{scope}},orderBy:[{createdAt:'desc'},{id:'desc'}],take:30,
      select:{id:true,itemId:true,actor:true,message:true,createdAt:true,item:{select:{title:true,owner:true}}}}),
  ],{isolationLevel:'RepeatableRead'});
  return {
    observedAt:new Date().toISOString(),total,truncated:total>items.length,
    control:control?{enabled:control.enabled,heartbeatAt:control.heartbeatAt?.toISOString()??null}:null,
    items:items.map(({serviceSession,...item})=>({...item,stage:recordedStage(item.stage),updatedAt:item.updatedAt.toISOString(),leaseUntil:item.leaseUntil?.toISOString()??null,
      serviceStatus:serviceSession?.status??null,serviceLeaseUntil:serviceSession?.leaseUntil?.toISOString()??null,
      service:serviceSession?{status:serviceSession.status,phase:serviceSession.phase,completedTurns:serviceSession.turn,outcome:serviceSession.outcome}:null})),
    catalog:AGENTS.map(a=>({id:a.id,name:a.name,purpose:a.purpose,surface:a.surface,href:`/agents/${a.id}`})),
    events:events.map(e=>({...e,createdAt:e.createdAt.toISOString()})),
  };
}
export type AgentDashboard = Awaited<ReturnType<typeof agentDashboard>>;
export type DashboardItem = AgentDashboard['items'][number];

export async function agentTaskDetail(id:string) {
  const item=await prisma.workforceItem.findFirst({where:{id,scope:workforceScope()},include:{
    events:{orderBy:[{createdAt:'desc'},{id:'desc'}],take:50},
    serviceSession:{select:{status:true,outcome:true,transcript:true,runs:true,receipts:true}},
  }});
  if(!item)return null;
  return {id:item.id,revision:item.revision,description:item.description,answer:item.answer,
    evidence:JSON.parse(item.evidence) as {label:string;detail:string}[],
    events:item.events.map(e=>({id:e.id,actor:e.actor,message:e.message,at:e.createdAt.toISOString()})),
    service:item.serviceSession?{status:item.serviceSession.status,outcome:item.serviceSession.outcome,
      transcript:JSON.parse(item.serviceSession.transcript) as {role:string;text:string;execution:string;at:string}[],
      runs:JSON.parse(item.serviceSession.runs) as {phase:string;brain:string;model:string;at:string}[],receipts:JSON.parse(item.serviceSession.receipts) as unknown[]}:null,
  };
}
export type AgentTaskDetail = NonNullable<Awaited<ReturnType<typeof agentTaskDetail>>>;
