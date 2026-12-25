import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runResilienceDrill } from '@/lib/simulation/resilience';
import { prisma } from '@/lib/db';
import { advanceRun, controlSnapshot, launchRun, controlScenarios } from '@/lib/simulation/control';
import { workforceScope } from '@/lib/workforce/scope';
import { environmentId } from '@/lib/simulation/store';
describe.skipIf(process.env.SIMULATION_DB_TEST!=='1')('isolated control room',()=>{
 const prefixes:string[]=[];
 beforeEach(()=>{vi.stubEnv('TENANT_SPONSOR_ID',`control-test-${crypto.randomUUID()}`);prefixes.push(`${environmentId()}:test:`);});
 afterEach(()=>vi.unstubAllEnvs());
 afterAll(async()=>{for(const prefix of prefixes)await prisma.simulationEnvironment.deleteMany({where:{id:{startsWith:prefix}}});await prisma.$disconnect();});
 for(const scenario of controlScenarios)it(`completes ${scenario} with independent expectations and no live records`,async()=>{
  const {id}=await launchRun({scenario,seed:1,fault:'none'},'test');
  await advanceRun(id,0,'finish','test');
  const result=await controlSnapshot(id);
  expect(result.run!.checks.filter(c=>c.status!=='passed')).toEqual([]);
  expect(result.run!.pending).toBe(0);
  expect(await prisma.simulationRecord.count({where:{environmentId:environmentId()}})).toBe(0);
  expect(await prisma.simulationEnvironment.findUnique({where:{id}})).toMatchObject({enabled:false,seedThrough:90});
 });
 it('detects an injected wrong payment without contaminating the workforce',async()=>{
  const {id}=await launchRun({scenario:'routine',seed:1,fault:'incorrect_payment'},'test');
  await advanceRun(id,0,'finish','test');
  const {run}=await controlSnapshot(id);
  expect(run!.checks.find(c=>c.label==='Independent claim verification')!.status).toBe('failed');
  expect(run!.checks.find(c=>c.label==='Business outcome')!.status).toBe('failed');
  expect(run!.records.some(r=>r.kind==='verification')).toBe(true);
  expect(await prisma.workforceItem.count({where:{scope:workforceScope()}})).toBe(0);
 });
 it('replays saved inputs into a new dataset and rejects stale advances',async()=>{
  const {id}=await launchRun({scenario:'routine',seed:7,fault:'duplicate'},'test');
  await advanceRun(id,0,'next','test');
  await expect(advanceRun(id,0,'next','test')).rejects.toThrow('Run changed');
  const replay=await launchRun({scenario:'eligibility',seed:2,fault:'none'},'test',id);
  const a=(await controlSnapshot(id)).run!,b=(await controlSnapshot(replay.id)).run!;
  expect(b.config).toMatchObject({scenario:'routine',seed:7,fault:'duplicate',replayOf:id});
  expect(b.config.expected).toEqual(a.config.expected);
  expect(b.records.filter(r=>r.kind==='claim')).toHaveLength(1);
  expect(b.config.clock).toBe(b.config.start);
  vi.stubEnv('TENANT_SPONSOR_ID','foreign-environment');
  await expect(controlSnapshot(id)).rejects.toThrow('Test run not found');
 });
 it('retains approval evidence after the authorization expires',async()=>{
  const {id}=await launchRun({scenario:'pa_approve',seed:1,fault:'none'},'test');
  await advanceRun(id,0,'finish','test');await advanceRun(id,1,'next','test');
  const {run}=await controlSnapshot(id);
  expect(run!.records.some(r=>r.kind==='pa'&&r.status==='expired')).toBe(true);
  expect(run!.checks.find(c=>c.label==='pa decision')!.status).toBe('passed');
 });
 it('delays documents by three days and continues the same workflow',async()=>{
  const {id}=await launchRun({scenario:'pa_approve',seed:1,fault:'delay_documents'},'test');
  await advanceRun(id,0,'finish','test');
  const {run}=await controlSnapshot(id);
  expect(run!.events.some(e=>e.kind==='test_delay_injected')).toBe(true);
  expect(run!.checks.every(c=>c.status==='passed')).toBe(true);
 });
});

describe('injected operational recovery', () => {
  afterEach(() => vi.unstubAllEnvs());
  afterAll(() => prisma.$disconnect());

  it.each([
    { DATABASE_URL: 'postgresql://remote.invalid/glass_test' },
    { DATABASE_URL: 'postgresql://localhost/glass' },
    { DATABASE_URL_DIRECT: 'postgresql://remote.invalid/glass' },
    { SIMULATION_DB_TEST: '0' },
  ])('refuses unsafe configuration %o before creating fixtures', async overrides => {
    vi.stubEnv('SIMULATION_DB_TEST', '1');
    vi.stubEnv('DATABASE_URL', 'postgresql://localhost/glass_test');
    for (const [key, value] of Object.entries(overrides)) vi.stubEnv(key, value);
    await expect(runResilienceDrill()).rejects.toThrow('loopback test database');
  });

  it.skipIf(process.env.SIMULATION_DB_TEST !== '1')('recovers with one set of effects and an ordered incident timeline', async () => {
    vi.stubEnv('TENANT_SPONSOR_ID', `resilience-test-${crypto.randomUUID()}`);
    const report = await runResilienceDrill();
    expect(report).toMatchObject({ injected: true, passed: true, paidCalls: 0, provider: 'injected' });
    expect(report.timeline.filter(e => e.injected).map(e => e.event)).toEqual([
      'scheduler_outage', 'duplicate_and_older_ticks', 'duplicate_submission', 'provider_timeout',
      'worker_lease_expired', 'sponsor_feed_delayed', 'interrupted_before_commit', 'late_redelivery',
    ]);
    const times = report.timeline.map(e => e.at.getTime());
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(report.timeline.at(-1)).toMatchObject({
      event: 'access_verified', memberCents: 500, planCents: 2000, fills: 1, neighborUnchanged: true,
    });
    const ids = Object.values(report.environments);
    expect(await prisma.simulationEnvironment.count({ where: { id: { in: ids } } })).toBe(0);
    expect(await prisma.workforceItem.count({ where: { scope: workforceScope() } })).toBe(0);
  });
});
