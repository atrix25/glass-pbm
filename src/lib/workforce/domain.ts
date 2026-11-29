import { z } from 'zod';
import {workStages} from './stages';

export const statuses = ['queued', 'in_progress', 'needs_input', 'review', 'done', 'failed'] as const;
export const evidenceSchema = z.object({ label: z.string().min(1).max(200), detail: z.string().min(1).max(12000) });
export type Evidence = z.infer<typeof evidenceSchema>;
export const itemInput = z.object({
  dedupeKey: z.string().min(1).max(200),
  kind: z.enum(['bug', 'feature', 'case', 'verification', 'question']),
  capability: z.string().min(1).max(100),
  title: z.string().min(1).max(200),
  description: z.string().min(1).max(12000),
  owner: z.string().min(1).max(100).default('Engineering agent'),
  stage: z.enum(workStages).optional(),
  nextStep: z.string().min(1).max(3000).optional(),
  priority: z.number().int().min(0).max(3).default(2),
  status: z.enum(statuses).default('queued'),
  question: z.string().min(1).max(3000).optional(),
  evidence: z.array(evidenceSchema).max(30).default([]),
});
export const updateInput = z.object({
  id: z.string().min(1), revision: z.number().int().min(0),
  status: z.enum(statuses),
  message: z.string().min(1).max(4000),
  question: z.string().min(1).max(3000).optional(),
  answer: z.string().min(1).max(4000).optional(),
  evidence: z.array(evidenceSchema).max(30).default([]),
});

export function validateTransition(current: string, next: z.infer<typeof updateInput>) {
  const allowed: Record<string, readonly string[]> = {
    queued: ['in_progress', 'needs_input', 'failed'],
    in_progress: ['in_progress', 'needs_input', 'review', 'done', 'failed', 'queued'],
    needs_input: ['queued'], review: ['done', 'queued', 'needs_input'],
    done: ['queued'], failed: ['queued', 'needs_input'],
  };
  if (!allowed[current]?.includes(next.status)) throw Error(`Cannot move ${current} to ${next.status}.`);
  if (next.status === 'needs_input' && !next.question) throw Error('Write the specific question that needs an answer.');
  if (current === 'needs_input' && !next.answer) throw Error('An answer is required before resuming this work.');
  if (['review', 'done'].includes(next.status) && !next.evidence.length) throw Error('Attach verification evidence before requesting review or completing work.');
}

export function dateInNewYork(now = new Date()) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  return `${p.find(x => x.type === 'year')!.value}-${p.find(x => x.type === 'month')!.value}-${p.find(x => x.type === 'day')!.value}`;
}
export function addDays(day: string, days: number) {
  return new Date(new Date(`${day}T12:00:00Z`).getTime() + days * 86400000).toISOString().slice(0, 10);
}
export function nextSimulationDay(lastDay: string | null, now = new Date()) {
  const yesterday = addDays(dateInNewYork(now), -1);
  const day = lastDay ? addDays(lastDay, 1) : yesterday;
  return day <= yesterday ? day : null;
}

export const roadmap = [
  { key: 'longitudinal', title: 'Extend longitudinal member journeys and refill behavior', capability: 'Member lifecycle', priority: 1,
    description: 'Extend the persistent synthetic population with enrollment changes, household relationships, adherence gaps, specialty starts, and 30/90-day refill schedules. Preserve causal links between claims, calls, service cases and subsequent outcomes. Test calendar/year boundaries and replay identical seeds.' },
  { key: 'service', title: 'Connect synthetic member conversations to the service agent', capability: 'Member service', priority: 1,
    description: 'Drive multi-turn synthetic calls through the existing service agent in an isolated tenant. Include missing information, repeat contacts, abandonment, escalation and callback. Close cases only after a verified business outcome. Record actual model usage and distinguish scripts from model reasoning. Start with transcripts; voice transport is a later adapter.' },
  { key: 'service-eval', title: 'Build a versioned evaluation harness for member service', capability: 'Service quality and evaluation', priority: 1,
    description: 'Implement docs/pbm-feature-roadmap.md Milestone A. Start with a schema and ten versioned synthetic cases spanning early refill, eligibility, PA status, quantity limits, exclusions, network rejection, missing evidence, repeat contact, ambiguity and model/tool failure. Store fixture facts, expected citations/actions/receipts, prohibited claims and expected business state separately from agent prompts. Add a repeatable deterministic evaluator for citation-to-claim support, allowed-action selection, safety guardrails, actual tool receipts and independently verified access. Report dimensions separately; do not invent an aggregate quality score. Link failures to QA queue work with reproducible evidence. Include exact scenario/prompt/model versions, cost and usage under the shared $20/day gate. Do not use an LLM as the oracle for coverage, pricing, clinical decisions or resolution.' },
  { key: 'eligibility', title: 'Complete enrollment correction through successful claim retry', capability: 'Eligibility', priority: 1,
    description: 'Add delayed/partial enrollment feeds, effective-date errors and dependent mismatches. Route evidence to the eligibility agent, apply authorized corrections to the synthetic world only, retry affected claims, and prove all impacted members and financial deltas were reconciled.' },
  { key: 'finance', title: 'Connect claims, reversals, invoices and payment reconciliation', capability: 'Finance', priority: 1,
    description: 'Implement synthetic employer invoices, pharmacy remittances, cash application and variance queues with an independent double-entry ledger. Include duplicate/late/missing payments and reversal after invoice. Never treat a prepared payment as executed.' },
  { key: 'pa', title: 'Exercise PA, appeals and specialty access end to end', capability: 'Clinical access', priority: 2,
    description: 'Simulate prescriber requests, incomplete evidence, deadlines, independent reviewer decisions, appeals and subsequent fills. Route clinical judgment to an accountable review step; simulation actors must not infer a real clinical approval. Verify decisions against versioned scenario ground truth.' },
  { key: 'account', title: 'Give account questions sourced answers and tracked commitments', capability: 'Account management', priority: 1,
    description: 'Generate questions from actual simulated claim/call trends, reconcile every reported figure to its cohort and time window, create commitments with due dates, and verify their closure. Include ambiguity, late data, and client disagreement.' },
  { key: 'onboarding', title: 'Test employer onboarding and benefit changes across effective dates', capability: 'Client implementation', priority: 2,
    description: 'Connect existing onboarding and plan-design workspaces to signed synthetic contracts, enrollment and benefit configurations. Test representative claims before activation and verify claims after activation. Include midyear corrections and annual renewal.' },
  { key: 'rebates', title: 'Complete rebate receivables and contract guarantee settlement', capability: 'Rebates and guarantees', priority: 2,
    description: 'Build synthetic manufacturer eligibility, submission, invoice, receipt, dispute and client allocation journeys. Reconcile independent contract expectations with claims and cash, including reversals and quarter/year boundaries.' },
  { key: 'network', title: 'Exercise pharmacy network, MAC appeals and audit disputes', capability: 'Pharmacy operations', priority: 2,
    description: 'Simulate network effective dates, pharmacy calls, reimbursement disputes, evidence requests and approved adjustments. Verify access and settlement outcomes; distinguish allegations from proven integrity findings.' },
  { key: 'resilience', title: 'Inject outages, duplicates and delayed delivery into operational loops', capability: 'Reliability', priority: 1,
    description: 'Test worker crashes, duplicate/out-of-order events, stale leases, failed model calls and delayed files. Require recoverable work, idempotent business effects, tenant isolation and an incident timeline. Faults must be labeled injected rather than reported as discovered software defects.' },
  { key: 'coverage-map', title: 'Map every PBM capability to executable scenarios and evidence', capability: 'Coverage', priority: 2,
    description: 'The prior local PBM_Capability_Architecture_Mapped.html has been imported as capability-map.json (20 domains, 94 capabilities). Reconcile it against PBM_Capability_Architecture vShare.html when available. Preserve its hierarchy and track each capability as absent, scripted, integrated, verified, or production-ready, backed by runnable scenarios. Never infer coverage from a chatbot description.' },
] as const;
