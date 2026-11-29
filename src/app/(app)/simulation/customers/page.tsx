import { workforcePageAccess } from '@/lib/workforce/page-access';
import { CustomerCallLab } from '@/components/customer-call-lab';
export const dynamic='force-dynamic';
export default async function CustomerCallsPage(){await workforcePageAccess();return <CustomerCallLab/>;}
