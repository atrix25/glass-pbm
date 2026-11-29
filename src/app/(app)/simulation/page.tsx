import { workforcePageAccess } from '@/lib/workforce/page-access';
import { SimulationLive } from '@/components/simulation-live';
export const dynamic='force-dynamic';
export default async function SimulationPage(){await workforcePageAccess();return <div className="mx-auto max-w-7xl p-6"><SimulationLive/></div>;}
