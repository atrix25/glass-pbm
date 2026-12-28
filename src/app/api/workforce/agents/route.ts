import { serviceAccess, serviceError, serviceReadError } from '@/lib/service/access';
import { agentDashboard, agentTaskDetail } from '@/lib/workforce/dashboard';
import { recordWorkProgress } from '@/lib/workforce/progress';
export const dynamic = 'force-dynamic';
export async function GET(request:Request) {
  try {
    await serviceAccess(request);
    const id=new URL(request.url).searchParams.get('item');
    const data=id?await agentTaskDetail(id):await agentDashboard();
    return data?Response.json(data,{headers:{'Cache-Control':'no-store'}}):Response.json({error:'Work item not found.'},{status:404});
  } catch(error){return serviceReadError(error)}
}
export async function POST(request:Request) {
  try {
    const access=await serviceAccess(request),raw=await request.text();
    if(raw.length>60000)return Response.json({error:'Request too large.'},{status:413});
    return Response.json(await recordWorkProgress(JSON.parse(raw),access.actor));
  } catch(error){return serviceError(error)}
}
