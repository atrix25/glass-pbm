import { afterAll, describe, expect, it } from 'vitest';
import { prisma } from '@/lib/db';

describe.skipIf(process.env.WORKFORCE_DB_TEST !== '1')('legacy raw SQL transaction adapter', () => {
  afterAll(() => prisma.$disconnect());
  it('keeps all four raw methods on their transaction connection under concurrency', async () => {
    const run = () => prisma.$transaction(async tx => {
      await tx.$executeRawUnsafe('CREATE TEMP TABLE "RawTransactionProbe" ("probeValue" TEXT) ON COMMIT DROP');
      await tx.$executeRaw`INSERT INTO RawTransactionProbe (probeValue) VALUES (${'first'})`;
      await tx.$executeRawUnsafe('INSERT INTO RawTransactionProbe (probeValue) VALUES (?)', 'second');
      const a = await tx.$queryRaw<{probeValue:string}[]>`SELECT probeValue FROM RawTransactionProbe ORDER BY probeValue`;
      const b = await tx.$queryRawUnsafe('SELECT probeValue FROM RawTransactionProbe ORDER BY probeValue');
      expect(a).toEqual([{probeValue:'first'},{probeValue:'second'}]);
      expect(b).toEqual(a);
    }, { timeout: 3000, maxWait: 3000 });
    await Promise.all([run(), run()]);
  });
  it('rolls raw writes back with ORM writes when an interactive transaction fails', async () => {
    const id = `raw-rollback-${crypto.randomUUID()}`;
    await expect(prisma.$transaction(async tx => {
      await tx.workforceControl.create({data:{id}});
      await tx.$executeRaw`UPDATE WorkforceControl SET claimsPerDay = ${77} WHERE id = ${id}`;
      const rows = await tx.$queryRawUnsafe<{claimsPerDay:number}[]>('SELECT claimsPerDay FROM WorkforceControl WHERE id = ?',id);
      expect(rows[0].claimsPerDay).toBe(77);
      throw Error('rollback-probe');
    })).rejects.toThrow('rollback-probe');
    expect(await prisma.workforceControl.findUnique({where:{id}})).toBeNull();
  });
  it('retains lazy Prisma promises and batch transaction rollback', async () => {
    const id = `raw-batch-${crypto.randomUUID()}`;
    await expect(prisma.$transaction([
      prisma.$executeRaw`INSERT INTO WorkforceControl (id, "updatedAt") VALUES (${id}, CURRENT_TIMESTAMP)`,
      prisma.$queryRawUnsafe('SELECT 1 / 0'),
    ])).rejects.toThrow();
    expect(await prisma.workforceControl.findUnique({where:{id}})).toBeNull();
  });
});
