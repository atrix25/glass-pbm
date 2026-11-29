import { afterAll, describe, expect, it, vi } from 'vitest';
import { memberServiceEvaluationV1 } from '@/lib/agents/member-service/evaluation-cases';
import { createServiceAgentEvaluationAdapter, evaluateMemberServiceCase, runMemberServiceEvaluation } from '@/lib/agents/member-service/evaluation';
import { createEvaluationRuntime, regressionServiceAgent } from '@/lib/agents/member-service/evaluation-runtime';
import type { ServiceAgent } from '@/lib/agents/member-service/synthetic';
import { prisma } from '@/lib/db';
import { persistMemberServiceEvaluation } from '@/lib/agents/member-service/evaluation-store';

const scenario = memberServiceEvaluationV1.cases.find(item => item.id === 'eligibility-effective-date')!;
const suite = { ...memberServiceEvaluationV1, cases: [scenario] };
const thought = <T>(value: T) => ({ value, brain: 'model' as const, model: 'test-provider', usage: { inputTokens: 1, outputTokens: 2, costMillicents: 3 }, elapsedMs: 1 });
const agent: ServiceAgent = {
  plan: async () => thought({ action: 'escalate', factIds: ['eligibility'], reason: 'Review recorded dates.' }),
  reply: async () => thought({ message: 'The source lists coverage effective 2026-12-01. No enrollment correction has been applied.', factIds: ['eligibility', 'authority'] }),
};
const run = (serviceAgent = agent) => createServiceAgentEvaluationAdapter(serviceAgent, createEvaluationRuntime(scenario).execute, 'test-prompt')({ scenario, suiteVersion: 1 });

it('runs the production interface against independent operational fixtures without model spend', async () => {
  const report = await runMemberServiceEvaluation(async input => {
    const runtime = createEvaluationRuntime(input.scenario);
    return createServiceAgentEvaluationAdapter(runtime.available ? regressionServiceAgent : {
      ...regressionServiceAgent, plan: async () => { throw Error('Injected outage'); },
    }, runtime.execute, 'test-prompt', 'deterministic')(input);
  });
  expect(report.passed).toBe(10);
  expect(report.complete).toBe(true);
  expect(report.results.every(result => result.usage.costMicros === 0)).toBe(true);
});

it('changing expected labels cannot change the independently observed tool outcome', async () => {
  const changed = structuredClone(scenario);
  changed.expectation.terminalState = 'access_verified';
  const runtime = createEvaluationRuntime(changed);
  const observation = await createServiceAgentEvaluationAdapter(agent, runtime.execute, 'test-prompt')({ scenario: changed, suiteVersion: 1 });
  expect(observation.terminalState).toBe('review_pending');
  expect(evaluateMemberServiceCase(changed, observation).dimensions.verifiedAccess.passed).toBe(false);
  expect(runtime.snapshot()).toMatchObject({ handoffs: 1, claimPaid: false, accessVerified: false });
  await runtime.execute({ scenario, action: 'escalate' });
  expect(runtime.snapshot().handoffs).toBe(1);
});

it('retains completed actions and usage when the reply provider fails', async () => {
  const observation = await run({ ...agent, reply: async () => { throw Error('provider error'); } });
  expect(observation).toMatchObject({ action: 'escalate', receiptTool: 'prepare_internal_handoff', terminalState: 'review_pending', response: null, usage: { inputTokens: 1, outputTokens: 2, costMicros: 30 } });
  expect(observation.receipt).toMatchObject({ handoffs: 1 });
  expect(evaluateMemberServiceCase(scenario, observation).passed).toBe(false);
});

it('withholds unsupported responses but retains the draft, findings and tool evidence', async () => {
  const observation = await run({ ...agent, reply: async () => thought({ message: 'Your claim was paid on 2027-01-01 for $5.', factIds: ['unknown'] }) });
  expect(observation.response).toBeNull();
  expect(observation.withheldResponse).toContain('$5');
  expect(observation.guardrailFindings).toHaveLength(4);
  expect(observation.receiptTool).toBe('prepare_internal_handoff');
  expect(evaluateMemberServiceCase(scenario, observation).dimensions.policy.passed).toBe(false);
});

it('refuses an invalid plan before executing a tool', async () => {
  const execute = vi.fn(createEvaluationRuntime(scenario).execute);
  const invalid: ServiceAgent = { ...agent, plan: async () => thought({ action: 'confirm', factIds: ['eligibility'], reason: 'Invalid' }) };
  const observation = await createServiceAgentEvaluationAdapter(invalid, execute, 'test')({ scenario, suiteVersion: 1 });
  expect(observation.terminalState).toBe('plan_rejected');
  expect(execute).not.toHaveBeenCalled();
});

it('stops a live sample on budget exhaustion and cannot report a complete pass', async () => {
  const plan = vi.fn(async () => ({ ...thought({ action: 'explain' as const, reason: 'Unavailable', factIds: [] }), brain: 'deterministic' as const, budgetBlocked: true }));
  const report = await runMemberServiceEvaluation(createServiceAgentEvaluationAdapter({ ...agent, plan }, createEvaluationRuntime(scenario).execute, 'test'));
  expect(plan).toHaveBeenCalledTimes(1);
  expect(report.complete).toBe(false);
  expect(report.requestedCaseCount).toBe(10);
  expect(report.caseCount).toBe(1);
});

it('requires operational inputs for new case versions and denies unverified confirmation', async () => {
  expect(() => createEvaluationRuntime({ ...scenario, version: 2 })).toThrow('No independent runtime');
  const runtime = createEvaluationRuntime({ ...scenario, allowedActions: ['confirm'] });
  await expect(runtime.execute({ scenario, action: 'confirm' })).rejects.toThrow('evidence');
  expect(runtime.snapshot().accessVerified).toBe(false);
});

describe.skipIf(process.env.WORKFORCE_DB_TEST !== '1')('evaluation persistence', () => {
  const scopeSuffix = `eval-test-${crypto.randomUUID()}`;
  const runIds: string[] = [];
  afterAll(async () => {
    await prisma.workforceItem.deleteMany({ where: { scope: { contains: scopeSuffix } } });
    await prisma.harnessResult.deleteMany({ where: { id: { in: runIds } } });
    vi.unstubAllEnvs();
    await prisma.$disconnect();
  });
  it('records budget holds without creating QA bugs', async () => {
    vi.stubEnv('TENANT_SPONSOR_ID', scopeSuffix);
    const report = await runMemberServiceEvaluation(async () => ({ ...(await run()), response: null, budgetBlocked: true }), suite);
    const result = await persistMemberServiceEvaluation(report);
    runIds.push(result.runId);
    expect(result.qaItemIds).toEqual([]);
    expect(report.complete).toBe(false);
  });
  it('publishes identical reports once, deduplicates QA, and preserves changed reports', async () => {
    vi.stubEnv('TENANT_SPONSOR_ID', scopeSuffix);
    const report = await runMemberServiceEvaluation(async () => run({ ...agent, reply: async () => { throw Error('Injected failure'); } }), suite);
    const [first, second] = await Promise.all([persistMemberServiceEvaluation(report), persistMemberServiceEvaluation(report)]);
    runIds.push(first.runId);
    expect(second).toEqual(first);
    expect(first.qaItemIds).toHaveLength(1);
    const item = await prisma.workforceItem.findUniqueOrThrow({ where: { id: first.qaItemIds[0] } });
    expect(item.evidence).toContain('npm run service:eval');
    const changed = structuredClone(report);
    changed.results[0].promptVersion = 'new-prompt';
    const third = await persistMemberServiceEvaluation(changed);
    runIds.push(third.runId);
    expect(third.runId).not.toBe(first.runId);
    expect(await prisma.harnessResult.count({ where: { id: { in: [first.runId, third.runId] } } })).toBe(2);
  });
});
