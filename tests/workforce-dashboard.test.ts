import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '@/lib/db';
import { workState, recordedStage, progressInput } from '@/lib/workforce/stages';
import { recordWorkProgress } from '@/lib/workforce/progress';
import { agentDashboard, agentTaskDetail } from '@/lib/workforce/dashboard';
import { workforceScope } from '@/lib/workforce/scope';
import { createWorkforceItem } from '@/lib/workforce/store';

it('does not infer progress or running work from titles, expired leases, or old status',()=>{
  expect(recordedStage(null)).toBe('unreported');expect(recordedStage('shipped')).toBe('unreported');
  expect(workState({status:'in_progress',leaseUntil:null},Date.now())).toBe('Activity overdue');
  expect(workState({status:'in_progress',leaseUntil:'2000-01-01'},Date.now())).toBe('Activity overdue');
  expect(workState({status:'queued',leaseUntil:null,serviceStatus:'running',serviceLeaseUntil:new Date(Date.now()+60000).toISOString()},Date.now())).toBe('Running');
  expect(workState({status:'queued',leaseUntil:null,serviceStatus:'running',serviceLeaseUntil:null},Date.now())).toBe('Activity overdue');
  expect(workState({status:'queued',leaseUntil:null,serviceStatus:'waiting_budget'},Date.now())).toBe('Waiting for model allowance');
});
it('accepts only real-shaped HTTPS GitHub PR references',()=>{
  const input={id:'a',revision:0,stage:'pr',nextStep:'Review',message:'Opened PR'};
  for(const url of ['javascript:alert(1)','https://evil.test/a/b/pull/1','https://github.com/a/b/issues/1','https://user:password@github.com/a/b/pull/1'])expect(progressInput.safeParse({...input,pullRequestUrl:url}).success).toBe(false);
  expect(progressInput.safeParse({...input,pullRequestUrl:'https://github.com/acme/glass/pull/12'}).success).toBe(true);
});
describe.skipIf(process.env.WORKFORCE_DB_TEST!=='1')('agent dashboard persisted progress',()=>{
  const oldSponsor=process.env.TENANT_SPONSOR_ID;let scope:string;let foreignId:string;
  beforeAll(async()=>{process.env.TENANT_SPONSOR_ID=`dashboard-test-${Date.now()}`;scope=workforceScope();const f=await prisma.workforceItem.create({data:{scope:scope+':foreign',dedupeKey:scope+':foreign',kind:'case',capability:'Test',title:'Private task',description:'Do not expose',owner:'Foreign agent'}});foreignId=f.id;});
  afterAll(async()=>{await prisma.workforceItem.deleteMany({where:{scope:{in:[scope,scope+':foreign']}}});await prisma.workforceControl.deleteMany({where:{id:scope}});if(oldSponsor===undefined)delete process.env.TENANT_SPONSOR_ID;else process.env.TENANT_SPONSOR_ID=oldSponsor;await prisma.$disconnect();});
  it('scopes reads and mutations, rejects stale updates, and persists stages without claiming completion',async()=>{
    const item=await createWorkforceItem({dedupeKey:'dashboard-case',kind:'feature',capability:'Test',title:'Testing does not mean tested',description:'Acceptance',owner:'Test engineer'},'Test');
    const value={id:item.id,revision:0,stage:'testing',nextStep:'Run integration checks',message:'Preparing checks'};
    const out=await recordWorkProgress(value,'Test engineer');expect(out.revision).toBe(1);
    await expect(recordWorkProgress(value,'Other')).rejects.toThrow(/changed/);
    await expect(recordWorkProgress({...value,id:foreignId},'Other')).rejects.toThrow(/not found/);
    expect(await agentTaskDetail(foreignId)).toBeNull();
    const dashboard=await agentDashboard();expect(dashboard.items.some(i=>i.id===foreignId)).toBe(false);
    const saved=dashboard.items.find(i=>i.id===item.id)!;expect(saved.stage).toBe('testing');expect(saved.status).toBe('queued');expect(saved.leaseUntil).toBeNull();
    const detail=await agentTaskDetail(item.id);expect(detail?.events[0].message).toContain('Stage: testing');expect(detail?.evidence).toEqual([]);
    await expect(recordWorkProgress({...value,revision:1,stage:'pr'},'Test')).rejects.toThrow(/URL/);
    await recordWorkProgress({...value,revision:1,stage:'pr',pullRequestUrl:'https://github.com/acme/glass/pull/12'},'Test');
    const pr=await prisma.workforceItem.findUniqueOrThrow({where:{id:item.id}});expect(pr.status).toBe('queued');expect(pr.pullRequestUrl).toContain('/pull/12');
    await prisma.workforceItem.update({where:{id:item.id},data:{status:'done'}});
    await expect(recordWorkProgress({...value,revision:pr.revision},'Test')).rejects.toThrow(/Reopen/);
  });
});
