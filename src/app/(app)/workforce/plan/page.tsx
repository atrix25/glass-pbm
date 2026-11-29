import { WorkforcePlan } from '@/components/workforce-plan';
import { workforcePageAccess } from '@/lib/workforce/page-access';
import { fullWorkforcePlan } from '@/lib/workforce/full-plan';
import { roadmap } from '@/lib/workforce/domain';

export const dynamic = 'force-dynamic';

export default async function WorkforcePlanPage() {
  try { await workforcePageAccess(); }
  catch { return <p role="alert">Sign in with staff access to view the full Glass plan and backlog.</p>; }
  const items = await fullWorkforcePlan();
  return <WorkforcePlan items={items} roadmap={[...roadmap]} />;
}
