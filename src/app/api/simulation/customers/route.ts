import { z } from 'zod';
import { serviceAccess, serviceError, ServiceError } from '@/lib/service/access';
import { customerTestSnapshot, labInput, launchCustomerTest, reviewCustomerTest, setCustomerTestState } from '@/lib/simulation/customer-lab';
export const dynamic='force-dynamic';
const id=z.string().min(1).max(250);
export async function GET(request:Request){try{
 await serviceAccess(request);
 return Response.json(await customerTestSnapshot(id.optional().parse(new URL(request.url).searchParams.get('id')??undefined)));
}catch(e){return serviceError(e);}}
export async function POST(request:Request){try{
 const access=await serviceAccess(request),text=await request.text();if(text.length>5000)throw new ServiceError('Request too large.',413);
 const input=z.discriminatedUnion('action',[
  labInput.extend({action:z.literal('launch'),replayOf:id.optional()}),
  z.object({action:z.literal('state'),id,revision:z.number().int().nonnegative(),status:z.enum(['running','paused'])}),
  z.object({action:z.literal('review'),id,revision:z.number().int().nonnegative(),verdict:z.enum(['accurate','inaccurate']),note:z.string().min(10).max(2000)}),
 ]).parse(JSON.parse(text));
 if(input.action==='launch')return Response.json(await launchCustomerTest(input,access.actor,input.replayOf));
 if(input.action==='review')return Response.json(await reviewCustomerTest(input.id,input.revision,input.verdict,input.note,access.actor));
 return Response.json(await setCustomerTestState(input.id,input.revision,input.status,access.actor));
}catch(e){return serviceError(e);}}
