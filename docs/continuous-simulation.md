# Continuous synthetic pharmacy benefit administration

Glass now has a separate, versioned synthetic business at `/simulation`. It is
isolated from the Wisconsin/Navitus reference book and older workforce batches.
It is a demonstration environment, not a live pharmacy switch, clinical service,
manufacturer connection, or payment system.

## Start and operate

Apply the additive release migrations and generate Prisma before starting:

```sh
npm run db:generate
node --env-file-if-exists=.env scripts/migrate-benefit-changes.mjs
npm run simulation -- init
npm run simulation -- seed
npm run simulation -- enable --claims 10 --contacts 1
npm run simulation -- worker
```

The normal application worker already starts the simulation loops. Use the
standalone simulation worker only when that worker is not running; multiple
workers are protected by transactional locks and conversation leases, but
unnecessary workers add overhead. The initial environment is disabled. `init`
does not start arrivals. `seed` creates eight representative episodes for each
of ninety historical days, not an entire historical population census. The
worker also finishes seeding incrementally. Seeded histories never invent AI
transcripts or measured historical service performance.

`pause` stops new arrivals and holds queued conversation turns, including those
due after the next budget reset. An in-flight turn may finish. Business tasks
already accepted continue, and separate customer lab tests have their own controls.
`enable` resumes queued turns and starts arrivals from the current minute without
backfilling intentionally paused time. A worker outage
while enabled retains its cursor and catches up five minutes per scheduler
transaction. Recovered events retain their intended business time, and events
also have the actual recording timestamp. UI controls expose the same actions.

Claims and contacts default to ten and one per minute respectively, with ranges
1–60 and 1–10. These are demonstration workload settings, not population rates.
The fictional identity pool has 250,000 members across ten employers, lazily
materialized with stable IDs. Members retain annual accumulators, enrollment
versions and recent fills. Boundary fixtures explicitly identify their opening
history rather than implying that it came from processed claims.

`status`, `detail <id>`, and `retry <failed-task-id>` provide operator access.
The authenticated `/api/simulation` exposes summary, filtered/cursor-paginated
records, event cursors, details, and controls. The UI refreshes every five seconds
while visible. Existing staff/demo authorization applies; selecting a demo
persona does not grant authorization.

## Connected workflows

Claims use the existing adjudicator, persisted input snapshots, and an independent
integer-cent contract calculation. Thirty-two immutable fixture labels are in
`scenarios/simulation/v1.json`. Included variations cover retail/90-day/specialty,
low cash pricing, deductible, coinsurance, OOP limits, eligibility, PA, quantity,
refill, network, exclusions, reversals, rebills, duplicate identity, and financial
variance. Drug/plan/provider records are fictional. Engine traces retain inherited
reference-rule citations, but the displayed fictional contract governs the claim.

Calls have actual AI-generated caller and service messages. The caller sees a
private persona and conversation, not the answer key. The service agent sees
current authorized facts, never scenario expected-approval labels. Its bounded
tools request internal review, PA, appeal, or an explicitly consented future
retry. Up to twelve exchanges are supported. Model versions, usage, reservation
IDs, fact citations, receipts, withheld drafts, and checks remain inspectable.

Both caller and service use the existing shared $20/day New York model gate.
Budget exhaustion queues work until the next allowance day; it does not create
scripted conversations. Provider failures retry with bounded attempts. Business
processing runs in a separate loop and continues while models wait. Restarted
conversation workers recover expired leases. Only accepted model responses are
added as delivered messages.

Eligibility corrections require a persisted sponsor-feed record and update the
member enrollment version before retry. Missing evidence remains blocked. PA
work requests fictional prescriber documentation, applies a versioned synthetic
criteria tree through the existing criteria engine, records simulated reviewer
decisions and independent expectations, and retries only with persisted approval.
Conflicting notes and specialty-review holds remain unresolved. Appeals receive
separate evidence/reviewer records and can uphold or overturn. Approvals expire.
Clinical decision dates and SLA examples are fictional scenario terms.

An adjudicated payable claim is not a fill or settled cash. A scheduled synthetic
pharmacy confirmation checks persisted claim, member fill/accumulator and journal
evidence before marking access verified. Open cases close only through that
verifier. Later reversals reopen related cases. Completed conversations remain
separate from business resolution, and a resolved case can schedule a callback.

Invoices group daily employer claim obligations and the explicit fifty-cent
administration fee. Remittance preparation, simulated receipts, and simulated
pharmacy settlement are distinct records. Short receipts create aging account
commitments and subsequent correction evidence. Reversals produce credits and
recoupment, including after settlement. Rebate accrual/invoice, receipt, guarantee
funding, allocation and reversal use separate balanced journals. The fictional
manufacturer agreement is $2 per eligible synthetic claim with full employer
allocation and a $2 floor; it is not a real market benchmark or contract.

Invoice-cohort close reports retain source claim IDs and as-of dates. Employer
pages recompute current counts and amounts from the same records and separate
seeded/live cohorts. Submitted, rejected, payable, access-verified, reversed,
and settlement states are distinct. Account commitments retain owner, due date,
dependency, and closure evidence; unresolved rebate disputes remain visible.

## Evidence, monitoring and limits

Monitor heartbeat, arrival cursor, queue due times, failed tasks, withheld replies,
verification findings, ledger balances, open commitments and model allowance.
Independent mismatches and withheld replies create linked workforce QA items;
existing Slack subscriptions can deliver those meaningful exception updates.
The continuous stream itself stays in Glass to avoid per-claim Slack noise.

Never equate conversation completion with answer accuracy. Automatic checks catch
unknown citations, unsupported dates/dollar amounts, selected false resolution
and clinical claims, and disallowed actions. They do not prove arbitrary natural
language is factually grounded. Every model response remains explicitly marked
as requiring semantic review; no invented quality/CSAT score is published.

The implementation models the full listed financial lifecycle through explicit
fictional agreements, simulated institutions, and replayable scheduled actors.
It does not establish exhaustive PBM feature coverage: licensed drug/network data,
real NCPDP/EDI transport, actual pharmacy inventory/pickup, authentic medical
records, telephony, production cash rails and external rebate contracts are not
connected. Simulated dispensing is corroborated within this world only.

## Verification and rollout

```sh
npm run simulation:eval
SIMULATION_DB_TEST=1 npm run simulation:test
npm run typecheck
npm run build
```

The DB suite creates/deletes isolated environments. It verifies concurrent minute
scheduling, a 24-hour injected-clock workload, lease recovery, budget holds,
causal service-to-claim resolution, PA/appeal paths, ledger corruption detection,
settlement/guarantees/reversals and duplicate protection. The 24-hour test is
accelerated software verification, not a claim of a completed wall-clock soak.

CI runs the unpaid contract suite and uploads `exports/simulation-evaluation.json`
alongside member-service evaluation results. Domain fixture success is distinct
from real-model conversational quality. Before external sales use, run a budgeted
live sample, inspect the exact transcripts and receipts, and observe a real
24-hour enabled deployment. No branch-protection rule is configured by these source changes.


## Deployed operation

The existing Fly application `glass-pbm-demo` runs the web and persistent worker
processes. Live operations are available at https://glass-pbm-demo.fly.dev/simulation
under the existing authentication. On November 27, 2026, the continuous environment
was enabled at ten claims and one AI text contact per minute, with ninety labeled
historical days seeded. Historical downstream jobs continue asynchronously.
The shared $20 New York daily model allowance remains in force.

Use `node scripts/simulation-remote.mjs status` to inspect the deployment,
`inspect` for recent exact transcripts and usage, and `pause` to stop new arrivals.
`enable --claims 10 --contacts 1` resumes arrivals without erasing existing cases.
The helper keeps deployed credentials on the machine. Release observations and
source hashes are recorded locally in `exports/continuous-simulation-release.json`.

## Member journeys and accuracy review

`/simulation/reviews` provides a paginated conversation review queue, including
unreviewed, stale, accurate, inaccurate, and not-yet-reviewable transcripts.
Its metrics explicitly describe the current page, not population accuracy.
A verdict ceases to cover the current transcript when additional messages arrive.
Existing human review evidence remains preserved on the conversation.

`/simulation/journeys/<member-record-id>` links the member's claims, conversations,
PA/appeal decisions, task dependencies, audit events, and financial descendants.
Shared invoice and settlement records are labeled and never summed as personal
spending. The view follows explicit invoice references and parent links rather
than including all records for an employer. Large journeys disclose display caps.
Both pages use the existing authenticated simulation environment boundary.

## Scenario control room

Open `/simulation/control` to create a saved, isolated test environment. Supported
launches are routine fill, eligibility correction, PA approval, appeal overturn,
and reversal after settlement. A member seed and fixture v1 start time are saved
with expected initial payment/rejection and final business outcomes before any
scheduled workflow advances. Each environment is disabled for live arrivals and
excluded from the normal worker's environment; no AI calls are generated.

Advance one event, one virtual day, or through day 90. Each request atomically
processes at most 40 tasks and checks the run revision, so concurrent clicks cannot
silently advance a stale view. Repeat a bounded advance if tasks remain. Later PA
expiry tasks remain available through Next event. Real recording timestamps are
retained alongside virtual business times. Replay/reset creates a new run using
the saved inputs with current deployed code, preserving the original evidence.

Faults include duplicate submission, a one-cent incorrect plan payment, and a
three-day prescriber-document delay for PA/appeal cases. A deliberate wrong payment
should produce a failed scorecard: detecting the fault is the test's purpose.
Independent payment checks, balanced journals, receivable/payable reconciliation,
clinical workflow outcomes and settlement-before-reversal are shown separately.
All run evidence can be exported as JSON. Test verification findings remain inside
the test environment and do not create live workforce items or Slack notifications.
These are deterministic business tests, not evidence of AI conversation accuracy.

## Injected operational recovery drill

Use a disposable loopback PostgreSQL database with `test` in its name. Generate
Prisma and apply the schema to that database first. Set `DATABASE_URL` explicitly
and leave `DATABASE_URL_DIRECT` unset. Run the drill with

```sh
SIMULATION_DB_TEST=1 npm run --silent simulation -- resilience > resilience.json
```

The exercise creates three temporary synthetic environments. Only the scheduler
fixture accepts arrivals. A seven-minute outage, duplicate ticks and an older
tick must leave seven distinct arrivals and a current heartbeat. The enrollment
fixture repeats a submission and injects a provider timeout. A second worker
reclaims the expired lease and delivers one review request. The stale reply
must be rejected.

The drill delays a sponsor feed by one virtual day and interrupts the database
transaction after the retry posts. Recovery requires a clean rollback, one
correction, one retry, one fill, a $5 accumulator credit and one balanced $20
obligation. A late duplicate must leave verified access intact. A second tenant
with the same member number and submission key must retain its original records,
tasks and events.

The JSON report records virtual timestamps, injected faults and recovery evidence.
An assertion failure exits nonzero. The drill removes its fixtures on exit and
uses an injected provider with zero paid calls. It tests transaction rollback and
simulated feed delivery. It does not kill a process or transfer an external file.
