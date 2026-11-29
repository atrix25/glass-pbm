import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '@/lib/db';
import { runWorkforceDay } from '@/lib/workforce/store';
import { workforceScope } from '@/lib/workforce/scope';
import { addDays, dateInNewYork } from '@/lib/workforce/domain';
import { lifecycleMember } from '@/lib/workforce/lifecycle';
import type { MemberState, WorldEvent } from '@/lib/workforce/simulation';

describe.skipIf(process.env.WORKFORCE_DB_TEST !== '1')('persistent lifecycle daily transactions', () => {
  let scope: string;
  const scopes: string[] = [];
  beforeEach(async () => {
    vi.stubEnv('TENANT_SPONSOR_ID', `lifecycle-test-${crypto.randomUUID()}`);
    scope = workforceScope(); scopes.push(scope);
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    for (const scope of scopes) {
      await prisma.workforceItem.deleteMany({ where: { scope } });
      await prisma.workforceDay.deleteMany({ where: { scope } });
      await prisma.workforceMember.deleteMany({ where: { scope } });
      await prisma.workforceControl.deleteMany({ where: { id: scope } });
      await prisma.job.deleteMany({ where: { id: { contains: scope } } });
    }
    await prisma.$disconnect();
  });
  it('persists coverage rejection, then causally linked paid recovery, without duplicating daily state on retry', async () => {
    const day = addDays(dateInNewYork(), -3), secondDay = addDays(day, 1);
    await prisma.workforceControl.create({ data: { id: scope, enabled: true, claimsPerDay: 16, lastDay: addDays(day, -1) } });
    const member = lifecycleMember({ id: 'synthetic-member-0001', oop: 0, planYear: day.slice(0, 4) }, day);
    member.lifecycle.coverageStart = secondDay; member.lifecycle.gapDays = 0;
    await prisma.workforceMember.create({ data: { id: `${scope}:${member.id}`, scope, state: JSON.stringify(member) } });
    const [first, retry] = await Promise.all([runWorkforceDay(day, scope), runWorkforceDay(day, scope)]);
    expect(first).toEqual(retry); expect(first.scenarioVersion).toBe(2); expect(first.failures).toBe(0);
    const rejected = JSON.parse((await prisma.workforceMember.findUniqueOrThrow({ where: { id: `${scope}:${member.id}` } })).state) as MemberState;
    expect(rejected.lastFill).toBeUndefined(); expect(rejected.lifecycle!.pendingCases).toHaveLength(1);
    const saved = await prisma.workforceDay.findUniqueOrThrow({ where: { id: `${scope}:${day}` } });
    await runWorkforceDay(secondDay, scope);
    const paid = await prisma.workforceMember.findUniqueOrThrow({ where: { id: `${scope}:${member.id}` } });
    const state = JSON.parse(paid.state) as MemberState;
    expect(state.lastFill).toBe(secondDay); expect(state.oop).toBe(500); expect(state.lifecycle!.pendingCases).toEqual([]);
    const later = await prisma.workforceDay.findUniqueOrThrow({ where: { id: `${scope}:${secondDay}` } });
    const oldEvents = JSON.parse(saved.events) as WorldEvent[], newEvents = JSON.parse(later.events) as WorldEvent[];
    const outcome = newEvents.find(e => e.journey.endsWith(member.id) && e.kind === 'prior_case_outcome')!;
    for (const id of outcome.data.priorCaseEvents as string[]) expect(oldEvents.some(e => e.id === id && e.kind === 'case_opened')).toBe(true);
    expect(newEvents.some(e => e.id === outcome.data.resolvedClaimEvent && e.data.checksPassed === true)).toBe(true);
    await runWorkforceDay(secondDay, scope);
    expect((await prisma.workforceMember.findUniqueOrThrow({ where: { id: paid.id } })).state).toBe(paid.state);
    expect((await prisma.workforceDay.findUniqueOrThrow({ where: { id: saved.id } })).events).toBe(saved.events);
    expect(await prisma.workforceDay.count({ where: { scope } })).toBe(2);
    await expect(runWorkforceDay(secondDay, `${scope}-other`)).rejects.toThrow('scope');
  });
});
