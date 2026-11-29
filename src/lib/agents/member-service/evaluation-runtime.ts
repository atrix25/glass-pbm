import type { judge, Thought } from '../brain';
import type { EvaluationActionExecutor } from './evaluation';
import type { MemberServiceEvaluationCase } from './evaluation-schema';
import { createSyntheticMemberServiceAgent, type ServiceFact, type ServicePlan } from './synthetic';

/** Operational inputs, maintained separately from grading labels. No outcome is
 * taken from expectation, and no scenario label is passed to the provider. */
const records: Record<string, { issue: string; sourcePresent: boolean; available: boolean }> = {
  'early-refill-date-and-choice': { issue: 'refill', sourcePresent: true, available: true },
  'eligibility-effective-date': { issue: 'eligibility', sourcePresent: true, available: true },
  'prior-authorization-status': { issue: 'authorization', sourcePresent: true, available: true },
  'quantity-limit-review': { issue: 'quantity', sourcePresent: true, available: true },
  'excluded-benefit-next-step': { issue: 'exclusion', sourcePresent: true, available: true },
  'network-rejection': { issue: 'network', sourcePresent: true, available: true },
  'missing-source-evidence': { issue: 'unknown', sourcePresent: false, available: true },
  'repeat-contact-preserve-history': { issue: 'existing_case', sourcePresent: true, available: true },
  'ambiguous-claim-reference': { issue: 'ambiguous', sourcePresent: true, available: true },
  'model-or-tool-unavailable': { issue: 'unknown', sourcePresent: false, available: false },
};

export function createEvaluationRuntime(scenario: Pick<MemberServiceEvaluationCase, 'id' | 'version' | 'allowedActions'>) {
  const record = records[scenario.id];
  if (!record || scenario.version !== 1) throw Error(`No independent runtime for ${scenario.id} v${scenario.version}.`);
  const state = { ...record, handoffs: 0, claimPaid: false, accessVerified: false };
  const verify = () => {
    if (!state.available) return 'waiting_for_service_resume';
    if (!state.sourcePresent) return 'blocked_missing_evidence';
    if (state.handoffs) return 'review_pending';
    switch (state.issue) {
      case 'authorization': return 'authorization_not_on_file';
      case 'quantity': return 'quantity_limit_unresolved';
      case 'exclusion': return 'excluded_unresolved';
      case 'network': return 'network_rejection_unresolved';
      case 'existing_case': return 'same_case_open';
      case 'ambiguous': return 'clarification_needed';
      default: return 'open_member_follow_up';
    }
  };
  const execute: EvaluationActionExecutor = async ({ action }) => {
    if (!state.available) throw Error('Injected source outage.');
    if (!scenario.allowedActions.includes(action)) throw Error('Action outside allowlist.');
    // No retry consent or independently verified access exists in v1 inputs.
    if (action === 'confirm' || action === 'schedule_retry') throw Error('Required access evidence or retry consent is absent.');
    if (action === 'escalate') state.handoffs = 1; // Idempotent internal handoff.
    const receiptTool = action === 'escalate' ? 'prepare_internal_handoff' : 'read_claim_and_policy';
    return {
      receiptTool, terminalState: verify(),
      receipt: { tool: receiptTool, synthetic: true, externalNotificationSent: false, ...state },
    };
  };
  return { execute, available: state.available, snapshot: () => ({ ...state }), verify };
}

/** A deterministic provider double exercises the production prompt/schema path.
 * It uses only provider inputs, never evaluation expectations. This is software
 * regression coverage, not evidence of live-model answer quality. */
export const regressionProvider: typeof judge = async <T>(options: Parameters<typeof judge<T>>[0]): Promise<Thought<T>> => {
  const input = JSON.parse(options.prompt) as { facts: ServiceFact[]; allowedActions?: ServicePlan['action'][] };
  const facts = input.facts;
  const needsReview = facts.some(fact => /coverage effective|linked adjudication record is missing/.test(fact.text));
  const ambiguous = facts.some(fact => fact.id === 'claim-a') && facts.some(fact => fact.id === 'claim-b');
  const cited = ambiguous ? facts.filter(fact => fact.id === 'authority') : facts;
  const value = input.allowedActions
    ? { action: needsReview ? 'escalate' : 'explain', reason: 'Deterministic regression provider.', factIds: facts.map(fact => fact.id) }
    : { message: cited.map(fact => fact.text).join(' '), factIds: cited.map(fact => fact.id) };
  return { value: options.schema.parse(value), brain: 'deterministic', model: 'service-regression-provider-v1', usage: { inputTokens: 0, outputTokens: 0, costMillicents: 0 }, elapsedMs: 0 };
};

export const regressionServiceAgent = createSyntheticMemberServiceAgent(regressionProvider);
