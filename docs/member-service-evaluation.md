# Member-service evaluation foundation

The first labeled suite is `scenarios/member-service/v1.json`. Its ten cases
are fictional fixtures and cover early refill, eligibility, prior authorization,
quantity limit, excluded benefit, network rejection, missing source evidence,
repeat contact, ambiguous claim reference, and model/tool unavailability.
The case labels live outside the member-service prompt and implementation.

`src/lib/agents/member-service/evaluation-schema.ts` validates the suite shape,
unique case IDs, citation fact references, and allowed expected actions.
`evaluation-cases.ts` parses the checked-in v1 dataset. Keep a published case
version immutable; add a new suite version when changing its facts or expected
business result so stored result references remain meaningful.

`evaluation.ts` exposes `runMemberServiceEvaluation(adapter, suite?)`,
`evaluateMemberServiceCase(scenario, observation)`, and
`createServiceAgentEvaluationAdapter(agent, executeAction, promptVersion)`. The
adapter invokes the same planner/reply interface used by workforce turns; its
action executor is injectable so deterministic fixtures do not touch the shared
production database.
It returns only observable action, cited facts, member response, tool receipt,
terminal state, prompt/model versions, and token/cost usage. The grader does not
read or store hidden reasoning and does not make model calls. A paid adapter must
use Glass's shared model-budget gate before each call.

The scorecard reports evidence, action selection, policy guardrails, tool
execution, and independently observed business state separately. It deliberately
does not calculate an aggregate quality score. `verifiedAccess` compares the
adapter's observed terminal state with the fixture expectation; an agent's prose
cannot establish that state.

`createDeterministicFixtureAdapter()` is a label-driven smoke baseline for the
suite and grader plumbing. It echoes the fixture expectations by design, so it
must never be reported as member-service quality or release evidence. A
production-agent adapter must use the shared budget gate and an independent
business-state executor. `persistMemberServiceEvaluation()` stores the full
versioned report in `HarnessResult` and creates silent, queued QA items for
failed cases; callers choose when to persist.

## Runnable evaluation

```sh
# Unpaid regression through the production planner/reply interface
npm run service:eval

# One case, with immutable DB publication and linked QA failures
npm run service:eval -- --case eligibility-effective-date --persist

# Optional paid sample; uses the same shared budget gate as production
npm run service:eval -- --mode live --case early-refill-date-and-choice
```

The command loads `.env` if present. Deterministic mode requires neither a model
key nor a running database. `--persist` requires the migrated Glass database;
live mode also requires an OpenAI key and configured shared budget. No Slack
messages are sent. `--case` may be repeated. Unknown cases/modes are errors.

The default JSON artifact is `exports/member-service-evaluation.json`; change it
with `--output PATH`. It includes scenario inputs, transcript, expectation,
observed reply or withheld draft, guardrail findings, tool receipt, separate
rubric results, usage, source hashes, commit, and model/prompt versions. The
source hashes identify local edits even when the Git commit has not changed.
To reproduce an old result, restore those source versions before running its
recorded command. Live provider responses may vary.

`evaluation-runtime.ts` maintains isolated operational inputs independently of
expected labels. Executing an action changes its state; a separate verifier
reads that state. Preparing a handoff does not pay a claim or verify access.
Repeated handoffs are idempotent. V1 has no retry consent or verified-access
inputs, so retry and confirmation cannot succeed. The outage case explicitly
injects provider unavailability in both modes. Unsupported case versions fail
closed until operational inputs are supplied.

Deterministic mode replaces the provider below the production prompt/schema
interface. Its scripted responses use supplied facts, never grading labels.
This tests software plumbing and guardrails, not live-model answer quality.
Live mode uses `syntheticMemberServiceAgent` and its existing budgeted transport;
a blocked reservation stops the sample and marks the report incomplete. Budget
holds are retained but do not create QA bugs. Completed tool actions survive a
later reply failure. Invalid replies are withheld and retained as evidence.

Exit codes: 0 means every selected case passed; 1 means failed or incomplete;
2 means configuration, runtime setup, output, or persistence failed. A selected
subset passing does not establish full-suite coverage. The GitHub workflow
`Member service regression` runs the full deterministic suite and focused tests,
and uploads its JSON artifact. Repository branch protection must require that
check if merges should be blocked; this change does not configure remote rules.

Publication is content-addressed within the workforce scope. Publishing an
identical report concurrently creates one immutable HarnessResult and one QA
item per failed case. Changed evidence creates a new report and preserves the
old one. QA evidence includes scenario inputs, expected/observed outcomes,
source provenance and a reproduction command.

## Remaining integration and rubric limits

The ten-case suite uses isolated in-memory tools, not the persisted workforce
service-session/ledger reconciliation path. Extend that integration and add
positive access/retry cases, urgency and adversarial cases before claiming full
service-loop coverage. Expand to thirty cases only with independent operational
inputs and reviewed labels.

Evidence grading currently requires literal expected phrases; a correct live
paraphrase can fail. Citation IDs plus phrase checks are not sentence-level
semantic grounding. Some fixture phrases are instructions rather than natural
member answers. Calibrate those labels and add human-reviewed communication
checks before treating this as a live-model quality gate. No aggregate quality
score is reported. The command and CI gate provide regression evidence only.

## Customer call lab

`/simulation/customers` runs persisted AI-to-AI text contacts through the same
conversation worker and operational tools as continuous simulation. Launch a
private customer brief (six situations, three styles), select a member seed and
service prompt version, and inspect delivered dialogue, withheld drafts, action
receipts, the facts available at each service turn, usage and prompt hashes.
The caller receives only its private brief and delivered role/text pairs. The
service agent receives current operational facts and dialogue, never the private
brief or acceptance labels. A confirmation no longer ends the conversation: the
customer gets to respond. Twelve service exchanges is the hard contact limit;
the transcript distinguishes customer termination from that limit.

The Glass worker runs at most two active lab tests. Every provider request uses
`judge` and the existing shared daily budget; no alternate model transport or
scripted fallback delivers pretend AI dialogue. Budget/configuration blocks
remain explicit incomplete runs. Resume after resolving the block; budget-held
conversation tasks retain their next eligible date. Pause prevents subsequent
turns, while an in-flight request may finish. A durable four-minute run lease and
the existing conversation-task lease prevent duplicate concurrent requests.

Lab records live in a tenant-specific `:contact-test:` environment, separate
from live arrivals, control-room scenarios and reference records. Only
service-requested investigation starts eligibility/PA work in these fixtures.
Business time advances in daily steps after service replies, and through day 30
at contact end; provider timestamps remain actual wall-clock time. This is an
accelerated operational test, not a measurement of real-world resolution latency.
Callbacks are suppressed inside the bounded contact. The scorecard checks
persisted calculations, journal balance, action receipts and access evidence
(including a fill, accumulator, and claim posting). It does not infer business
resolution from the agent's prose, or causal attribution from the final status.

Replay preserves the situation, style and member seed in a new environment while
allowing a different service prompt version. The UI compares individual runs and
flags unmatched fixture inputs. Identical seeds do not make model outputs
deterministic, and a pair of calls is not a statistically established ranking.
Versions are `standard-v1` and `clear-next-step-v1`; the latter adds clearer next
steps, ownership, and a caller-understanding check. Prompt hashes and actual
models are recorded per provider attempt. Keep suite v1 briefs and expectations
immutable when expanding the catalog.

Human accuracy reviews bind to the exact transcript revision and become stale
when dialogue changes. Deterministic guardrails are not a full semantic,
empathy, or satisfaction assessment. No separate model judge or aggregate
quality percentage is claimed. JSON export contains the complete retained
transcript and linked evidence. Injected providers used by regression tests are
explicitly labeled and are not live-model performance evidence.

Run `SIMULATION_DB_TEST=1 npm run simulation:test` against a disposable migrated
Postgres database to exercise the lab and existing simulation suites. Never use
production credentials for the regression suite. No new database migration is
required. Deployment requires both the web process and worker to use this code.
