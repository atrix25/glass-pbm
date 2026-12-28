import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '@/lib/db';
import { createBudgetStore } from '@/lib/model-budget/store';
import { DAILY_LIMIT_MICROS } from '@/lib/model-budget/policy';

describe.skipIf(process.env.WORKFORCE_DB_TEST !== '1')('durable shared model allowance',()=>{
  const ids:string[]=[];
  let id:string, now:Date, store:ReturnType<typeof createBudgetStore>;
  beforeEach(async()=>{
    id=`budget-test-${crypto.randomUUID()}`;ids.push(id);now=new Date('2026-11-26T23:00:00Z');
    await prisma.modelBudgetControl.create({data:{id,enabledFromDay:'2026-11-26'}});
    store=createBudgetStore(prisma,id,()=>now);
  });
  afterAll(async()=>{
    await prisma.modelBudgetReservation.deleteMany({where:{budgetId:{in:ids}}});
    await prisma.modelBudgetDay.deleteMany({where:{budgetId:{in:ids}}});
    await prisma.modelBudgetControl.deleteMany({where:{id:{in:ids}}});
    await prisma.$disconnect();
  });
  it('atomically caps competing workers and retains holds through a new store instance',async()=>{
    const results=await Promise.allSettled(Array.from({length:25},(_,i)=>store.reserve(`agent-${i%3}`,1_000_000)));
    expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(20);
    const restarted=createBudgetStore(prisma,id,()=>now);
    expect((await restarted.snapshot()).reservedMicros).toBe(DAILY_LIMIT_MICROS);
    await expect(restarted.reserve('late',1)).rejects.toThrow('allowance');
    const row=(await prisma.modelBudgetReservation.findFirstOrThrow({where:{budgetId:id}}));
    await Promise.all([store.settle(row.id,100,10),restarted.settle(row.id,100,10)]);
    const s=await store.snapshot();expect(s.accountedMicros).toBe(600);expect(s.reservedMicros).toBe(19_000_000);
    expect(s.agents.reduce((n,a)=>n+a.accountedMicros,0)).toBe(600);
  });
  it('reads committed allowance while a writer holds the control row',async()=>{
    await store.reserve('agent', 1000);
    const before=await prisma.modelBudgetControl.findUniqueOrThrow({where:{id}});
    await prisma.$transaction(async tx=>{
      await tx.modelBudgetControl.update({where:{id},data:{haltedReason:'uncommitted pause'}});
      const result=await store.snapshot();
      expect(result.pauseReason).toBeNull();
      expect(result.reservedMicros).toBe(1000);
    },{timeout:5000});
    const committed=await prisma.modelBudgetControl.findUniqueOrThrow({where:{id}});
    expect((await store.snapshot()).pauseReason).toBe('uncommitted pause');
    expect(await prisma.modelBudgetControl.findUniqueOrThrow({where:{id}})).toEqual(committed);
    expect(before.haltedReason).toBeNull();
  });
  it('fails closed without a control and preserves empty ledgers',async()=>{
    expect(await store.snapshot()).toMatchObject({agents:[],remainingMicros:DAILY_LIMIT_MICROS});
    await expect(createBudgetStore(prisma,'missing-control').snapshot()).rejects.toThrow('unavailable');
  });
  it('carries pending and uncertain calls across midnight; completed calls free unused holds',async()=>{
    const a=await store.reserve('a',10_000_000),b=await store.reserve('b',10_000_000);
    await store.uncertain(a.id);
    now=new Date('2026-11-27T05:00:00Z');
    await expect(store.reserve('c',1)).rejects.toThrow('allowance');
    await store.settle(b.id,1000,100);
    const s=await store.snapshot();expect(s.accountedMicros).toBe(6000);expect(s.reservedMicros).toBe(10_000_000);
    expect(s.agents.find(a=>a.agentId==='a')?.uncertainCalls).toBe(1);
    expect((await prisma.modelBudgetDay.findUniqueOrThrow({where:{budgetId_day:{budgetId:id,day:'2026-11-26'}}})).accountedMicros).toBe(6000);
    await store.reserve('c',9_994_000);
    await expect(store.reserve('d',1)).rejects.toThrow('allowance');
  });
  it('resets settled allowance at midnight without resetting unresolved holds',async()=>{
    const a=await store.reserve('a',10000);await store.settle(a.id,100,10);
    now=new Date('2026-11-27T05:00:00Z');
    expect((await store.snapshot()).remainingMicros).toBe(DAILY_LIMIT_MICROS);
  });
  it('fails closed for rollout day, expired prices, invalid cost and unexpected usage overruns',async()=>{
    await prisma.modelBudgetControl.update({where:{id},data:{enabledFromDay:'2026-11-27'}});
    await expect(store.reserve('a',100)).rejects.toThrow('resume');
    expect((await store.snapshot()).remainingMicros).toBe(0);
    await prisma.modelBudgetControl.update({where:{id},data:{enabledFromDay:'2026-11-26'}});
    await expect(store.reserve('a',-1)).rejects.toThrow('Invalid');
    const a=await store.reserve('a',100);await store.settle(a.id,100,100);
    await expect(store.reserve('a',100)).rejects.toThrow('exceeded');
    await prisma.modelBudgetControl.update({where:{id},data:{haltedReason:null}});
    now=new Date('2027-01-01T05:00:00Z');
    await expect(store.reserve('a',100)).rejects.toThrow('price review');
  });
});
