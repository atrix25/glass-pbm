import { startEligibilityJourney } from '@/lib/workforce/journey';
import { z } from 'zod';
import { serviceAccess, serviceError, serviceReadError } from '@/lib/service/access';
import { prisma } from '@/lib/db';
import { workforceScope, workforceSnapshot, initializeWorkforce, setWorkforceControl, scheduleWorkforceDay, createWorkforceItem, updateWorkforceItem, retryWorkforceJob, bulkAcceptWorkforceItems } from '@/lib/workforce/store';

export const dynamic = 'force-dynamic';
export async function GET(request: Request) {
  try {
    await serviceAccess(request);
    const day = new URL(request.url).searchParams.get('day');
    if (day) {
      z.string().regex(/^\d{4}-\d{2}-\d{2}$/).parse(day);
      const row = await prisma.workforceDay.findUnique({ where: { scope_day: { scope: workforceScope(), day } } });
      if (!row) return Response.json({ error: 'Day not found.' }, { status: 404 });
      return Response.json({ day, summary: JSON.parse(row.summary), events: JSON.parse(row.events) });
    }
    return Response.json(await workforceSnapshot());
  } catch (error) { return serviceReadError(error); }
}

export async function POST(request: Request) {
  try {
    const access = await serviceAccess(request);
    const raw = await request.text();
    if (raw.length > 60000) return Response.json({ error: 'Request too large.' }, { status: 413 });
    const body = z.object({ action: z.enum(['initialize', 'configure', 'run', 'create', 'update', 'retry', 'journey', 'bulk-accept']), input: z.unknown().optional() }).parse(JSON.parse(raw));
    if (body.action === 'journey') return Response.json(await startEligibilityJourney());
    if (body.action === 'initialize') return Response.json(await initializeWorkforce());
    if (body.action === 'configure') {
      const input = z.object({ enabled: z.boolean(), claimsPerDay: z.number().int().min(16).max(1000).optional() }).parse(body.input);
      return Response.json(await setWorkforceControl(input.enabled, input.claimsPerDay));
    }
    if (body.action === 'run') return Response.json({ job: await scheduleWorkforceDay() });
    if (body.action === 'retry') return Response.json(await retryWorkforceJob(z.object({id:z.string()}).parse(body.input).id));
    if (body.action === 'bulk-accept') return Response.json(await bulkAcceptWorkforceItems(body.input, access.actor));
    if (body.action === 'create') return Response.json(await createWorkforceItem(body.input, access.actor));
    return Response.json(await updateWorkforceItem(body.input, access.actor));
  } catch (error) { return serviceError(error); }
}
