import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { judge } from '@/lib/agents/brain';
import type { ServiceAgent } from '@/lib/agents/member-service/synthetic';
import { prisma } from '@/lib/db';
import { reconcileAccountDay } from '@/lib/workforce/account-evidence';
import { restateAccountService } from '@/lib/workforce/account-commitment';
import { runServiceTurn } from '@/lib/workforce/service-runtime';
import { answerDailyAccountQuestion, applyClientDisagreement } from '@/lib/workforce/brief';
import { addDays, type Evidence } from '@/lib/workforce/domain';
import { workforceScope } from '@/lib/workforce/scope';
import { simulateDay, type WorldEvent } from '@/lib/workforce/simulation';
import { runWorkforceDay, updateWorkforceItem } from '@/lib/workforce/store';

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
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });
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

  const reviewEvidence = [{ label: 'Human review decision', detail: 'Checked the saved draft against the recorded cohort.' }];
  const close = (row: { id: string; revision: number }, evidence = reviewEvidence) => updateWorkforceItem({
    id: row.id, revision: row.revision, status: 'done', message: 'Accepted the internal draft review.', evidence,
  }, 'Test reviewer');

  const serviceExecution = {
    brain: 'model' as const, model: 'injected-test-provider', usage: { inputTokens: 10, outputTokens: 20, costMillicents: 1 },
    elapsedMs: 25, reservationId: 'injected-reservation',
  };
  const serviceAgent: ServiceAgent = {
    plan: async () => ({
      ...serviceExecution,
      value: { action: 'explain', factIds: ['claim'], reason: 'Explain the recorded rejection.' },
    }),
    reply: async () => ({
      ...serviceExecution,
      value: { message: 'I checked the original claim. The rejection is recorded.', factIds: ['claim'] },
    }),
  };
  const turn = (id: string, n: number) => runServiceTurn(id, n, serviceAgent,
    async () => ({ remainingMicros: 20000000, pauseReason: null }));
  const sessions = () => prisma.workforceServiceSession.findMany({ where: { scope, day }, orderBy: { contactId: 'asc' } });
  const history = (itemId: string) => prisma.workforceEvent.findMany({
    where: { itemId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });

  it('captures a reply completed during draft generation in the original publication', async () => {
    const [session] = await sessions();
    await turn(session.id, 0);
    vi.mocked(judge).mockImplementationOnce(async () => {
      await turn(session.id, 1);
      return modelResult(simulateDay(day, 16, [], undefined, 2).summary);
    });
    await answerDailyAccountQuestion(day);
    const account = await item('account');
    const events = await history(account.id);
    expect(events.filter(e => e.actor === 'Account service reporter')).toHaveLength(0);
    expect(JSON.parse(events.at(-1)!.snapshot).accountReviewCommitment.service.answered)
      .toMatchObject([{ contactId: session.contactId, sessionId: session.id }]);
  });

  it('includes earlier completions at publication and appends only late answers after closure', async () => {
    const [early, late] = await sessions();
    await turn(early.id, 0);
    await turn(early.id, 1);
    await turn(late.id, 0);
    await answerDailyAccountQuestion(day);
    const account = await item('account');
    const complaint = await item('client-complaint');
    const batch = await prisma.workforceDay.findUniqueOrThrow({ where: { scope_day: { scope, day } } });
    const review = (await history(account.id)).find(e => JSON.parse(e.snapshot).accountReviewCommitment)!;
    const original = JSON.parse(review.snapshot).accountReviewCommitment;
    expect(original.service).toMatchObject({
      contacts: JSON.parse(batch.summary).calls, answered: [{ contactId: early.contactId, sessionId: early.id }],
    });
    expect(evidenceOf(account, 'Service conversations at publication')).toContain('1 of');
    const closed = await close(account);
    const before = await history(account.id);
    await turn(late.id, 1);
    await turn(late.id, 1);
    const after = await history(account.id);
    expect(after.slice(0, -1)).toEqual(before);
    const correction = after.at(-1)!;
    expect(correction.message).toContain('increased from 1 to 2');
    expect(JSON.parse(correction.snapshot).accountServiceRestatement).toMatchObject({
      version: 1, scope, day, batchId: batch.id, reviewRevision: account.revision, sourceHash: original.sourceHash, draftHash: original.draftHash,
      previousEventId: review.id, reviewEventId: review.id, priorAnswered: 1,
      added: [{ contactId: late.contactId, sessionId: late.id }],
      report: { contacts: original.service.contacts, answered: [original.service.answered[0], { contactId: late.contactId }] },
    });
    expect(await item('account')).toEqual(closed);
    expect(await item('client-complaint')).toEqual(complaint);
    expect(await prisma.workforceDay.findUniqueOrThrow({ where: { id: batch.id } })).toEqual(batch);
    expect(judge).toHaveBeenCalledOnce();
  });

  it('chains concurrent completions exactly once and starts a fresh baseline on redraft', async () => {
    const [first, second, third] = await sessions();
    await answerDailyAccountQuestion(day);
    const account = await item('account');
    await Promise.all([turn(first.id, 0), turn(second.id, 0)]);
    const original = await history(account.id);
    await Promise.all([turn(first.id, 1), turn(second.id, 1)]);
    await prisma.$transaction(async tx => {
      await restateAccountService(tx, scope, day, first.contactId);
      // A second connection must skip the locked account even on a replay.
      const available = await prisma.$queryRaw`
        SELECT "id" FROM "WorkforceItem" WHERE "id" = ${account.id} FOR UPDATE SKIP LOCKED
      `;
      expect(available).toEqual([]);
    });
    const changes = (await history(account.id)).slice(original.length);
    expect(changes).toHaveLength(2);
    const [one, two] = changes.map(e => JSON.parse(e.snapshot).accountServiceRestatement);
    expect(one.priorAnswered).toBe(0);
    expect(two.priorAnswered).toBe(1);
    expect(two.previousEventId).toBe(changes[0].id);
    expect(two.report.answered.map((a: { sessionId: string }) => a.sessionId)).toEqual([first.id, second.id]);
    await updateWorkforceItem({ id: account.id, revision: account.revision, status: 'queued', message: 'Refresh the account answer.' }, 'Reviewer');
    await answerDailyAccountQuestion(day, account.id);
    const revised = await item('account');
    const review = (await history(account.id)).at(-1)!;
    expect(JSON.parse(review.snapshot).accountReviewCommitment.service.answered).toHaveLength(2);
    await turn(third.id, 0);
    await turn(third.id, 1);
    const last = (await history(account.id)).at(-1)!;
    expect(JSON.parse(last.snapshot).accountServiceRestatement).toMatchObject({
      previousEventId: review.id, reviewEventId: review.id, reviewRevision: revised.revision, priorAnswered: 2,
    });
    expect((await close(revised)).status).toBe('done');
  });

  it('excludes another tenant, another day and a separate journey even if marked answered', async () => {
    const [first, second, third] = await sessions();
    await prisma.workforceServiceSession.update({ where: { id: first.id }, data: { scope: 'other-tenant', status: 'answered' } });
    await prisma.workforceServiceSession.update({ where: { id: second.id }, data: { day: addDays(day, -1), status: 'answered' } });
    await prisma.workforceServiceSession.update({ where: { id: third.id }, data: { contactId: 'persistent-journey', status: 'answered' } });
    await answerDailyAccountQuestion(day);
    const account = await item('account');
    expect(evidenceOf(account, 'Service conversations at publication')).toContain('0 of');
  });

  it.each(['batch', 'transcript', 'receipt', 'foreign receipt'])('withholds a correction on changed %s evidence and retains the service response', async fault => {
    const [first, second] = await sessions();
    await answerDailyAccountQuestion(day);
    const account = await item('account');
    await turn(first.id, 0);
    await turn(first.id, 1);
    if (fault === 'batch') {
      const where = { scope_day: { scope, day } };
      const row = await prisma.workforceDay.findUniqueOrThrow({ where });
      await prisma.workforceDay.update({ where, data: { summary: row.summary + '\n' } });
    } else if (fault === 'foreign receipt') {
      const row = await prisma.workforceServiceSession.findUniqueOrThrow({ where: { id: first.id } });
      const receipts = JSON.parse(row.receipts);
      receipts[0].contactId = second.contactId;
      await prisma.workforceServiceSession.update({ where: { id: first.id }, data: { receipts: JSON.stringify(receipts) } });
    } else {
      await prisma.workforceServiceSession.update({
        where: { id: first.id }, data: fault === 'transcript' ? { transcript: '[]' } : { receipts: '[]' },
      });
    }
    await turn(second.id, 0);
    await expect(turn(second.id, 1)).resolves.toMatchObject({ status: 'answered' });
    const last = (await history(account.id)).at(-1)!;
    expect(last.message).toContain('Service restatement withheld');
    expect(JSON.parse(last.snapshot)).toMatchObject({ withheld: true, contactId: second.contactId });
    expect(await item('account')).toEqual(account);
  });

  it('records dated commitments and records independent closure without changing the cohort', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // 12:30 a.m. UTC is still November 25 in New York.
    vi.setSystemTime(new Date('2026-11-26T00:30:00Z'));
    const where = { scope_day: { scope, day } };
    const batch = await prisma.workforceDay.findUniqueOrThrow({ where });
    const openCases = await prisma.workforceItem.findUniqueOrThrow({ where: { dedupeKey: `${scope}:cases:${day}` } });

    await answerDailyAccountQuestion(day);
    const account = await item('account');
    const complaint = await item('client-complaint');
    for (const record of [account, complaint]) {
      expect(evidenceOf(record, 'Account review commitment')).toContain('2026-11-26 in America/New_York');
      expect(evidenceOf(record, 'Account review closure')).toBeUndefined();
    }
    await expect(close(complaint, [{ label: 'Access resolved', detail: 'Unsupported assertion' }]))
      .rejects.toThrow('explicit internal review decision');
    expect(await item('client-complaint')).toEqual(complaint);
    await expect(close({ ...account, revision: account.revision - 1 })).rejects.toThrow('changed');

    vi.setSystemTime(new Date('2026-11-27T04:59:59Z'));
    const acceptedAccount = await close(account);
    vi.setSystemTime(new Date('2026-11-27T05:00:00Z'));
    const acceptedComplaint = await close(complaint);
    for (const [record, accepted, timing] of [[account, acceptedAccount, 'on_time'], [complaint, acceptedComplaint, 'late']] as const) {
      expect(accepted.status).toBe('done');
      expect(JSON.parse(evidenceOf(accepted, 'Account review closure')!)).toMatchObject({
        reviewer: 'Test reviewer', timing, dueDay: '2026-11-26', timeZone: 'America/New_York',
        reviewRevision: record.revision, workforceDayId: batch.id, scope: expect.stringContaining('investigation are separate'),
      });
    }
    await expect(close(account)).rejects.toThrow('changed');
    expect(await prisma.workforceDay.findUnique({ where })).toEqual(batch);
    expect(await prisma.workforceItem.findUnique({ where: { id: openCases.id } })).toEqual(openCases);
    expect(judge).toHaveBeenCalledOnce();
  });

  it('holds closure if saved batch evidence changed after submission', async () => {
    await answerDailyAccountQuestion(day);
    const account = await item('account');
    const where = { scope_day: { scope, day } };
    const row = await prisma.workforceDay.findUniqueOrThrow({ where });
    await prisma.workforceDay.update({ where, data: { summary: row.summary + '\n' } });

    await expect(close(account)).rejects.toThrow('batch evidence changed');
    expect(await item('account')).toEqual(account);
  });

  it('will not close a requeued commitment against a stale review or renew its due day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-26T00:30:00Z'));
    await answerDailyAccountQuestion(day);
    const account = await item('account');
    const queued = await updateWorkforceItem({ id: account.id, revision: account.revision, status: 'queued', message: 'Needs another draft.' }, 'Test reviewer');
    const restarted = await updateWorkforceItem({ id: queued.id, revision: queued.revision, status: 'in_progress', message: 'Reading the account evidence.' }, 'Account agent');
    await expect(close(restarted)).rejects.toThrow('out of date');

    vi.setSystemTime(new Date('2026-11-28T00:30:00Z'));
    await answerDailyAccountQuestion(day);
    const revised = await item('account');
    const due = (JSON.parse(revised.evidence) as Evidence[]).filter(entry => entry.label === 'Account review commitment');
    expect(due).toHaveLength(2);
    expect(due.every(entry => entry.detail.includes('2026-11-26 in America/New_York'))).toBe(true);
    expect(JSON.parse(evidenceOf(await close(revised), 'Account review closure')!)).toMatchObject({ timing: 'late', reviewRevision: revised.revision });
  });

  function redraftJobs() {
    return prisma.job.findMany({ where: { id: { startsWith: `workforce-brief:${scope}:${day}:redraft:` } } });
  }

  it('redrafts a disputed complaint after the account is closed, preserving the original review and deadline', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-26T00:30:00Z'));
    await answerDailyAccountQuestion(day);
    const closed = await close(await item('account'));
    const complaint = await item('client-complaint');
    const requeue = {
      id: complaint.id, revision: complaint.revision, status: 'queued',
      message: 'Client disputes whether one rejected claim establishes the affected population.',
    };
    await updateWorkforceItem(requeue, 'Test reviewer');
    await expect(updateWorkforceItem(requeue, 'Test reviewer')).rejects.toThrow('changed');
    const jobs = await redraftJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ type: 'workforce-brief', status: 'pending' });
    expect(JSON.parse(jobs[0].payload)).toEqual({ day, itemId: complaint.id });

    vi.setSystemTime(new Date('2026-11-29T00:30:00Z'));
    const result = modelResult(simulateDay(day, 16, [], undefined, 2).summary);
    result.value.complaintResponse = 'The representative rejection does not establish an affected-member count.';
    vi.mocked(judge).mockResolvedValueOnce(result);
    await expect(answerDailyAccountQuestion(day, complaint.id)).resolves.toMatchObject({ itemId: complaint.id, numericGatePassed: true });
    const revised = await item('client-complaint');
    expect(revised.status).toBe('review');
    const history = JSON.parse(revised.evidence) as Evidence[];
    expect(history.filter(entry => entry.label === 'Client response draft').map(entry => entry.detail)).toEqual([
      expect.stringContaining('The linked rejection is under review.'),
      expect.stringContaining(result.value.complaintResponse),
    ]);
    expect(history.filter(entry => entry.label === 'Account review commitment').map(entry => entry.detail)).toEqual([
      expect.stringContaining('2026-11-26 in America/New_York'),
      expect.stringContaining('2026-11-26 in America/New_York'),
    ]);
    expect(vi.mocked(judge).mock.calls.at(-1)?.[0].prompt).toContain(requeue.message);
    expect(await item('account')).toEqual(closed);
    await expect(close(complaint)).rejects.toThrow('changed');
    await expect(answerDailyAccountQuestion(day, complaint.id)).resolves.toMatchObject({ held: true });
    expect(judge).toHaveBeenCalledTimes(2);
    expect(JSON.parse(evidenceOf(await close(revised), 'Account review closure')!)).toMatchObject({
      timing: 'late', reviewRevision: revised.revision,
    });
  });

  it('queues an answered clarification and holds a complaint-only redraft at the numeric gate', async () => {
    await answerDailyAccountQuestion(day);
    const account = await item('account');
    const complaint = await item('client-complaint');
    const question = 'Does the client mean unique members or contact episodes?';
    const waiting = await updateWorkforceItem({
      id: complaint.id, revision: complaint.revision, status: 'needs_input', message: 'Clarification required.', question,
    }, 'Test reviewer');
    expect(await redraftJobs()).toHaveLength(0);
    const answer = 'The client means unique members.';
    await updateWorkforceItem({
      id: waiting.id, revision: waiting.revision, status: 'queued', message: 'Clarification received.', answer,
    }, 'Test reviewer');
    expect(await redraftJobs()).toHaveLength(1);
    vi.mocked(judge).mockResolvedValueOnce(modelResult({ ...simulateDay(day, 16).summary, calls: 999 }));
    await expect(answerDailyAccountQuestion(day, complaint.id)).resolves.toMatchObject({ numericGatePassed: false });
    const prompt = vi.mocked(judge).mock.calls.at(-1)?.[0].prompt;
    expect(prompt).toContain(question);
    expect(prompt).toContain(answer);
    expect(await item('account')).toEqual(account);
    const failed = await item('client-complaint');
    expect(failed.status).toBe('failed');
    expect((JSON.parse(failed.evidence) as Evidence[]).filter(entry => entry.label === 'Client response draft')).toHaveLength(1);
    await expect(close(failed)).rejects.toThrow();
  });

  it('defers a targeted complaint redraft on budget without creating duplicate jobs', async () => {
    await answerDailyAccountQuestion(day);
    const account = await item('account');
    const complaint = await item('client-complaint');
    await updateWorkforceItem({
      id: complaint.id, revision: complaint.revision, status: 'queued', message: 'Revise the complaint response.',
    }, 'Test reviewer');
    vi.mocked(judge).mockResolvedValueOnce({
      ...modelResult(simulateDay(day, 16).summary), budgetBlocked: true, fallbackReason: 'Waiting for allowance.',
    });
    await expect(answerDailyAccountQuestion(day, complaint.id)).rejects.toThrow('Waiting for allowance.');
    expect(await item('client-complaint')).toMatchObject({ status: 'queued', leaseUntil: null });
    expect(await redraftJobs()).toHaveLength(1);
    expect(await item('account')).toEqual(account);
    await expect(answerDailyAccountQuestion(day, 'foreign-complaint')).rejects.toThrow('does not belong');
    expect(judge).toHaveBeenCalledTimes(2);
    // The deferred job may resume the same queued item once allowance is available.
    await expect(answerDailyAccountQuestion(day, complaint.id)).resolves.toMatchObject({ numericGatePassed: true });
    expect(await redraftJobs()).toHaveLength(1);
  });

  async function disagreementJob() {
    return prisma.job.findFirstOrThrow({ where: {
      id: { startsWith: `workforce-brief:${scope}:${day}:client-disagreement:` },
    } });
  }

  it.each([false, true])('automatically disputes the original complaint without changing its sibling (closed=%s)', async closed => {
    await answerDailyAccountQuestion(day);
    const original = await item('client-complaint');
    const account = await item('account');
    const batch = await prisma.workforceDay.findUniqueOrThrow({ where: { scope_day: { scope, day } } });
    const job = await disagreementJob();
    const payload = JSON.parse(job.payload);
    expect(payload).toEqual({ day, itemId: original.id, disagreementReviewRevision: original.revision });
    expect(job.availableAt.getTime()).toBeGreaterThan(Date.now());
    await expect(applyClientDisagreement(day, original.id, original.revision)).rejects.toThrow('not due');
    if (closed) await close(original);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(job.availableAt.getTime() + 1000));
    await expect(applyClientDisagreement(day, original.id, original.revision)).resolves.toMatchObject({
      itemId: original.id, queuedRevision: original.revision + (closed ? 2 : 1),
    });
    const queued = await item('client-complaint');
    expect(queued.status).toBe('queued');
    expect(evidenceOf(queued, 'Client response draft')).toEqual(evidenceOf(original, 'Client response draft'));
    const challenge = JSON.parse(evidenceOf(queued, 'Synthetic client disagreement')!);
    expect(challenge).toMatchObject({ workforceDayId: batch.id, reviewRevision: original.revision, version: 1 });
    expect(challenge.message).toContain('disputes');
    expect(JSON.parse((await redraftJobs())[0].payload)).toEqual({ day, itemId: original.id });

    await expect(applyClientDisagreement(day, original.id, original.revision)).resolves.toMatchObject({ skipped: expect.any(String) });
    expect(await item('client-complaint')).toEqual(queued);
    expect(await redraftJobs()).toHaveLength(1);
    expect(await item('account')).toEqual(account);

    vi.mocked(judge).mockResolvedValueOnce({
      ...modelResult(simulateDay(day, 16).summary), budgetBlocked: true, fallbackReason: 'Waiting for allowance.',
    });
    await expect(answerDailyAccountQuestion(day, original.id)).rejects.toThrow('Waiting for allowance.');
    expect(await item('client-complaint')).toMatchObject({ status: 'queued', leaseUntil: null });
    expect(await redraftJobs()).toHaveLength(1);
    await expect(answerDailyAccountQuestion(day, original.id)).resolves.toMatchObject({ numericGatePassed: true });
    expect(vi.mocked(judge).mock.calls.at(-1)?.[0].prompt).toContain(challenge.message);
    const revised = await item('client-complaint');
    expect((JSON.parse(revised.evidence) as Evidence[]).filter(entry => entry.label === 'Client response draft')).toHaveLength(2);
    const commitments = (JSON.parse(revised.evidence) as Evidence[]).filter(entry => entry.label === 'Account review commitment');
    expect(commitments).toHaveLength(2);
    expect(commitments[1].detail).toEqual(commitments[0].detail);
    expect(await disagreementJob()).toEqual(job);
    expect(await prisma.workforceDay.findUnique({ where: { id: batch.id } })).toEqual(batch);
    expect(await item('account')).toEqual(account);
    await expect(close(revised)).resolves.toMatchObject({ status: 'done' });
  });

  it('does not interrupt a more recent manual complaint redraft', async () => {
    await answerDailyAccountQuestion(day);
    const original = await item('client-complaint');
    const job = await disagreementJob();
    await updateWorkforceItem({
      id: original.id, revision: original.revision, status: 'queued', message: 'Investigate a different client concern.',
    }, 'Test reviewer');
    const queued = await item('client-complaint');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(job.availableAt.getTime() + 1000));
    await expect(applyClientDisagreement(day, original.id, original.revision)).resolves.toMatchObject({ skipped: expect.any(String) });
    expect(await item('client-complaint')).toEqual(queued);
    expect(await redraftJobs()).toHaveLength(1);
    expect(judge).toHaveBeenCalledOnce();
  });

  it('does not accept a historical matching draft if the latest evidence changed', async () => {
    await answerDailyAccountQuestion(day);
    const account = await item('account');
    const evidence = [...JSON.parse(account.evidence) as Evidence[], { label: 'Account response draft', detail: 'Altered latest draft.' }];
    await prisma.workforceItem.update({ where: { id: account.id }, data: { evidence: JSON.stringify(evidence) } });
    await expect(close(account)).rejects.toThrow('batch evidence changed');
  });

  it('rejects a replacement draft supplied in the same request as review closure', async () => {
    await answerDailyAccountQuestion(day);
    const complaint = await item('client-complaint');
    await expect(close(complaint, [...reviewEvidence, {
      label: 'Client response draft', detail: 'Replacement narrative never submitted for review.',
    }])).rejects.toThrow('cannot replace the committed draft');
    expect(await item('client-complaint')).toEqual(complaint);
    await expect(close(complaint)).resolves.toMatchObject({ status: 'done' });
  });

  it('preserves existing review behavior for pre-commitment account drafts', async () => {
    const account = await item('account');
    const started = await updateWorkforceItem({ id: account.id, revision: account.revision, status: 'in_progress', message: 'Legacy work.' }, 'Account agent');
    const legacy = await updateWorkforceItem({ id: started.id, revision: started.revision, status: 'review', message: 'Legacy draft.', evidence: [
      { label: 'Account response draft', detail: 'Legacy content.' },
      { label: 'Account review commitment', detail: 'An evidence label alone does not issue a commitment.' },
    ] }, 'Account agent');
    const accepted = await close(legacy);
    expect(accepted.status).toBe('done');
    expect(evidenceOf(accepted, 'Account review closure')).toBeUndefined();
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
      expect(evidenceOf(record, 'Account review commitment')).toBeUndefined();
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
      expect(evidenceOf(record, 'Account review commitment')).toBeUndefined();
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
    expect(evidenceOf(account, 'Account review commitment')).toBeUndefined();
    expect(evidenceOf(client, 'Account review commitment')).toBeUndefined();
  });
});
