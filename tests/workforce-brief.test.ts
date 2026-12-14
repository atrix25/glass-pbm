import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { judge } from '@/lib/agents/brain';
import { prisma } from '@/lib/db';
import { reconcileAccountDay } from '@/lib/workforce/account-evidence';
import { answerDailyAccountQuestion } from '@/lib/workforce/brief';
import { addDays, type Evidence } from '@/lib/workforce/domain';
import { workforceScope } from '@/lib/workforce/scope';
import { simulateDay, type WorldEvent } from '@/lib/workforce/simulation';
import { runWorkforceDay } from '@/lib/workforce/store';

vi.mock('@/lib/agents/brain', () => ({ judge: vi.fn() }));

const day = '2026-11-25';
type Totals = Pick<ReturnType<typeof simulateDay>['summary'], 'calls' | 'resolvedCalls' | 'openCases' | 'planPaidCents'>;

describe('daily account source reconciliation', () => {
  it.each([1, 2] as const)('reconciles version %i and excludes reversed obligations', version => {
    const simulation = simulateDay(day, 16, [], undefined, version);
    const { events, summary } = simulation;
    expect(events.some(event => event.kind === 'ledger_reversed')).toBe(true);
    const gross = events.filter(event => event.kind === 'ledger_posted')
      .reduce((sum, event) => sum + Number(event.data.planReceivableCents), 0);
    expect(summary.planPaidCents).toBeLessThan(gross);

    const result = reconcileAccountDay({ id: 'batch', scope: 'test-scope', day, summary: JSON.stringify(summary), events: JSON.stringify(events) });
    expect(result).toMatchObject({ ok: true, receipt: {
      totals: {
        calls: summary.calls, resolvedCalls: summary.resolvedCalls, openCases: summary.openCases, planPaidCents: summary.planPaidCents,
      },
      source: { workforceDayId: 'batch', fromDay: day, untilDay: '2026-11-26', timeZone: 'America/New_York', scenarioVersion: version },
    } });
    if (!result.ok) throw Error(result.reason);
    expect(result.question.detail).toContain(version === 1 ? 'How many members had access problems' : `For the ${day} New York synthetic batch`);
    expect(reconcileAccountDay({
      id: 'batch', scope: 'test-scope', day, summary: JSON.stringify(summary), events: JSON.stringify([...events, events[0]]),
    })).toMatchObject({ ok: false, reason: expect.stringContaining('Duplicate') });
  });
});

describe.skipIf(process.env.SIMULATION_DB_TEST !== '1')('persisted account brief', () => {
  let scope: string;
  const scopes: string[] = [];
  const modelResult = (totals: Totals) => ({
    value: {
      answer: 'The totals describe only this batch.', complaintResponse: 'The linked rejection is under review.',
      calls: totals.calls, resolvedCalls: totals.resolvedCalls, openCases: totals.openCases, planPaidCents: totals.planPaidCents,
    },
    brain: 'model' as const, model: 'injected-test-provider', usage: { inputTokens: 10, outputTokens: 20, costMillicents: 1 }, elapsedMs: 25,
    fallbackReason: undefined, reservationId: 'injected-reservation', budgetBlocked: false,
  });
  beforeEach(async () => {
    vi.stubEnv('TENANT_SPONSOR_ID', `account-test-${crypto.randomUUID()}`);
    scope = workforceScope();
    scopes.push(scope);
    vi.mocked(judge).mockReset();
    await prisma.workforceControl.create({ data: { id: scope, enabled: true, claimsPerDay: 16, lastDay: addDays(day, -1) } });
    const summary = await runWorkforceDay(day, scope) as Totals;
    vi.mocked(judge).mockResolvedValue(modelResult(summary));
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    const scoped = { scope: { in: scopes } };
    await prisma.workforceServiceSession.deleteMany({ where: scoped });
    await prisma.workforceJourney.deleteMany({ where: scoped });
    await prisma.workforceItem.deleteMany({ where: scoped });
    await prisma.workforceDay.deleteMany({ where: scoped });
    await prisma.workforceMember.deleteMany({ where: scoped });
    await prisma.workforceControl.deleteMany({ where: { id: { in: scopes } } });
    for (const testScope of scopes) await prisma.job.deleteMany({ where: { id: { contains: testScope } } });
    await prisma.$disconnect();
  });

  function item(kind: 'account' | 'client-complaint') {
    return prisma.workforceItem.findUniqueOrThrow({ where: { dedupeKey: `${scope}:${kind}:${day}` } });
  }

  function evidenceOf(row: { evidence: string }, label: string) {
    return (JSON.parse(row.evidence) as Evidence[]).find(entry => entry.label === label)?.detail;
  }

  it('persists both review drafts and a scoped receipt without rewriting the batch or generating twice', async () => {
    const row = await prisma.workforceDay.findUniqueOrThrow({ where: { scope_day: { scope, day } } });
    const events = JSON.parse(row.events) as WorldEvent[];
    const question = events.find(event => event.kind === 'account_question')!;
    const complaint = events.find(event => event.kind === 'client_complaint')!;
    const claim = events.find(event => event.journey === complaint.data.sourceJourney && event.kind === 'claim_adjudicated')!;
    expect((await item('account')).description).toBe(question.detail);

    await expect(answerDailyAccountQuestion(day)).resolves.toMatchObject({ numericGatePassed: true, brain: 'model' });
    const account = await item('account');
    const client = await item('client-complaint');
    expect([account.status, client.status]).toEqual(['review', 'review']);
    expect(JSON.parse(evidenceOf(account, 'Account cohort and calculation receipt')!)).toMatchObject({
      version: 1, questionEventId: question.id,
      source: { workforceDayId: row.id, scope, fromDay: day, untilDay: '2026-11-26' },
    });
    expect(evidenceOf(client, 'Source complaint and linked journey')).toContain(claim.id);
    expect(evidenceOf(client, 'Client response draft')).toContain('Unverified internal draft.');
    expect(evidenceOf(account, 'Account response draft')).toContain('Unverified internal draft.');
    expect(vi.mocked(judge).mock.calls[0][0].prompt).toContain(claim.id);
    expect(vi.mocked(judge).mock.calls[0][0].prompt).not.toContain('synthetic-member-');
    expect(await prisma.workforceDay.findUnique({ where: { id: row.id } })).toEqual(row);
    await expect(answerDailyAccountQuestion(day)).resolves.toMatchObject({ held: true });
    expect(judge).toHaveBeenCalledOnce();
  });

  it.each(['mismatched summary', 'unlinked complaint'])('holds both items before calling the model for a %s', async problem => {
    const where = { scope_day: { scope, day } };
    const row = await prisma.workforceDay.findUniqueOrThrow({ where });
    const events = JSON.parse(row.events) as WorldEvent[];
    const summary = JSON.parse(row.summary);
    if (problem === 'mismatched summary') summary.calls++;
    else events.find(event => event.kind === 'client_complaint')!.data.sourceJourney = 'missing';
    await prisma.workforceDay.update({ where, data: { summary: JSON.stringify(summary), events: JSON.stringify(events) } });

    await expect(answerDailyAccountQuestion(day)).resolves.toMatchObject({ sourceReconciled: false });
    expect(judge).not.toHaveBeenCalled();
    for (const kind of ['account', 'client-complaint'] as const) {
      const record = await item(kind);
      expect(record.status).toBe('failed');
      expect(evidenceOf(record, 'Source reconciliation failure')).toContain(row.id);
    }
  });

  it('answers a legacy stored question and describes the limits of that cohort', async () => {
    const { summary, events } = simulateDay(day, 16);
    const where = { scope_day: { scope, day } };
    const row = await prisma.workforceDay.update({ where, data: { summary: JSON.stringify(summary), events: JSON.stringify(events) } });
    vi.mocked(judge).mockResolvedValueOnce(modelResult(summary));

    await expect(answerDailyAccountQuestion(day)).resolves.toMatchObject({ numericGatePassed: true });
    expect(vi.mocked(judge).mock.calls[0][0].prompt).toContain('How many members had access problems');
    expect(evidenceOf(await item('account'), 'Reconciled batch answer')).toContain('Contact episodes do not identify unique affected members.');
    expect(await prisma.workforceDay.findUnique({ where })).toEqual(row);
  });

  it('requeues both items on budget deferral without storing a draft', async () => {
    vi.mocked(judge).mockResolvedValueOnce({
      ...modelResult(simulateDay(day, 16).summary), budgetBlocked: true, fallbackReason: 'Waiting for allowance.',
    });

    await expect(answerDailyAccountQuestion(day)).rejects.toThrow('Waiting for allowance.');
    for (const kind of ['account', 'client-complaint'] as const) {
      const record = await item(kind);
      expect(record).toMatchObject({ status: 'queued', leaseUntil: null });
      expect(evidenceOf(record, 'Account cohort and calculation receipt')).toBeUndefined();
    }
  });

  it('withholds both narratives when the model changes a total', async () => {
    vi.mocked(judge).mockImplementationOnce(async () => {
      const row = await prisma.workforceDay.findUniqueOrThrow({ where: { scope_day: { scope, day } } });
      return modelResult({ ...JSON.parse(row.summary) as Totals, calls: 9999 });
    });

    await expect(answerDailyAccountQuestion(day)).resolves.toMatchObject({ numericGatePassed: false });
    const account = await item('account');
    const client = await item('client-complaint');
    expect([account.status, client.status]).toEqual(['failed', 'failed']);
    expect(evidenceOf(account, 'Reconciled batch answer')).toContain('Net plan obligation in cents after reversals');
    expect(evidenceOf(account, 'Account response draft')).toBeUndefined();
    expect(evidenceOf(client, 'Client response draft')).toBeUndefined();
  });
});
