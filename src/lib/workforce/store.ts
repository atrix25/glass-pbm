import { createDailyServiceSessions } from './service-runtime';
import { batchContacts, callScorecard } from './call-report';
import { insertItem, updateItemInTransaction } from './mutations';
import { recordWorkforceEvent, lockScope } from './activity';
import { modelBudget } from '@/lib/model-budget/store';
import { prisma } from '@/lib/db';
import type { Prisma } from '@/generated/prisma';
import { workforceScope } from './scope';
export { workforceScope } from './scope';
import { createJourneyInTransaction } from './journey';
import { nextSimulationDay, roadmap, type Evidence } from './domain';
import { simulateDay, type MemberState } from './simulation';
import capabilityMap from './capability-map.json';
import { z } from 'zod';

type Tx = Prisma.TransactionClient;
async function lockWorkforce(tx: Tx) { await lockScope(tx,workforceScope()); }


export async function createWorkforceItem(value: unknown, actor = 'Engineering agent') {
  return prisma.$transaction(async tx => {
    await lockWorkforce(tx);
    return insertItem(tx, workforceScope(), value, actor);
  }, { timeout: 60000, maxWait: 65000 });
}

export async function initializeWorkforce() {
  const scope = workforceScope();
  return prisma.$transaction(async tx => {
    await lockWorkforce(tx);
    const control = await tx.workforceControl.upsert({ where: { id: scope }, create: { id: scope }, update: {} });
    for (const task of roadmap) await insertItem(tx, scope, { dedupeKey: `roadmap:${task.key}`, kind: 'feature', capability: task.capability, title: task.title, description: task.description, priority: task.priority }, 'Workforce planner');
    for (const domain of capabilityMap.domains) {
      const capabilities = capabilityMap.capabilities.filter(c => c.domain === domain.code);
      await insertItem(tx, scope, {
        dedupeKey: `coverage:${domain.code}`, kind: 'feature', priority: 3, capability: domain.name,
        title: `Prove end-to-end coverage: ${domain.name}`,
        description: `Capability source: ${capabilityMap.source} (${capabilityMap.sourceDate}), a prior local mapping. Inventory existing implementations before building. Connect each capability to synthetic actors, state changes, tools, independently specified expected outcomes and failure/recovery tests. Record gaps honestly; a scenario or answer is not a production integration.\n\n${capabilities.map(c=>`${c.id}: ${c.name}\n${c.description}\nDependencies: ${c.dependencies.join(', ')}`).join('\n\n')}`,
      }, 'Capability coverage planner');
    }
    return control;
  }, { timeout: 60000, maxWait: 65000 });
}

export async function workforceSnapshot() {
  const scope = workforceScope();
  const [control, items, days, counts, jobs, budget, journeys, notifications, deliveryProblems, replyProblems] = await Promise.all([
    prisma.workforceControl.findUnique({ where: { id: scope } }),
    prisma.workforceItem.findMany({ where: { scope }, orderBy: [{ priority: 'asc' }, { updatedAt: 'desc' }], take: 500, include: { events: { orderBy: { createdAt: 'desc' }, take: 15 } } }),
    prisma.workforceDay.findMany({ where: { scope }, orderBy: { day: 'desc' }, take: 7, select: { id: true, day: true, summary: true, createdAt: true } }),
    prisma.workforceItem.groupBy({ by: ['status'], where: { scope }, _count: true }),
    prisma.job.findMany({ where: { id: { contains: scope }, type: { in: ['workforce-day','workforce-brief','workforce-journey'] } }, orderBy: { createdAt: 'desc' }, take: 10, select: { id: true, type: true, status: true, error: true, attempts: true, finishedAt: true, availableAt: true } }),
    modelBudget.snapshot(),
    prisma.workforceJourney.findMany({where:{scope},orderBy:{createdAt:"desc"},take:12,include:{enrollment:true,serviceCase:true,claims:{include:{entries:true},orderBy:{attempt:"asc"}}}}),
    prisma.workforceSlackDelivery.groupBy({by:["status"],where:{thread:{subscription:{scope}}},_count:true}),
    prisma.workforceSlackDelivery.findMany({where:{status:{in:['failed','uncertain']},thread:{subscription:{scope}}},orderBy:{createdAt:'desc'},take:10,select:{id:true,status:true,error:true,thread:{select:{itemId:true}}}}),
    prisma.slackEvent.findMany({where:{status:{in:['uncertain','failed']},deliveryError:{not:null}},select:{eventId:true,status:true,deliveryError:true},orderBy:{createdAt:'desc'},take:10}),
  ]);
  return { budget, journeys, notifications, deliveryProblems, replyProblems, control, items: items.map(x => ({ ...x, evidence: JSON.parse(x.evidence) as Evidence[] })), days: days.map(x => ({ ...x, summary: JSON.parse(x.summary) })), counts, jobs,
    coverage: { source: capabilityMap.source, note: capabilityMap.note, domains: capabilityMap.domains.map(d=>({ ...d, capabilities: capabilityMap.capabilities.filter(c=>c.domain===d.code).map(c=>({id:c.id,name:c.name})) })) },
  };
}

export async function updateWorkforceItem(value: unknown, actor: string) {
  return prisma.$transaction(tx=>updateItemInTransaction(tx,workforceScope(),value,actor),{timeout:60000,maxWait:65000});
}

const bulkAcceptInput = z.object({
  items: z.array(z.object({ id: z.string().min(1), revision: z.number().int().nonnegative() })).min(1).max(50)
    .refine(rows => new Set(rows.map(row => row.id)).size === rows.length, 'Choose each work item only once.'),
  note: z.string().trim().min(8).max(2000),
});

/** All-or-nothing approval for reviewed engineering work only. */
export async function bulkAcceptWorkforceItems(value: unknown, actor: string) {
  const input = bulkAcceptInput.parse(value), scope = workforceScope(), reviewedAt = new Date().toISOString();
  return prisma.$transaction(async tx => {
    await lockWorkforce(tx);
    const rows = await tx.workforceItem.findMany({
      where: { scope, id: { in: input.items.map(item => item.id) } },
      include: { serviceSession: { select: { id: true } } },
    });
    if (rows.length !== input.items.length) throw Error('One or more selected work items were not found in this Glass scope. Nothing was approved.');
    for (const row of rows) {
      const requested = input.items.find(item => item.id === row.id)!;
      if (row.revision !== requested.revision) throw Error(`“${row.title}” changed since you loaded the backlog. Refresh; nothing was approved.`);
      if (row.status !== 'review' || !['feature', 'bug'].includes(row.kind) || row.serviceSession) {
        throw Error(`“${row.title}” is not eligible for bulk approval. Only engineering feature and bug items awaiting review can be selected.`);
      }
      const evidence = JSON.parse(row.evidence) as { label: string; detail: string }[];
      if (!evidence.length || evidence.some(item => /^remaining scope$|^remaining verification and scope$/i.test(item.label)) || row.question) {
        throw Error(`“${row.title}” has missing evidence, remaining scope, or an unanswered question. Nothing was approved.`);
      }
    }
    const accepted = [];
    for (const item of input.items) {
      const row = rows.find(candidate => candidate.id === item.id)!;
      accepted.push(await updateItemInTransaction(tx, scope, {
        id: row.id,
        revision: item.revision,
        status: 'done',
        message: `Reviewer bulk-accepted this engineering work item after inspecting its acceptance criteria and evidence. ${input.note}`,
        evidence: [{
          label: 'Human bulk review decision',
          detail: `Accepted by ${actor} on ${reviewedAt}. ${input.note} This closes the engineering task only; any separate business outcome is not implied as resolved.`,
        }],
      }, actor, false));
    }
    return { accepted: accepted.map(item => ({ id: item.id, title: item.title, revision: item.revision })), count: accepted.length };
  }, { timeout: 60000, maxWait: 65000 });
}

export async function claimEngineeringWork(actor = 'Daily engineering agent') {
  return prisma.$transaction(async tx => {
    await lockWorkforce(tx);
    const scope = workforceScope(), now = new Date();
    // A crashed agent must not leave a falsely active task indefinitely.
    const stale = await tx.workforceItem.findMany({ where: { scope, status: 'in_progress', leaseUntil: { lt: now } } });
    for (const item of stale) {
      const changed = await tx.workforceItem.updateMany({ where: { id: item.id, revision: item.revision, status: 'in_progress', leaseUntil: { lt: now } }, data: { status: 'queued', leaseUntil: null, revision: { increment: 1 } } });
      if (changed.count) await recordWorkforceEvent(tx,item.id,'Lease recovery','Previous agent did not renew its two-hour lease. Work returned to the queue; no completion inferred.');
    }
    const item = await tx.workforceItem.findFirst({ where: { scope, status: 'queued', kind: { in: ['bug', 'feature', 'verification'] } }, orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }] });
    if (!item) return null;
    const changed = await tx.workforceItem.updateMany({ where: { id: item.id, revision: item.revision, status: 'queued' }, data: { status: 'in_progress', stage:'planning', nextStep:'Inspect the task and record an implementation plan.', owner: actor, leaseUntil: new Date(Date.now() + 2 * 3600000), revision: { increment: 1 } } });
    if (!changed.count) return null;
    await recordWorkforceEvent(tx,item.id,actor,'Claimed work for investigation and implementation. Completion requires evidence.');
    return tx.workforceItem.findUniqueOrThrow({ where: { id: item.id } });
  }, { timeout: 60000, maxWait: 65000 });
}

export async function setWorkforceControl(enabled: boolean, claimsPerDay?: number) {
  if (claimsPerDay !== undefined && (!Number.isInteger(claimsPerDay) || claimsPerDay < 16 || claimsPerDay > 1000)) throw Error('Choose 16–1,000 claims per day.');
  await initializeWorkforce();
  return prisma.workforceControl.update({ where: { id: workforceScope() }, data: { enabled, ...(claimsPerDay === undefined ? {} : { claimsPerDay }) } });
}

/** Called by the existing durable worker. The transaction makes daily scheduling idempotent. */
export async function scheduleWorkforceDay(now = new Date()) {
  return prisma.$transaction(async tx => {
    await lockWorkforce(tx);
    const scope = workforceScope();
    const control = await tx.workforceControl.findUnique({ where: { id: scope } });
    if (!control) return null;
    await tx.workforceControl.update({ where: { id: scope }, data: { heartbeatAt: now } });
    if (!control.enabled) return null;
    const day = nextSimulationDay(control.lastDay, now);
    if (!day) return null;
    const id = `workforce:${scope}:${day}`;
    const job = await tx.job.findUnique({ where: { id } });
    if (job) return job; // Failed jobs remain visible; never silently start an endless retry loop.
    return tx.job.create({ data: { id, type: 'workforce-day', payload: JSON.stringify({ day, scope }), maxAttempts: 2 } });
  }, { timeout: 60000, maxWait: 65000 });
}

export async function runWorkforceDay(day: string, scope: string) {
  if (scope !== workforceScope()) throw Error('Synthetic scope does not match this deployment.');
  return prisma.$transaction(async tx => {
    await lockWorkforce(tx);
    const control = await tx.workforceControl.findUniqueOrThrow({ where: { id: scope } });
    const id = `${scope}:${day}`;
    const existing = await tx.workforceDay.findUnique({ where: { id } });
    if (existing) return JSON.parse(existing.summary);
    if (!control.enabled) throw Error('Synthetic operations are paused.');
    if (day !== nextSimulationDay(control.lastDay)) throw Error('Days must run in chronological order after the simulated date has ended.');
    const rows = await tx.workforceMember.findMany({ where: { scope } });
    const result = simulateDay(day, control.claimsPerDay, rows.map(x => JSON.parse(x.state) as MemberState), undefined, 2);
    for (const m of result.members) await tx.workforceMember.upsert({ where: { id: `${scope}:${m.id}` }, create: { id: `${scope}:${m.id}`, scope, state: JSON.stringify(m) }, update: { state: JSON.stringify(m) } });
    await tx.workforceDay.create({ data: { id, scope, day, summary: JSON.stringify(result.summary), events: JSON.stringify(result.events) } });
    for (const finding of result.findings) {
      const value = { dedupeKey: `bug:${finding.key}`, kind: 'bug', priority: 0, capability: 'Claim correctness', title: finding.title, description: finding.detail, evidence: [{ label: 'Reproduction', detail: `simulateDay(${JSON.stringify(day)}, ${control.claimsPerDay}); journey ${finding.journey}. ${finding.detail}` }] };
      const item = await insertItem(tx, scope, value, 'Independent scenario verifier');
      // A regressed bug reopens, while active work is not stolen from its owner.
      if (item.status === 'done') await tx.workforceItem.update({ where: { id: item.id }, data: { status: 'queued', revision: { increment: 1 } } });
      await recordWorkforceEvent(tx,item.id,'Independent scenario verifier',`Observed ${day}, journey ${finding.journey}: ${finding.detail}`);
    }
    if (result.openCases.length) await insertItem(tx, scope, { dedupeKey: `cases:${day}`, kind: 'case', capability: 'Synthetic access', title: `${result.openCases.length} unresolved synthetic access cases — ${day}`, description: 'These are expected scenario rejections, not proven software bugs. Clinical and benefit decisions remain open. The linked journeys include member calls and rejection evidence.', owner: 'Operations reviewer', status: 'review', evidence: [{ label: 'Open journeys', detail: JSON.stringify(result.openCases).slice(0,12000) }] }, 'Scenario router');
    await insertItem(tx, scope, { dedupeKey: `account:${day}`, kind: 'case', capability: 'Account management', title: `Answer the account team’s daily access question — ${day}`, description: 'How many members had access problems, how many remain unresolved, and what is our net plan obligation? Prepare a sourced answer from the synthetic day. This item stays open until an agent supplies the answer and verifies every number.', owner: 'Account agent', evidence: [{ label: 'Daily source totals', detail: JSON.stringify(result.summary) }] }, 'Synthetic account team');
    const complaint = result.events.find(e => e.kind === 'client_complaint');
    if (complaint) {
      const sourceCase = result.openCases.find(c => c.journey === complaint.data.sourceJourney);
      await insertItem(tx, scope, {
        dedupeKey: `client-complaint:${day}`, kind: 'case', priority: 1, capability: 'Client account service',
        title: `Client complaint: investigate rejected prescription — ${day}`,
        description: `${complaint.detail}\n\nPrepare a fact-based response draft. Reconcile this representative report against the full synthetic day before stating how many members are affected. Preserve the unresolved claim and do not imply coverage, clinical approval, prescription access, or financial settlement without independent evidence. The draft requires human review and is not sent externally.`,
        owner: 'Account agent', evidence: [
          { label: 'Synthetic client complaint', detail: JSON.stringify({ at: complaint.at, actor: complaint.actor, message: complaint.detail, complaintVersion: complaint.data.complaintVersion }) },
          { label: 'Linked unresolved claim journey', detail: JSON.stringify(sourceCase ?? { journey: complaint.data.sourceJourney, sourceMissing: true }) },
          { label: 'Cohort boundary', detail: String(complaint.data.scopeNote) },
        ],
      }, 'Synthetic employer benefits manager');
    }
    await tx.job.create({ data: { id: `workforce-brief:${id}`, type: 'workforce-brief', payload: JSON.stringify({ day }), maxAttempts: 2 } });
    await insertItem(tx, scope, { dedupeKey: `verification:${day}`, kind: 'verification', capability: 'Daily verification', title: `${day}: ${result.summary.checks} scenario checks, ${result.summary.failures} mismatches`, description: 'Executed the real adjudication engine against independently specified synthetic expectations. This verifies only the listed scenarios; it is not a production readiness certification.', owner: 'Scenario verifier (deterministic)', status: result.findings.length ? 'review' : 'done', evidence: [{ label: 'Run summary', detail: JSON.stringify(result.summary) }] }, 'Scenario verifier');
    await createDailyServiceSessions(tx,scope,day,result.events,result.summary.scenarioVersion);
    const contactReport=callScorecard(day,batchContacts(day,result.events));
    await insertItem(tx,scope,{dedupeKey:`contact-report:${day}`,kind:'verification',capability:'Member service reporting',title:`Synthetic contact reasons and outcomes — ${day}`,description:contactReport,owner:'Service quality reporter (rules)',status:'done',evidence:[{label:'Source and scope',detail:`Persisted WorkforceDay ${id}. Daily batch only at publication; workforce calls ${day} includes the separate persistent journey as it progresses. No model grading or real phone calls.`}]},'Service quality reporter (rules)');
    await createJourneyInTransaction(tx,scope,day);
    await tx.workforceControl.update({ where: { id: scope }, data: { lastDay: day, heartbeatAt: new Date() } });
    return result.summary;
  }, { timeout: 60000, maxWait: 65000 });
}

export async function recordWorkforceFailure(day: string, error: string) {
  return createWorkforceItem({ dedupeKey: `cycle-failed:${day}`, kind: 'bug', priority: 0, capability: 'Daily operations', title: `Daily simulation failed — ${day}`, description: error.slice(0,12000), evidence: [{ label: 'Worker failure', detail: error.slice(0,12000) }] }, 'Workforce worker');
}

export async function retryWorkforceJob(id: string) {
  const scope = workforceScope();
  if (!id.startsWith(`workforce:${scope}:`) && !id.startsWith(`workforce-brief:${scope}:`) && !id.startsWith(`workforce-journey:${scope}:`)) throw Error('Job is outside this synthetic scope.');
  const changed = await prisma.job.updateMany({ where: { id, status: 'failed', type: { in: ['workforce-day','workforce-brief','workforce-journey'] } }, data: { status: 'pending', attempts: 0, error: null, finishedAt: null, leaseUntil: null, leaseOwner: null } });
  if (!changed.count) throw Error('Only a failed workforce job can be retried. Refresh its status.');
  return { id, retried: true };
}
