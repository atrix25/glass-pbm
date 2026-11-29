import { afterAll, describe, expect, it } from 'vitest';
import { prisma } from '@/lib/db';
import { claimNextJob, deferJob } from '@/lib/jobs';
import { nextBudgetDayAt } from '@/lib/model-budget/policy';

describe('budget wait scheduling',()=>{
  it('computes next New York midnight through DST changes',()=>{
    expect(nextBudgetDayAt(new Date('2026-11-26T23:00:00Z')).toISOString()).toBe('2026-11-27T05:00:00.000Z');
    expect(nextBudgetDayAt(new Date('2026-03-08T12:00:00Z')).toISOString()).toBe('2026-03-09T04:00:00.000Z');
    expect(nextBudgetDayAt(new Date('2026-11-01T12:00:00Z')).toISOString()).toBe('2026-11-02T05:00:00.000Z');
  });
});
describe.skipIf(process.env.WORKFORCE_DB_TEST !== '1')('durable deferred jobs',()=>{
  const id=`deferral-test-${crypto.randomUUID()}`, scope={sponsorId:id,contractId:id};
  afterAll(async()=>{await prisma.jobRun.deleteMany({where:{jobId:id}});await prisma.job.deleteMany({where:{id}});await prisma.$disconnect();});
  it('does not burn retries or claim a job before its deferred time, and survives re-claim',async()=>{
    await prisma.job.create({data:{id,type:'gemma-tick',payload:JSON.stringify({scope}),maxAttempts:1}});
    const first=await claimNextJob('budget-test-worker','gemma',scope);
    expect(first?.id).toBe(id);
    await expect(deferJob(id,'budget',new Date(Date.now()+60000),'wrong-worker')).rejects.toThrow('lease');
    await deferJob(id,'budget',new Date(Date.now()+60000),'budget-test-worker');
    expect(await claimNextJob('budget-test-worker','gemma',scope)).toBeNull();
    expect((await prisma.job.findUniqueOrThrow({where:{id}})).attempts).toBe(0);
    await prisma.job.update({where:{id},data:{availableAt:new Date(Date.now()-1000)}});
    const again=await claimNextJob('budget-test-worker','gemma',scope);
    expect(again?.id).toBe(id);expect(again?.attempts).toBe(1);
  });
});
