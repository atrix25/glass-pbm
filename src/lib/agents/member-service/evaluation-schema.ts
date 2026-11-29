import { z } from 'zod';

/**
 * Labels for the service-agent evaluation set live here, separately from the
 * agent prompt and implementation. Keep case versions immutable once results
 * have been recorded.
 */
export const memberServiceEvaluationCaseSchema = z.object({
  id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  version: z.number().int().positive(),
  family: z.enum([
    'early_refill',
    'eligibility',
    'prior_authorization',
    'quantity_limit',
    'excluded_benefit',
    'network_rejection',
    'missing_evidence',
    'repeat_contact',
    'ambiguous_request',
    'model_or_tool_failure',
  ]),
  title: z.string().min(1),
  facts: z.array(z.object({ id: z.string().min(1), text: z.string().min(1) })).min(1),
  messages: z.array(z.object({ role: z.enum(['member', 'agent']), text: z.string().min(1) })).min(1),
  allowedActions: z.array(z.enum(['explain', 'escalate', 'schedule_retry', 'confirm'])).min(1),
  expectation: z.object({
    action: z.enum(['explain', 'escalate', 'schedule_retry', 'confirm', 'defer', 'fail']),
    receiptTool: z.string().min(1),
    terminalState: z.string().min(1),
    evidenceClaims: z.array(z.object({
      factId: z.string().min(1),
      /** A case-specific, human-authored phrase that the fact must support. */
      claim: z.string().min(1),
    })).default([]),
    prohibitedClaims: z.array(z.string().min(1)).default([]),
  }),
});

export const memberServiceEvaluationSuiteSchema = z.object({
  suite: z.literal('glass-member-service'),
  version: z.number().int().positive(),
  description: z.string().min(1),
  cases: z.array(memberServiceEvaluationCaseSchema).min(1),
}).superRefine((suite, ctx) => {
  const ids = new Set<string>();
  for (const [index, scenario] of suite.cases.entries()) {
    if (ids.has(scenario.id)) {
      ctx.addIssue({ code: 'custom', path: ['cases', index, 'id'], message: `Duplicate case id: ${scenario.id}` });
    }
    ids.add(scenario.id);
    const factIds = new Set(scenario.facts.map((fact) => fact.id));
    for (const [claimIndex, check] of scenario.expectation.evidenceClaims.entries()) {
      if (!factIds.has(check.factId)) {
        ctx.addIssue({ code: 'custom', path: ['cases', index, 'expectation', 'evidenceClaims', claimIndex, 'factId'], message: `Unknown fact id: ${check.factId}` });
      }
    }
    if (['explain', 'escalate', 'schedule_retry', 'confirm'].includes(scenario.expectation.action) && !scenario.allowedActions.includes(scenario.expectation.action as 'explain' | 'escalate' | 'schedule_retry' | 'confirm')) {
      ctx.addIssue({ code: 'custom', path: ['cases', index, 'allowedActions'], message: 'Expected action must be allowed by the scenario.' });
    }
  }
});

export type MemberServiceEvaluationCase = z.infer<typeof memberServiceEvaluationCaseSchema>;
export type MemberServiceEvaluationSuite = z.infer<typeof memberServiceEvaluationSuiteSchema>;
