import 'server-only';
import { prisma } from '@/lib/db';
import { workforceScope } from './scope';

/** Read the entire persisted backlog from one repeatable-read database view. */
export async function fullWorkforcePlan() {
  const scope = workforceScope();
  const items = await prisma.$transaction(async (tx) => {
    const total = await tx.workforceItem.count({ where: { scope } });
    const pageSize = 500;
    const all = [];
    for (let skip = 0; skip < total; skip += pageSize) {
      const page = await tx.workforceItem.findMany({
        where: { scope },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        skip,
        take: pageSize,
        select: {
          id: true, dedupeKey: true, title: true, description: true, kind: true,
          capability: true, status: true, priority: true, owner: true, revision: true,
          stage: true, nextStep: true, question: true, evidence: true,
          createdAt: true, updatedAt: true,
        },
      });
      all.push(...page);
    }
    return all;
  }, { isolationLevel: 'RepeatableRead', timeout: 60000, maxWait: 65000 });

  return items.map((item) => ({
    ...item,
    evidence: JSON.parse(item.evidence) as { label: string; detail: string }[],
    createdAt: item.createdAt.toISOString(),
    updatedAt: item.updatedAt.toISOString(),
  }));
}

export type FullWorkforcePlanItem = Awaited<ReturnType<typeof fullWorkforcePlan>>[number];
