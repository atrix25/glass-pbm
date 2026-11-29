import { z } from 'zod';
import { serviceAccess, serviceError, ServiceError } from '@/lib/service/access';
import { advanceRun, controlFaults, controlScenarios, controlSnapshot, launchRun } from '@/lib/simulation/control';
export const dynamic='force-dynamic';
export async function GET(request:Request){try{await serviceAccess(request);const id=z.string().max(200).optional().parse(new URL(request.url).searchParams.get('id')??undefined);return Response.json(await controlSnapshot(id));}catch(e){return serviceError(e);}}
export async function POST(request:Request){try{
 const access=await serviceAccess(request),text=await request.text();if(text.length>3000)throw new ServiceError('Request too large.',413);
 const input=z.discriminatedUnion('action',[
  z.object({action:z.literal('launch'),scenario:z.enum(controlScenarios),seed:z.number().int().min(0).max(249999),fault:z.enum(controlFaults)}),
  z.object({action:z.literal('replay'),id:z.string().min(1).max(200)}),
  z.object({action:z.literal('advance'),id:z.string().min(1).max(200),revision:z.number().int().min(0),mode:z.enum(['next','day','finish'])}),
 ]).parse(JSON.parse(text));
 if(input.action==='launch'){
  if(input.fault==='delay_documents'&&!['pa_approve','appeal_overturn'].includes(input.scenario))throw new ServiceError('Document delay requires a PA or appeal scenario.');
  return Response.json(await launchRun(input,access.actor));
 }
 if(input.action==='replay')return Response.json(await launchRun({scenario:'routine',seed:1,fault:'none'},access.actor,input.id));
 return Response.json(await advanceRun(input.id,input.revision,input.mode,access.actor));
}catch(e){return serviceError(e);}}
