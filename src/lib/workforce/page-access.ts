import { headers } from 'next/headers';
import { serviceAccess } from '@/lib/service/access';
/** Match API authorization before server-rendering workforce data. */
export async function workforcePageAccess(){
  return serviceAccess(new Request('https://glass.invalid/workforce/tasks',{headers:new Headers(await headers())}));
}
