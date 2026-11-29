import { z } from 'zod';
import { serviceAccess, serviceError, ServiceError } from '@/lib/service/access';
import { kinds } from '@/lib/simulation/domain';
import { configureSimulation, initializeSimulation, retrySimulationTask, reviewConversation } from '@/lib/simulation/store';
import { simulationDetail, simulationEvents, simulationRecords, simulationSnapshot } from '@/lib/simulation/queries';
export const dynamic='force-dynamic';
export async function GET(request:Request){try{
 await serviceAccess(request);
 const query=z.object({view:z.enum(['summary','records','events','detail']).default('summary'),id:z.string().max(100).optional(),kind:z.enum(kinds).optional(),before:z.string().max(100).optional(),after:z.coerce.number().int().min(0).default(0),provenance:z.enum(['live','seeded']).optional(),status:z.string().max(80).optional(),employer:z.string().max(100).optional(),member:z.string().max(100).optional()}).parse(Object.fromEntries(new URL(request.url).searchParams));
 if(query.view==='records')return Response.json(await simulationRecords(query.kind,query.before,query.provenance,query.status,query.employer,query.member));
 if(query.view==='events')return Response.json(await simulationEvents(query.after));
 if(query.view==='detail'){if(!query.id)throw new ServiceError('Record ID required.');const row=await simulationDetail(query.id);if(!row)throw new ServiceError('Record not found.',404);return Response.json(row);}
 return Response.json(await simulationSnapshot());
}catch(error){return serviceError(error);}}
export async function POST(request:Request){try{
 const access=await serviceAccess(request);const raw=await request.text();if(raw.length>5000)throw new ServiceError('Request too large.',413);
 const body=z.discriminatedUnion('action',[
  z.object({action:z.literal('initialize')}),
  z.object({action:z.literal('review'),id:z.string().min(1).max(100),revision:z.number().int().min(0),verdict:z.enum(['accurate','inaccurate']),note:z.string().trim().min(10).max(2000)}),
  z.object({action:z.literal('configure'),enabled:z.boolean(),claimsPerMinute:z.number().int().min(1).max(60).optional(),contactsPerMinute:z.number().int().min(1).max(10).optional()}),
  z.object({action:z.literal('retry'),id:z.string().min(1).max(100)}),
 ]).parse(JSON.parse(raw));
 if(body.action==='initialize')return Response.json(await initializeSimulation());
 if(body.action==='review')return Response.json(await reviewConversation(body,access.actor));
 if(body.action==='retry')return Response.json(await retrySimulationTask(body.id));
 const {action:_,...input}=body;void _;return Response.json(await configureSimulation(input));
}catch(error){return serviceError(error);}}
