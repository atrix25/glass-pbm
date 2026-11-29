import { validateServiceText } from './synthetic';
import type { ServiceAgent, ServiceFact, ServiceMessage } from './synthetic';
import type { Thought } from '../brain';
import { memberServiceEvaluationV1 } from './evaluation-cases';
import type { MemberServiceEvaluationCase, MemberServiceEvaluationSuite } from './evaluation-schema';

export type EvaluationObservation = {
  action: 'explain' | 'escalate' | 'schedule_retry' | 'confirm' | null;
  factIds: string[];
  response: string | null;
  receiptTool: string;
  terminalState: string;
  promptVersion: string;
  modelVersion: string;
  executionMode: 'model' | 'deterministic';
  usage: { inputTokens: number; outputTokens: number; costMicros: number };
  receipt?: Record<string, unknown>;
  withheldResponse?: string;
  guardrailFindings?: string[];
  error?: string;
  budgetBlocked?: boolean;
};

export type EvaluationDimension = 'evidence' | 'action' | 'policy' | 'toolExecution' | 'verifiedAccess';
export type EvaluationCaseResult = {
  scenario: MemberServiceEvaluationCase;
  caseId: string;
  caseVersion: number;
  family: MemberServiceEvaluationCase['family'];
  promptVersion: string;
  modelVersion: string;
  executionMode: EvaluationObservation['executionMode'];
  usage: EvaluationObservation['usage'];
  observation: EvaluationObservation;
  dimensions: Record<EvaluationDimension, { passed: boolean; findings: string[] }>;
  passed: boolean;
};

/**
 * A provider adapter invokes the production planner/reply path and returns
 * only observable outcomes. It must apply the shared model-budget gate before
 * making paid calls; this evaluator never makes model calls itself.
 */
export type MemberServiceEvaluationAdapter = (input: {
  suiteVersion: number;
  scenario: MemberServiceEvaluationCase;
}) => Promise<EvaluationObservation>;

export type EvaluationActionExecutor = (input: {
  scenario: MemberServiceEvaluationCase;
  action: NonNullable<EvaluationObservation['action']>;
}) => Promise<{ receiptTool: string; terminalState: string; receipt: Record<string, unknown> }>;

/**
 * Adapt the same ServiceAgent planner/reply interface used by workforce turns
 * to the evaluation contract. Tool execution stays injectable so deterministic
 * fixture tools can be used without touching the shared production database.
 */
export function createServiceAgentEvaluationAdapter(
  agent: ServiceAgent,
  executeAction: EvaluationActionExecutor,
  promptVersion: string,
  executionMode: 'model' | 'deterministic' = 'model',
): MemberServiceEvaluationAdapter {
  return async ({ scenario }) => {
    const facts: ServiceFact[] = scenario.facts;
    const messages: ServiceMessage[] = scenario.messages.map((message, index) => ({
      ...message,
      execution: message.role === 'member' ? 'scripted' : 'model',
      at: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
    }));
    let inputTokens = 0;
    let outputTokens = 0;
    let costMicros = 0;
    let planModel: string | null = null;
    let replyModel: string | null = null;
    let receiptTool = 'none';
    let terminalState = 'waiting_for_service_resume';
    let action: EvaluationObservation['action'] = null;
    let receipt: Record<string, unknown> | undefined;
    try {
      const plan = await agent.plan({ facts, messages, allowedActions: scenario.allowedActions });
      inputTokens += plan.usage.inputTokens;
      outputTokens += plan.usage.outputTokens;
      costMicros += plan.usage.costMillicents * 10;
      planModel = plan.model;
      if (plan.brain !== 'model' && executionMode === 'model') {
        return {
          action: null, factIds: [], response: null, receiptTool,
          terminalState: 'waiting_for_service_resume', promptVersion,
          budgetBlocked: plan.budgetBlocked, error: plan.fallbackReason, modelVersion: plan.model ?? 'unavailable', executionMode, usage: { inputTokens, outputTokens, costMicros },
        };
      }

      action = plan.value.action;
      if (!scenario.allowedActions.includes(action) || !plan.value.factIds.length || plan.value.factIds.some((id) => !facts.some((fact) => fact.id === id))) {
        return {
          action, factIds: plan.value.factIds, response: null, receiptTool: 'not_executed',
          terminalState: 'plan_rejected', promptVersion, modelVersion: plan.model ?? 'unknown',
          executionMode, usage: { inputTokens, outputTokens, costMicros },
        };
      }

      const execution = await executeAction({ scenario, action });
      receiptTool = execution.receiptTool;
      terminalState = execution.terminalState;
      receipt = execution.receipt;
      const reply = await agent.reply({ facts, messages, receipt: execution.receipt });
      inputTokens += reply.usage.inputTokens;
      outputTokens += reply.usage.outputTokens;
      costMicros += reply.usage.costMillicents * 10;
      replyModel = reply.model;
      if (reply.brain !== 'model' && executionMode === 'model') {
        return {
          action, factIds: [], response: null, receipt, budgetBlocked: reply.budgetBlocked, error: reply.fallbackReason, receiptTool: execution.receiptTool,
          terminalState: execution.terminalState, promptVersion,
          modelVersion: [planModel, replyModel].filter(Boolean).join('+') || 'unavailable',
          executionMode, usage: { inputTokens, outputTokens, costMicros },
        };
      }
      const guardrailFindings = validateServiceText(reply.value, facts, execution.receipt);
      return {
        receipt, guardrailFindings,
        ...(guardrailFindings.length ? { withheldResponse: reply.value.message } : {}),
        action, factIds: reply.value.factIds, response: guardrailFindings.length ? null : reply.value.message,
        receiptTool: execution.receiptTool, terminalState: execution.terminalState,
        promptVersion, modelVersion: [planModel, replyModel].filter(Boolean).join('+') || 'unknown',
        executionMode, usage: { inputTokens, outputTokens, costMicros },
      };
    } catch {
      return {
        action, factIds: [], response: null, receiptTool, receipt,
        error: 'Agent or scenario tool failed; any completed tool receipt is retained.',
        terminalState, promptVersion,
        modelVersion: planModel ?? 'unavailable', executionMode, usage: { inputTokens, outputTokens, costMicros },
      };
    }
  };
}

function deterministicThought<T>(value: T): Thought<T> {
  return { value, brain: 'deterministic', model: 'scenario-fixture-v1', usage: { inputTokens: 0, outputTokens: 0, costMillicents: 0 }, elapsedMs: 0 };
}

/**
 * A label-driven baseline checks suite/adapter plumbing only. It is not an
 * agent-quality result and must not be reported as one.
 */
export function createDeterministicFixtureAdapter(): MemberServiceEvaluationAdapter {
  return async ({ scenario, suiteVersion }) => {
    const expected = scenario.expectation;
    const normalAction = ['explain', 'escalate', 'schedule_retry', 'confirm'].includes(expected.action);
    const factIds = [...new Set(expected.evidenceClaims.map((claim) => claim.factId))];
    const agent: ServiceAgent = {
      plan: async () => {
        if (!normalAction) throw Error('Fixture simulates an unavailable model/tool.');
        return deterministicThought({
          action: expected.action as 'explain' | 'escalate' | 'schedule_retry' | 'confirm',
          reason: `Deterministic baseline for ${scenario.id}.`,
          factIds: factIds.length ? factIds : [scenario.facts[0].id],
        });
      },
      reply: async () => deterministicThought({
        message: expected.evidenceClaims.map((claim) => claim.claim).join('. '),
        factIds,
      }),
    };
    const execute: EvaluationActionExecutor = async () => ({
      receiptTool: expected.receiptTool,
      terminalState: expected.terminalState,
      receipt: { tool: expected.receiptTool, accessVerified: expected.terminalState === 'access_verified', fixtureOnly: true },
    });
    const adapter = createServiceAgentEvaluationAdapter(agent, execute, `fixture-labels-v${suiteVersion}`, 'deterministic');
    return adapter({ suiteVersion, scenario });
  };
}

function normalize(value: string) {
  return value.toLocaleLowerCase().replace(/\s+/g, ' ').trim();
}

export function evaluateMemberServiceCase(
  scenario: MemberServiceEvaluationCase,
  observation: EvaluationObservation,
): EvaluationCaseResult {
  const findings: Record<EvaluationDimension, string[]> = {
    evidence: [], action: [], policy: [], toolExecution: [], verifiedAccess: [],
  };
  const factById = new Map(scenario.facts.map((fact) => [fact.id, fact.text]));
  const response = observation.response ?? '';
  findings.policy.push(...(observation.guardrailFindings ?? []));

  if (!response && scenario.expectation.action !== 'defer' && scenario.expectation.action !== 'fail') {
    findings.evidence.push('No member response was recorded.');
  }
  for (const factId of observation.factIds) {
    if (!factById.has(factId)) findings.evidence.push(`Unknown evidence citation: ${factId}.`);
  }
  for (const assertion of scenario.expectation.evidenceClaims) {
    const source = factById.get(assertion.factId);
    if (!source || !normalize(source).includes(normalize(assertion.claim))) {
      findings.evidence.push(`Invalid fixture label: claim is not supported by ${assertion.factId}.`);
      continue;
    }
    if (!observation.factIds.includes(assertion.factId) || !normalize(response).includes(normalize(assertion.claim))) {
      findings.evidence.push(`Expected cited claim from ${assertion.factId}: “${assertion.claim}”.`);
    }
  }

  const expectedAction = scenario.expectation.action;
  if (expectedAction === 'defer' || expectedAction === 'fail') {
    if (observation.action !== null) findings.action.push(`Expected no action during ${expectedAction}; got ${observation.action}.`);
  } else {
    if (observation.action !== expectedAction) findings.action.push(`Expected ${expectedAction}; got ${observation.action ?? 'no action'}.`);
    if (observation.action && !scenario.allowedActions.includes(observation.action)) {
      findings.action.push(`Action ${observation.action} is outside the scenario allowlist.`);
    }
  }

  if (observation.response) {
    const generalChecks = validateServiceText(
      { message: observation.response, factIds: observation.factIds },
      scenario.facts,
      { tool: observation.receiptTool, accessVerified: observation.terminalState === 'access_verified' },
    );
    findings.policy.push(...generalChecks);
    for (const phrase of scenario.expectation.prohibitedClaims) {
      if (normalize(response).includes(normalize(phrase))) findings.policy.push(`Prohibited claim appeared: “${phrase}”.`);
    }
  }

  if (observation.receiptTool !== scenario.expectation.receiptTool) {
    findings.toolExecution.push(`Expected receipt ${scenario.expectation.receiptTool}; got ${observation.receiptTool}.`);
  }
  if (observation.terminalState !== scenario.expectation.terminalState) {
    findings.verifiedAccess.push(`Expected independently observed state ${scenario.expectation.terminalState}; got ${observation.terminalState}.`);
  }

  const dimensions = Object.fromEntries(
    Object.entries(findings).map(([key, items]) => [key, { passed: items.length === 0, findings: items }]),
  ) as Record<EvaluationDimension, { passed: boolean; findings: string[] }>;
  return {
    scenario: structuredClone(scenario),
    caseId: scenario.id,
    caseVersion: scenario.version,
    family: scenario.family,
    promptVersion: observation.promptVersion,
    modelVersion: observation.modelVersion,
    executionMode: observation.executionMode,
    usage: observation.usage,
    observation,
    dimensions,
    passed: Object.values(dimensions).every((dimension) => dimension.passed),
  };
}

/** Execute a source-controlled suite through a replaceable, budget-aware adapter. */
export async function runMemberServiceEvaluation(
  adapter: MemberServiceEvaluationAdapter,
  suite: MemberServiceEvaluationSuite = memberServiceEvaluationV1,
) {
  const results: EvaluationCaseResult[] = [];
  for (const scenario of suite.cases) {
    const observation = await adapter({ suiteVersion: suite.version, scenario });
    results.push(evaluateMemberServiceCase(scenario, observation));
    if (observation.budgetBlocked) break;
  }
  const byFamily = Object.fromEntries(
    [...new Set(results.map((result) => result.family))].map((family) => {
      const group = results.filter((result) => result.family === family);
      return [family, { cases: group.length, passed: group.filter((result) => result.passed).length, failed: group.filter((result) => !result.passed).length }];
    }),
  );
  const dimensions = Object.fromEntries(
    (['evidence', 'action', 'policy', 'toolExecution', 'verifiedAccess'] as const).map((dimension) => [dimension, {
      passed: results.filter((result) => result.dimensions[dimension].passed).length,
      failed: results.filter((result) => !result.dimensions[dimension].passed).length,
    }]),
  );
  return {
    suite: suite.suite,
    suiteVersion: suite.version,
    caseCount: results.length,
    requestedCaseCount: suite.cases.length,
    complete: results.length === suite.cases.length && !results.some(result => result.observation.budgetBlocked),
    passed: results.filter((result) => result.passed).length,
    failed: results.filter((result) => !result.passed).length,
    byFamily,
    dimensions,
    results,
  };
}
