import { workforcePageAccess } from '@/lib/workforce/page-access';
import { SimulationControl } from '@/components/simulation-control';
export const dynamic='force-dynamic';
export default async function ControlPage(){await workforcePageAccess();return <SimulationControl/>;}
