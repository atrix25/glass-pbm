# Glass next feature roadmap

**Goal:** turn the current synthetic PBM into a realistic, inspectable operating system whose agents can handle work, ask for help, and prove what happened. This plan builds on the deployed workforce queue, model-driven member-service conversations, synthetic claim engine, persistent eligibility journey, and agent dashboard.

## Build order

### 1. Service-agent evaluation harness — next build

The live agent can plan actions, call bounded synthetic tools, respond to a member, and retain its transcript and receipts. Existing response checks are narrow guardrails; they do not measure answer quality. Build a repeatable evaluator before adding more agent autonomy or expanding dialogue volume.

**Deliverables**

- Versioned scenario set under source control. Start with at least 30 cases across early refill, eligibility, PA status, quantity limit, excluded benefit, network rejection, missing evidence, repeat contact, ambiguous request, unavailable model/tool, and member urgency. Include paired positive/negative examples and adversarial inputs.
- Each case carries synthetic facts, member turns, allowed actions, expected evidence citations, prohibited claims, expected handoff or tool receipt, and expected terminal business state. Keep evaluation labels independent from the agent prompt and implementation.
- Evaluation runner invokes the production planner/reply path with a replaceable provider. Deterministic fake provider powers repeatable regression runs; a small separately budgeted live-model sample checks that the actual provider follows the same contract.
- Per-turn results saved with case/version, prompt/model version, model and tool usage, citations, rule-check findings, outcome-verifier results, and any withheld response. Do not save hidden reasoning.
- Scorecard separates: evidence correctness, action choice, communication quality, policy/safety guardrails, tool execution, and verified member access. A fluent answer is not a successful resolution.
- Failed cases create linked QA work with transcript, expected result, observed result, and reproduction command. Re-running the same case is idempotent; old evaluation versions remain inspectable.

**Initial acceptance criteria**

- Every release candidate runs the fixed regression set and reports pass/fail by scenario family and severity.
- Unsupported dates, prices, approvals, fills, pickup, and resolution claims are caught. Citation correctness checks the cited fact against the claim in the sentence, not only whether the ID exists.
- Action selection is compared to allowed actions and scenario labels. Escalation is not penalized when evidence is incomplete or policy requires review.
- Only independent business-state verification can mark access resolved. Handoffs, scheduled retries, paid claim responses, and member acknowledgments remain separate outcomes.
- Evaluation outputs show exact prompt/model/scenario versions, usage, and spend. The $20/day shared Glass model allowance remains authoritative; a live evaluation sample pauses when allowance is exhausted.
- A change to prompts, tools, rules, or agent code cannot silently replace the baseline. Evaluation version and results are attached to the review item.

**Important limitation:** an LLM grader can help assess clarity or completeness, but it is not the oracle for coverage, pricing, clinical decisions, or resolution. Those need explicit fixture expectations or accountable human review. Do not publish an aggregate "agent quality" score until calibration and human review demonstrate that its components mean what they claim.

### 2. Complete the member issue loop

Extend the existing interaction from a two-turn demonstration into a durable service case linked to claims and subsequent outcomes.

**Scope**

1. Generate scripted synthetic member contacts from real simulated claim failures, preserving a clear label for scripted member messages and model replies.
2. Give the agent only scoped member, claim, benefit, accumulator, and contact-history facts. Require fact citations for each substantive answer.
3. Let the agent explain, ask a clarifying question, make an allowed synthetic status check, or create an internal review handoff. A model may not approve PA, change coverage, advise on medication use, submit an external transaction, or promise a turnaround.
4. Persist callbacks, repeat contacts, abandonment, unresolved reasons, and contact-to-claim linkage. A new contact reuses the member's open case when appropriate; it does not erase or duplicate history.
5. Execute synthetic retries only after an explicit scenario-defined condition. Independently verify claim status, member cost share, sponsor receivable, pharmacy payable, accumulator effects, reversals, and duplicate protection.
6. Tell the member what was completed and what remains. Only the independent verifier can close an access case.

**Acceptance criteria**

- Demonstrate a case from rejection → correct explanation → review or retry → independently checked outcome → final member update.
- Demonstrate an unresolved path where the agent asks a question or escalates, with no false closure.
- Replaying an event, retrying a worker, or delivering a Slack event twice does not duplicate a correction, claim, ledger entry, message, or resolution.
- Report response quality and business resolution as separate measures. Include contact denominator, repeat-contact rate, handoff rate, verified access rate, unresolved aging, and model-response coverage.
- No live voice claim: these remain text simulations until a separate voice adapter is built and evaluated.

### 3. Make the synthetic book more realistic

Expand causal variety rather than merely increasing claim count. The goal is to make operational agents face interacting, time-dependent facts.

**Scenarios to add**

- Delayed, partial, duplicate, corrected, and out-of-order enrollment feeds; dependent/member mismatches; retroactive effective dates.
- Benefit design across tiers, products, pharmacy channels, network status, deductibles, accumulators, limits, and effective dates, versioned by contract.
- Refill and adherence timelines, lost medication, vacation override requests, maintenance fills, specialty transitions, and member changes across years.
- PA intake with missing documents, deadlines, independent reviewer decisions, appeals, and subsequent fill. Clinical outcomes are scenario-labeled human decisions; an LLM cannot invent approval.
- Claim reversal before/after invoicing; duplicate, delayed, missing, and mismatched remittance; balance-forward and adjustment cases.
- Injected outages, stale data, worker restarts, duplicate events, model timeout, Slack rate limit, and recovery. Label injected faults as tests, not discovered incidents.

**Acceptance criteria**

- Every scenario has a versioned population seed, explicit expected state transitions, independent financial/access assertions, and replayable reproduction ID.
- Daily workloads include ordinary volume and selected edge cases. Synthetic frequency is a test mix, never presented as actual PBM utilization prevalence.
- Cross-workflow effects reconcile: claim → member contact/case → eligibility/clinical/benefit decision → retry or continued rejection → invoice/remittance/reversal → account explanation.
- Capability inventory reports `absent`, `scripted`, `integrated`, `independently verified`, or `production integration verified`; each level links to evidence. No coverage is inferred from a UI or agent description.

### 4. Close the account-team loop

Turn the existing sourced daily answer into an accountable service workflow.

- Generate questions from actual synthetic events and a defined cohort/time window.
- Attach source IDs and calculation lineage to every number; reconcile totals independently.
- Let the account agent distinguish submitted, rejected, retried, paid, resolved, open, and financially settled counts.
- Convert promises into commitments with an owner, due date, status, dependency, and evidence of closure.
- Simulate client disagreement, late data, corrected reports, and restatement without overwriting the original answer.

**Acceptance:** every answer is recomputable from its stated cohort; unresolved commitments age visibly; a corrected answer preserves prior versions and explains the change; account satisfaction is not inferred from a generated narrative.

### 5. Build finance and contract settlement loops

The synthetic claim ledger currently records claim-level obligations, not full PBM settlement. Add the downstream lifecycle.

- Employer invoice generation from versioned contract terms and adjudicated activity.
- Pharmacy remittance advice, payment file preparation, cash receipt, matching, short/over payment, dispute, and aging.
- Reversals and rebills after invoice; credit/rebill treatment and accounting-period close.
- Rebate eligibility, manufacturer invoice, receipt, dispute, guarantee calculation, and client allocation.
- Independent double-entry checks and reconciliation queues.

**Acceptance:** every synthetic amount traces to a contract version and source claims; debits/credits balance; duplicate files cannot duplicate cash/ledger posting; payment preparation is never represented as executed cash; unresolved variance has an owner and age.

### 6. Make the engineering-agent loop reviewable

The existing dashboard shows owners, stages, questions, task evidence, and PR links. It does not itself run a coding agent, create a PR, or read GitHub checks. Add that only after the evaluation and release evidence model is dependable.

**Sequence**

1. Scheduled Codex job reads one bounded queue item and records a plan, changed files, commands, outcomes, and blockers.
2. Run focused regression plus relevant full checks; attach logs/artifacts and commit/patch identifier.
3. Create a branch and draft PR, link it to one queue task, and record CI result through the GitHub integration/webhook.
4. Independent reviewer agent checks the diff against acceptance criteria, tests, data boundaries, and prompt/tool policy. It cannot approve or merge its own work.
5. Human reviews and merges. Deployment remains separate, with release health and rollback evidence attached.
6. Daily digest summarizes changes, failed evaluations, PRs awaiting review, blockers/questions, spend, and next work.

**Acceptance:** no task moves to review or done from agent prose alone; source diff and command results are retained; PR check state comes from GitHub; deployment status comes from Fly; failed/reverted work remains visible; the daily $20 shared model budget includes coding and evaluation calls.

## Cross-cutting requirements

- **Evidence first:** prompts, facts, tool receipts, model versions, actions, and outcome verifications remain distinguishable in the audit trail.
- **Independent checks:** business outcomes use deterministic contract/scenario fixtures or human decisions, not the same model that made the decision.
- **Question queue:** agents ask Joshua for decisions only when a real product/business choice blocks work; each question includes options, consequences, and a recommended default. Unblocked work continues.
- **Slack:** show starts, meaningful progress, questions, handoffs, test/evaluation results, review links, and outcomes in task threads. Keep a configurable digest and avoid per-claim noise. Slack and web share one source of truth.
- **Budget:** one $20/day America/New_York cap across Glass model calls; each planned live evaluation and autonomous job reserves against it. Deterministic checks continue while paid calls wait.
- **Safety and boundaries:** all populations, claims, files, and obligations remain synthetic; no real payment, pharmacy transaction, coverage change, or clinical determination is implied.
- **Honest maturity:** distinguish demo, scripted, model-driven, independently verified, and externally integrated behavior in UI and reports.

## Delivery milestones

| Milestone | Exit condition | Priority |
| --- | --- | --- |
| A. Evaluation foundation | Versioned case set, evaluator, response/action checks, scorecard, linked QA failures | Start here |
| B. Service loop | Multi-turn linked member cases with retry/escalation and independent outcome verification | Next |
| C. Realistic operating day | Delayed feeds, interaction scenarios, resilience injections, replayable cross-loop state | After service loop |
| D. Account commitments | Sourced answers, versioned corrections, aging commitments | Parallelizable after A |
| E. Finance lifecycle | Invoice, remittance, reversals, rebates, reconciliation | After contract and ledger model review |
| F. Engineering autopilot | Scheduled Codex, PR/CI integration, independent review, release evidence and digest | After A and dashboard evidence plumbing |

## Backlog and review workflow

Milestone A is added to the persistent workforce roadmap as “Build a versioned evaluation harness for member service” (priority 1). The deployed queue receives roadmap entries through its idempotent initialization routine after this code is released.

Review items must be assessed against their attached acceptance criteria and evidence. A reviewer can accept a completed work item with a recorded rationale, or return it with specific changes. Items carrying explicit “Remaining scope” evidence cannot be closed as complete until narrowed or completed. Reviewing a model response never means its associated PBM business outcome is resolved.

## Start criteria for the first implementation task

Create one queue item for Milestone A. First deliverable is the scenario schema and a small seed set of ten cases—not an inflated aggregate metric. Then add deterministic runner and persistence; expand to 30 cases only after the schema proves useful. Keep a live-model sample optional, metered, and separately labeled. On the first PR, report actual rubric gaps and limitations instead of claiming an agent score.
