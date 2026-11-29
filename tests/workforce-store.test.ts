import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '@/lib/db';
import { initializeWorkforce, workforceScope, setWorkforceControl, scheduleWorkforceDay, runWorkforceDay, claimEngineeringWork, updateWorkforceItem, createWorkforceItem } from '@/lib/workforce/store';

describe.skipIf(process.env.WORKFORCE_DB_TEST !== '1')('workforce Postgres transactions', () => {
  let scope: string;
  const oldSponsor = process.env.TENANT_SPONSOR_ID;
  beforeAll(async()=>{ process.env.TENANT_SPONSOR_ID=`workforce-test-${Date.now()}`; scope=workforceScope(); await initializeWorkforce(); });
  afterAll(async()=>{
    if(scope) {
      await prisma.workforceItem.deleteMany({where:{scope}});
      await prisma.workforceDay.deleteMany({where:{scope}});
      await prisma.workforceMember.deleteMany({where:{scope}});
      await prisma.workforceControl.deleteMany({where:{id:scope}});
      await prisma.job.deleteMany({where:{id:{contains:scope}}});
    }
    if(oldSponsor===undefined) delete process.env.TENANT_SPONSOR_ID; else process.env.TENANT_SPONSOR_ID=oldSponsor;
    await prisma.$disconnect();
  });
  it('deduplicates concurrent scheduling and day execution, including all financial events',async()=>{
    await setWorkforceControl(true,32);
    const [a,b]=await Promise.all([scheduleWorkforceDay(),scheduleWorkforceDay()]);
    expect(a?.id).toBe(b?.id);
    const {day}=JSON.parse(a!.payload);
    const [first,second]=await Promise.all([runWorkforceDay(day,scope),runWorkforceDay(day,scope)]);
    expect(first).toEqual(second);
    expect(first.failures).toBe(0);
    const reports=await prisma.workforceItem.findMany({where:{scope,dedupeKey:`${scope}:contact-report:${day}`}});
    expect(reports).toHaveLength(1);expect(reports[0].description).toContain('12 contacts');expect(reports[0].description).toContain('4 verified resolved');
    expect(await prisma.workforceDay.count({where:{scope}})).toBe(1);
    expect(await prisma.workforceServiceSession.count({where:{scope,notify:false}})).toBe(12);
    expect(await prisma.job.count({where:{type:'workforce-service',id:{contains:scope}}})).toBe(12);
    expect(await scheduleWorkforceDay()).toBeNull();
  });
  it('claims different tasks concurrently and refuses stale or incomplete answers',async()=>{
    const [a,b]=await Promise.all([claimEngineeringWork('A'),claimEngineeringWork('B')]);
    expect(a!.id).not.toBe(b!.id);
    const q=await updateWorkforceItem({id:a!.id,revision:a!.revision,status:'needs_input',question:'Which policy?',message:'Need a business choice.'},'A');
    await expect(updateWorkforceItem({id:q.id,revision:a!.revision,status:'queued',message:'Stale',answer:'A'},'User')).rejects.toThrow(/changed/);
    await expect(updateWorkforceItem({id:q.id,revision:q.revision,status:'queued',message:'No answer'},'User')).rejects.toThrow(/answer/);
    const resumed=await updateWorkforceItem({id:q.id,revision:q.revision,status:'queued',message:'Answered',answer:'Policy A'},'User');
    expect(resumed.answer).toBe('Policy A');
    expect(resumed.question).toBeNull();
  });
  it('deduplicates new findings without losing an existing task',async()=>{
    const value={dedupeKey:'same-bug',kind:'bug',capability:'Test',title:'Bug',description:'Evidence'};
    const [a,b]=await Promise.all([createWorkforceItem(value),createWorkforceItem(value)]);
    expect(a.id).toBe(b.id);
  });
});
