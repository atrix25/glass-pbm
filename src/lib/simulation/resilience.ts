import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { processBusiness } from './business';
import { submitClaim } from './claims';
import { ConversationLeaseLost, runConversation, type ConversationProvider } from './conversations';
import { atPlus, MINUTE, type Claim, type Conversation, type Journal, type Member } from './domain';
import { createContact, runBusinessTask, scheduleSimulation } from './runtime';
import { dataOf, hasVerifiedAccess, key, lock, task } from './store';

const start = new Date('2026-11-27T12:00:00Z');
const minute = (n: number) => new Date(start.getTime() + n * MINUTE);
const providerFailure = new Error('Injected provider timeout');
const interrupted = new Error('Injected interruption before commit');

function requireTestDatabase() {
  const raw = process.env.DATABASE_URL ?? '';
  const url = URL.canParse(raw) ? new URL(raw) : null;
  if (process.env.SIMULATION_DB_TEST !== '1' || process.env.DATABASE_URL_DIRECT ||
      !url || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      !/^\/[\w-]*test[\w-]*$/.test(url.pathname)) {
    throw Error('The injected drill requires SIMULATION_DB_TEST=1 and a loopback test database without a direct override.');
  }
}

function reply<T>(value: T) {
  return { value, brain: 'model' as const, model: 'injected-drill', elapsedMs: 0,
    usage: { inputTokens: 0, outputTokens: 0, costMillicents: 0 } };
}

async function recoverScheduler(environmentId: string) {
  // Seven missed minutes require two passes through the five-minute catch-up limit.
  const first = await scheduleSimulation(minute(7), environmentId);
  assert.deepEqual(first, { minutes: 5, cursor: minute(5) });
  const batches = await Promise.all([
    scheduleSimulation(minute(7), environmentId),
    scheduleSimulation(minute(7), environmentId),
  ]);
  const counts = [first.minutes, ...batches.map(b => b.minutes).sort((a, b) => b - a)];
  assert.deepEqual(counts, [5, 2, 0]);
  const older = await scheduleSimulation(minute(3), environmentId);
  assert.equal(older.minutes, 0);
  const env = await prisma.simulationEnvironment.findUniqueOrThrow({ where: { id: environmentId } });
  assert.deepEqual(env.cursor, minute(7));
  assert.deepEqual(env.heartbeatAt, minute(7));
  const claims = await prisma.simulationRecord.findMany({
    where: { environmentId, kind: 'claim' }, orderBy: { occurredAt: 'asc' },
  });
  assert.deepEqual(claims.map(c => c.occurredAt), Array.from({ length: 7 }, (_, i) => minute(i + 1)));
  return { batches: counts, olderTickMinutes: older.minutes, claims: claims.length, cursor: env.cursor, heartbeat: env.heartbeatAt };
}

async function recoverConversation(environmentId: string, contactId: string) {
  const message = 'I will request an internal review. Access is not yet verified.';
  const provider: ConversationProvider = {
    caller: async () => reply({ message: 'Please investigate my rejected claim.', finished: false, consentRetry: false }),
    agent: async () => reply({ message, factIds: ['case', 'access'], action: 'request_review' }),
  };
  const contact = async () => dataOf<Conversation>(await prisma.simulationRecord.findFirstOrThrow({
    where: { id: contactId, environmentId },
  }));
  const job = async () => prisma.simulationTask.findFirstOrThrow({ where: { environmentId, entityId: contactId, lane: 'ai' } });
  await runConversation(minute(10), environmentId, provider);
  await assert.rejects(runConversation(minute(11), environmentId, {
    ...provider, agent: async () => { throw providerFailure; },
  }), error => error === providerFailure);
  const pending = await job();
  assert.equal(pending.status, 'pending');
  assert.deepEqual(pending.dueAt, minute(12));
  assert.equal(pending.leaseToken, null);
  const afterFailure = await contact();
  assert.equal(afterFailure.messages.length, 1);
  assert.equal(afterFailure.receipts.length, 0);

  // Hold the old response until a replacement has claimed the expired lease and committed.
  await assert.rejects(runConversation(minute(12), environmentId, {
    ...provider,
    agent: async () => {
      assert.deepEqual((await job()).leaseUntil, minute(15));
      assert.equal(await runConversation(minute(16), environmentId, provider), true);
      return reply({ message: 'Stale response', factIds: ['case'], action: 'ask' });
    },
  }), ConversationLeaseLost);
  const state = await contact();
  assert.deepEqual(state.messages.map(m => m.role), ['caller', 'agent']);
  assert.equal(state.messages[1].text, message);
  assert.equal(state.receipts.length, 1);
  assert.equal(state.receipts[0].caseId, state.caseId);
  assert.equal(state.receipts[0].workflow, 'eligibility_review');
  assert.equal(state.runs.length, 2);
  assert.ok(state.runs.every(r => r.execution === 'injected_provider' && r.costMillicents === 0));
  const recovered = await job();
  assert.equal(recovered.status, 'pending');
  assert.equal(recovered.attempts, 0);
  assert.equal(recovered.leaseToken, null);
  assert.equal(recovered.error, null);
  return { taskId: pending.id, retryAt: pending.dueAt, leaseExpiredAt: minute(15), receipts: state.receipts.length };
}

async function submit(environmentId: string) {
  return prisma.$transaction(async tx => {
    await lock(tx, environmentId);
    const claim = await submitClaim(tx, environmentId, 'submission', 42, 'late_feed', minute(10), 'live');
    const contact = await createContact(tx, claim, 'contact', minute(10));
    return { claim, contact };
  });
}

async function snapshot(environmentId: string) {
  const [records, tasks, events] = await Promise.all([
    prisma.simulationRecord.findMany({ where: { environmentId }, orderBy: { id: 'asc' } }),
    prisma.simulationTask.findMany({ where: { environmentId }, orderBy: { id: 'asc' } }),
    prisma.simulationEvent.findMany({ where: { environmentId }, orderBy: { id: 'asc' } }),
  ]);
  return { records, tasks, events };
}

async function recoverFeed(environmentId: string, claimId: string, memberId: string) {
  const delivery = atPlus(minute(10), 2);
  const issueId = key(environmentId, `case:${claimId}`);
  const review = await prisma.simulationTask.findFirstOrThrow({ where: { environmentId, entityId: issueId, action: 'eligibility_review' } });
  assert.deepEqual(review.dueAt, atPlus(minute(10), 1));
  await prisma.simulationTask.update({ where: { id: review.id, environmentId }, data: { dueAt: delivery } });
  assert.equal(await runBusinessTask(atPlus(minute(10), 1), environmentId), false);
  const before = await snapshot(environmentId);
  assert.equal(before.tasks.filter(t => t.action === 'eligibility_review').length, 1);
  assert.equal(before.tasks.find(t => t.id === review.id)?.status, 'pending');
  assert.equal(before.records.find(r => r.id === issueId)?.status, 'open');
  assert.equal(before.records.filter(r => r.kind === 'claim').length, 1);
  assert.equal(before.records.filter(r => r.kind === 'feed' || r.kind === 'journal').length, 0);
  const original = dataOf<Member>(before.records.find(r => r.id === memberId)!);
  assert.equal(original.fills.length, 0);
  assert.equal(original.oop, 0);

  // Exercise the real business handler inside the worker's transaction boundary.
  // Roll back after the retry posts, before the task can be marked complete.
  await assert.rejects(prisma.$transaction(async tx => {
    await lock(tx, environmentId);
    const issue = await tx.simulationRecord.findFirstOrThrow({ where: { id: issueId, environmentId } });
    await processBusiness(tx, issue, review.action, delivery, review.id);
    assert.equal(await tx.simulationRecord.count({ where: { environmentId, kind: 'journal' } }), 1);
    throw interrupted;
  }), error => error === interrupted);
  assert.deepEqual(await snapshot(environmentId), before);
  const workers = await Promise.all([runBusinessTask(delivery, environmentId), runBusinessTask(delivery, environmentId)]);
  assert.deepEqual(workers.sort(), [false, true]);
  const dispense = new Date(delivery.getTime() + 30 * MINUTE);
  assert.equal(await runBusinessTask(dispense, environmentId), true);
  // Dispensing queues the verified-access callback at the same virtual time.
  assert.equal(await runBusinessTask(dispense, environmentId), true);
  assert.equal(await runBusinessTask(dispense, environmentId), false);

  // A late duplicate with a different delivery ID must not reopen the resolved case.
  const issue = await prisma.simulationRecord.findFirstOrThrow({ where: { environmentId, id: issueId } });
  const duplicate = await prisma.$transaction(tx => task(tx, issue, review.action, dispense, 'business', 'injected-redelivery'));
  assert.equal(await runBusinessTask(dispense, environmentId), true);
  const { records, tasks, events } = await snapshot(environmentId);
  const ofKind = (kind: string) => records.filter(r => r.kind === kind);
  assert.equal(ofKind('feed').length, 1);
  assert.equal(ofKind('claim').length, 2);
  assert.equal(ofKind('journal').length, 1);
  assert.equal(ofKind('verification').length, 0);
  assert.equal(tasks.filter(t => t.action === 'eligibility_review' && t.status === 'done').length, 2);
  assert.equal(events.filter(e => e.kind === 'obsolete_request_skipped').length, 1);
  assert.equal(events.filter(e => e.kind === 'synthetic_dispense_confirmed').length, 1);
  assert.equal(tasks.filter(t => t.action === 'callback' && t.status === 'done').length, 1);
  const retry = ofKind('claim').find(r => r.parentId === claimId)!;
  assert.ok(hasVerifiedAccess(records.find(r => r.id === issueId)!, retry));
  const member = dataOf<Member>(records.find(r => r.id === memberId)!);
  assert.equal(member.enrollment?.sourceId, ofKind('feed')[0].id);
  assert.equal(member.enrollment?.missing, false);
  assert.equal(member.enrollment?.effectiveFrom, minute(10).toISOString());
  assert.equal(member.fills.length, 1);
  assert.equal(member.fills[0].claimId, retry.id);
  assert.equal(member.oop, 500);
  const journal = dataOf<Journal>(ofKind('journal')[0]);
  assert.equal(journal.sourceId, retry.id);
  assert.deepEqual(journal.entries, [
    { account: 'employer_receivable', cents: 2000 },
    { account: 'pharmacy_payable', cents: -2000 },
  ]);
  return { taskId: review.id, duplicateId: duplicate.id, scheduledAt: review.dueAt, delivery, dispense, retryId: retry.id,
    feedId: ofKind('feed')[0].id, journalId: ofKind('journal')[0].id, fills: member.fills.length,
    memberCents: member.oop, planCents: journal.entries[0].cents };
}

/** Run only on disposable data. The returned timeline survives fixture cleanup. */
export async function runResilienceDrill() {
  requireTestDatabase();
  const runId = randomUUID();
  const [scheduler, primary, neighbor] = ['scheduler', 'primary', 'neighbor'].map(
    name => `drill-${runId}-${name}:synthetic-v1:continuous-v1:test:resilience`,
  );
  await prisma.simulationEnvironment.createMany({ data: [scheduler, primary, neighbor].map(id => ({
    id, scope: id, enabled: id === scheduler, cursor: start, seedThrough: 90, claimsPerMinute: 1, contactsPerMinute: 0,
  })) });
  try {
    const recovered = await recoverScheduler(scheduler);
    const { claim, contact } = await submit(primary);
    assert.deepEqual(dataOf<Claim>(claim).outcome.rejectCodes, ['67']);
    assert.deepEqual(await submit(primary), { claim, contact });
    const other = await submit(neighbor);
    assert.notEqual(other.claim.memberId, claim.memberId);
    const untouched = await snapshot(neighbor);
    const service = await recoverConversation(primary, contact.id);
    const feed = await recoverFeed(primary, claim.id, claim.memberId!);
    assert.deepEqual(await snapshot(neighbor), untouched);
    return {
      runId, injected: true, passed: true, clock: 'virtual', provider: 'injected', paidCalls: 0,
      environments: { scheduler, primary, neighbor },
      timeline: [
        { at: start, event: 'scheduler_outage', injected: true },
        { at: minute(7), event: 'duplicate_and_older_ticks', injected: true, olderTick: minute(3) },
        { at: minute(7), event: 'scheduler_recovered', ...recovered },
        { at: minute(10), event: 'duplicate_submission', injected: true, claimId: claim.id, contactId: contact.id },
        { at: minute(11), event: 'provider_timeout', injected: true, taskId: service.taskId, retryAt: service.retryAt },
        { at: service.leaseExpiredAt, event: 'worker_lease_expired', injected: true, taskId: service.taskId },
        { at: minute(16), event: 'stale_response_rejected', receipts: service.receipts },
        { at: feed.scheduledAt, event: 'sponsor_feed_delayed', injected: true, taskId: feed.taskId },
        { at: feed.delivery, event: 'interrupted_before_commit', injected: true, taskId: feed.taskId },
        { at: feed.delivery, event: 'rollback_and_retry_verified', feedId: feed.feedId, retryId: feed.retryId },
        { at: feed.dispense, event: 'late_redelivery', injected: true, taskId: feed.duplicateId },
        { at: feed.dispense, event: 'access_verified', journalId: feed.journalId, fills: feed.fills,
          memberCents: feed.memberCents, planCents: feed.planCents, neighborUnchanged: true },
      ],
    };
  } finally {
    await prisma.simulationEnvironment.deleteMany({ where: { id: { in: [scheduler, primary, neighbor] } } });
  }
}
