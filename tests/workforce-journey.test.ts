import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '@/lib/db';
import { startEligibilityJourney, advanceEligibilityJourney } from '@/lib/workforce/journey';
import { workforceScope, updateWorkforceItem } from '@/lib/workforce/store';
import { adjudicate } from '@/lib/engine/adjudicate';

describe.skipIf(process.env.WORKFORCE_DB_TEST!=='1')('persisted synthetic eligibility journey',()=>{
  const scopes:string[]=[];let scope:string;
  beforeEach(async()=>{vi.stubEnv('TENANT_SPONSOR_ID',`journey-test-${crypto.randomUUID()}`);scope=workforceScope();scopes.push(scope);await prisma.workforceControl.create({data:{id:scope,enabled:true}});});
  afterEach(()=>vi.unstubAllEnvs());
  afterAll(async()=>{for(const scope of scopes){await prisma.workforceItem.deleteMany({where:{scope}});await prisma.job.deleteMany({where:{id:{contains:scope}}});await prisma.workforceControl.deleteMany({where:{id:scope}});}await prisma.$disconnect();});
  it('persists a real correction and retry once under concurrent jobs and verifies the stored results',async()=>{
    const [a,b]=await Promise.all([startEligibilityJourney('2026-11-26'),startEligibilityJourney('2026-11-26')]);expect(a.id).toBe(b.id);
    for(let revision=0;revision<5;revision++)await Promise.all([advanceEligibilityJourney(a.id,revision),advanceEligibilityJourney(a.id,revision)]);
    const result=await prisma.workforceJourney.findUniqueOrThrow({where:{id:a.id},include:{enrollment:true,serviceCase:true,claims:{include:{entries:true}},item:{include:{events:true}}}});
    expect(result.stage).toBe('verified');expect(result.revision).toBe(5);expect(result.claims).toHaveLength(2);
    expect(result.enrollment?.effectiveDay).toBe('2026-01-01');expect(result.enrollment?.version).toBe(1);expect(result.enrollment?.oopCents).toBe(500);
    expect(result.serviceCase?.status).toBe('resolved');expect(result.serviceCase?.resolvedClaimId).toBe(`${a.id}:attempt:1`);
    const claims=[...result.claims].sort((x,y)=>x.attempt-y.attempt);
    expect(JSON.parse(claims[0].outcome).rejectCodes).toContain('67');expect(claims[0].entries).toHaveLength(0);
    expect(JSON.parse(claims[1].outcome).planPaidCents).toBe(2000);expect(claims[1].entries.map(e=>e.amountCents).sort((a,b)=>a-b)).toEqual([-2000,2000]);
    expect(result.item.status).toBe('done');expect(result.item.events).toHaveLength(6);expect(JSON.parse(result.verification!).passed).toBe(true);
    expect(await prisma.job.count({where:{id:{startsWith:`workforce-journey:${a.id}:`}}})).toBe(5);
  });
  it('blocks unverified source evidence; a Slack-style answer alone cannot change enrollment',async()=>{
    const j=await startEligibilityJourney('2026-11-25');const source=JSON.parse(j.source);source.verified=false;
    await prisma.workforceJourney.update({where:{id:j.id},data:{source:JSON.stringify(source)}});
    await advanceEligibilityJourney(j.id,0);await advanceEligibilityJourney(j.id,1);
    const item=await prisma.workforceItem.findUniqueOrThrow({where:{id:j.itemId}});expect(item.status).toBe('needs_input');
    await updateWorkforceItem({id:item.id,revision:item.revision,status:'queued',message:'Answer received',answer:'Just approve it.'},'Test user');
    await advanceEligibilityJourney(j.id,2);
    expect((await prisma.workforceJourney.findUniqueOrThrow({where:{id:j.id}})).stage).toBe('blocked');
    expect((await prisma.workforceEnrollment.findUniqueOrThrow({where:{journeyId:j.id}})).effectiveDay).toBe('2026-11-26');
  });
  it('detects a corrupted financial posting and keeps the service case unresolved',async()=>{
    const j=await startEligibilityJourney('2026-11-24');for(let r=0;r<4;r++)await advanceEligibilityJourney(j.id,r);
    await prisma.workforceLedgerEntry.update({where:{id:`${j.id}:attempt:1:payable`},data:{amountCents:-1999}});
    await advanceEligibilityJourney(j.id,4);
    expect((await prisma.workforceJourney.findUniqueOrThrow({where:{id:j.id}})).stage).toBe('failed');
    expect((await prisma.workforceServiceCase.findUniqueOrThrow({where:{journeyId:j.id}})).closedAt).toBeNull();
    expect(await prisma.workforceItem.count({where:{scope,kind:'bug'}})).toBe(1);
  });
  it('rolls back a crashed step, refuses source changes and isolates other scopes',async()=>{
    const j=await startEligibilityJourney('2026-11-23');
    await expect(advanceEligibilityJourney(j.id,0,()=>{throw Error('crash');})).rejects.toThrow('crash');
    expect(await prisma.workforceClaim.count({where:{journeyId:j.id}})).toBe(0);
    await advanceEligibilityJourney(j.id,0);await advanceEligibilityJourney(j.id,1);
    const source=JSON.parse(j.source);source.memberId='someone-else';await prisma.workforceJourney.update({where:{id:j.id},data:{source:JSON.stringify(source)}});
    await expect(advanceEligibilityJourney(j.id,2)).rejects.toThrow('evidence changed');
    expect((await prisma.workforceEnrollment.findUniqueOrThrow({where:{journeyId:j.id}})).version).toBe(0);
    vi.stubEnv('TENANT_SPONSOR_ID','unrelated-scope');await expect(advanceEligibilityJourney(j.id,2)).rejects.toThrow();
  });
  it('rejects incorrect engine money before creating a financial posting',async()=>{
    const j=await startEligibilityJourney('2026-11-22');for(let r=0;r<3;r++)await advanceEligibilityJourney(j.id,r);
    await advanceEligibilityJourney(j.id,3,ctx=>({...adjudicate(ctx),planPaidCents:1}));
    const claim=await prisma.workforceClaim.findUniqueOrThrow({where:{id:`${j.id}:attempt:1`},include:{entries:true}});
    expect(claim.entries).toHaveLength(0);expect((await prisma.workforceJourney.findUniqueOrThrow({where:{id:j.id}})).stage).toBe('failed');
  });
});
