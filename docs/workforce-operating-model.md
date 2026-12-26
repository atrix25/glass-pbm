# Glass workforce operating model

Goal: grow Glass into a realistic end-to-end synthetic PBM, with agents operating the business and engineering agents improving it daily. The work queue is the system of record for ownership, progress, questions, evidence and unfinished work.

## Available in this release

- `/workforce`: persistent queue, questions and answers, activity history, evidence, daily scenario outcomes, synthetic event timelines and capability inventory.
- Queue states: queued → in progress → review → done; needs input and failed are explicit states. Completing or requesting review requires evidence. Answers return work to the queue; they do not themselves approve a clinical decision or deployment.
- The existing Fly worker schedules one completed New York calendar day at a time. Days and jobs have unique identities; database row locks, transactions and retry checks prevent double-posting. Pause disables new daily simulations. It does not cancel an already running transaction, account brief or separately scheduled engineering task.
- Default 120 claim journeys per day, configurable to 16–1,000 through the authenticated configure API. Up to 30,000 persistent fictional member identities, refill history and annual accumulator resets. The daily workload is a deliberately adverse test distribution, not an estimate of real utilization.
- Engine scenarios: routine generic fill, eligibility effective-date failure and correction/retry, prior authorization rejection, quantity limit, early refill, network rejection and in-network retry, exclusion, out-of-pocket boundary, synthetic ledger reversal and duplicate receipt.
- Synthetic member contacts begin as scenario-specific scripted text events caused by actual engine rejects. New contacts dispatch durable model-driven service conversations when budget permits; recorded replies, tool receipts and model usage are distinct from those original scripted events. They are not telephone calls. An AI answer alone does not close a clinical/access case. See the AI service execution section in docs/slack-workforce-v1.md. Each simulated day also generates an account question and, when unresolved access exists, a synthetic client complaint linked to one representative unresolved claim journey. The account agent drafts a sourced answer and client response under the shared model budget, records usage or deterministic fallback, and sends neither externally; both remain in review until a human acts. One representative complaint does not establish the full affected population. Returning a daily account or complaint item for revision persists the reviewer’s concerns and queues an item-specific brief job. An answered clarification also queues a fresh draft. The agent rechecks the original cohort, retains the previous draft and review deadline, and sends the new draft back for review. A client disagreement is context for the draft; the reconciled claim and cohort evidence remains authoritative. On Wednesday synthetic cohorts with a successfully saved v2 complaint draft, one fictional employer disagreement becomes eligible 24 hours after review is requested. Its revision-bound job returns only the original complaint for a fresh draft if that review is still current or has just closed. A newer revision supersedes the challenge. The original cohort and review history remain intact, and the next draft follows the same budget and review gates.
- Ledger expectations are an explicit fictional pass-through contract: $24 submitted ingredient, $1 fee, $5 generic copay, $1,000 annual OOP ceiling. Member payments are collected at the synthetic pharmacy; PBM pharmacy payable equals plan receivable. Reversals offset obligations. Neither cash execution nor B2 switch transport is claimed.
- No reference Claim, Member, Enrollment or financial rows are modified. All new data live in the Workforce tables under a tenant-specific synthetic scope.
- Independent verifiers create deduplicated bug items for mismatches. Expected scenario rejects are service work, not bugs. A failed cycle creates a visible engineering item. Correctness is demonstrated for covered scenarios only.
- Engineering work has a two-hour lease, renewed by posting an in-progress update. Expired leases return to the queue when the next engineering agent claims work. Concurrent claims use compare-and-swap revisions and cannot both acquire one item.

## Next feature plan

The ordered synthetic-PBA development plan, acceptance criteria, evaluation design, and engineering-agent guardrails are in [`pbm-feature-roadmap.md`](./pbm-feature-roadmap.md). Start with Milestone A: a versioned member-service evaluation set and deterministic evaluator. The current response guardrails are not a complete quality score. Follow with the multi-turn member issue loop and independently verified access outcomes.

## Capability coverage

`src/lib/workforce/capability-map.json` is extracted as data (without executing HTML scripts) from a local October 24 artifact, `PBM_Capability_Architecture_Mapped.html`: 20 domains and 94 capabilities. This is a prior mapping, not confirmed identical to the recently uploaded `PBM_Capability_Architecture vShare.html`.

Every domain has a persistent coverage task. Major integrated journeys have higher-priority implementation tasks. Coverage progresses through: inventoried → scripted scenario → connected operational tools → independently verified → production integration verified. None is inferred from a chatbot description or a passing unit test alone.

## Daily engineering routine

The scheduled development agent reads this file, AGENTS.md, the real queue, recent simulation evidence and relevant implementation. It diagnoses failures, chooses bounded work, implements and verifies changes, records artifacts and questions, and carries unresolved work forward. The Fly web process does not execute arbitrary generated code. Development runs in the scheduled agent's attached development environment.

1. Check environment, repository state and deploy health. Preserve existing edits. Do not read or print secrets. Use an isolated worktree for independent branch changes when its base includes the needed source. If uncommitted dependencies prevent that, work carefully in the existing workspace and record the patch rather than staging others' changes.
2. Read queue questions/answers and active leases; recover stale work by claiming through the CLI. Reproduce P0/P1 failures first; then choose an end-to-end gap. Use `claim`, not an informal owner note.
3. Work in meaningful increments. Favor independent scenario oracles, true business state changes and cross-loop consequences over additional chat personas. Add negative, concurrency and recovery tests where relevant. Use existing Glass tools rather than duplicate engines.
4. Keep the claimed item current. An in-progress update renews the lease. If blocked on a real business decision, set needs_input with a precise question and available options, then continue independent work. Do not fabricate an answer.
5. Separate implementation from verification. Attempt to falsify the change using adversarial fixtures and relevant regression suites. Record exact commands, results, limitations and patch/commit location. Mark review when a release or business decision remains; done means the item's stated acceptance criteria actually passed, not that a file was generated.
6. Reversible code changes and synthetic-only operations can proceed autonomously. Keep clinical decisions, real payments, secrets/access changes and destructive migrations outside the development loop. Do not automatically promote an unreviewed change to production. Produce a reviewable release candidate and keep the queue explicit about deployed versus local.
7. Summarize what changed, what passed, what's still incomplete, and questions needing Joshua. Never claim a scheduled run occurred if the environment was unavailable.

Work in depth within the approved daily budget. More independent scenarios, reproduction work and verification are useful spending. Repeated speculative agent conversation is not evidence. The app's account response uses one bounded model call per simulated day; scheduled coding runs use the automation's configured model/environment.

## Approved model API budget — November 26

Joshua approved **up to USD $20 per day**, shared across Glass model API usage, including billable engineering, QA, Slack and synthetic-business model calls. Use America/New_York calendar days. This is a total ceiling, not a separate allowance for each agent. Hosting charges and existing subscriptions are separate from this model API budget.

The app enforces a shared allowance in `src/lib/model-budget/`. All current model call sites use `judge`, which reserves the maximum bounded request cost in Postgres before sending a request. A deployment-wide row lock protects concurrent workers; calls have a 4,096 output-token ceiling, a 120 KB serialized text request ceiling and no automatic provider retries. Unknown models, paid tools, hidden conversation context and unsupported transports fail closed.

Use `workforce budget` in Slack or the workforce page to see accounted spend, held reservations, available allowance and per-agent totals. This is conservative allowance accounting, **not an exact provider invoice**. Prices were verified against OpenAI’s model and pricing documentation on November 26, 2026: standard $2/M input and $10/M output; the ledger charges all input at the higher $5/M 12-hour cache-write rate and takes no cache discount. UTF-8 request bytes plus 8,192 framing tokens bound the input reservation. Premium tiers and paid tools are disabled. Review the price policy before January 1, 2027; it fails closed after that date.

Successful calls reconcile reported input and output usage even if the answer subsequently fails schema validation. Pending/uncertain reservations never expire automatically, including at midnight and after process crashes. A timeout remains fully reserved until an operator can reconcile it with provider records. Do not release unknown charges on a guess. Calls spanning midnight are conservatively accounted on both days. Unexpected usage beyond a reservation halts further paid calls. The migration pauses paid calls through its rollout day because earlier calls were unmetered; the first complete $20 allowance opens at the next New York midnight. Deterministic processing and budget/queue commands keep working.

Budget-blocked account-brief jobs return their work item to queued and defer until the next New York day without consuming a job retry. Interactive Slack requests explain the pause; they are not silently replayed later. Normal model/schema errors retain their established deterministic fallback behavior and recorded usage.

Coverage is the Glass application's OpenAI calls through `judge`, shared across all its agents/processes/tenants. This does not control ChatGPT/Codex subscription usage, Fly hosting, other services or calls made directly with the key outside Glass. Scheduled development agents must not launch independent paid API workloads that bypass this gate. If external API spend is introduced, integrate its reservations first. Do not describe this application control as an OpenAI-account billing limit.

## Late service evidence in account answers

An account review records the count of completed two-turn service conversations as of publication. The denominator is the New York batch's scripted contacts. A separate persistent journey, a partial conversation or a budget wait contributes nothing to the count. The review event preserves the batch and draft hashes, cutoff and linked contact and session IDs.

When another linked conversation finishes, its final reply and the account restatement commit together. Publication and corrections lock the same account row before reading the count. Account activity shows the previous and revised counts, the newly answered contacts and the cutoff. The event links to the review and previous report. A redraft starts a new baseline. Old reviews without a baseline have no retrospective counts. A source mismatch withholds the new figure for reconciliation. These updates measure replies only and leave recorded claim outcomes, the original draft, the complaint and the review deadline intact.

## Queue CLI

Local database (requires appropriate local `.env`):

```sh
node --env-file=.env --conditions=react-server --import tsx scripts/workforce.ts status
node --env-file=.env --conditions=react-server --import tsx scripts/workforce.ts list
node --env-file=.env --conditions=react-server --import tsx scripts/workforce.ts claim
node --env-file=.env --conditions=react-server --import tsx scripts/workforce.ts update /tmp/glass-work-update.json
```

The live queue is on Fly; do not mistake a local queue for production. Use Fly's authenticated console so production credentials stay on the machine:

The local helper handles remote command construction safely:

```sh
node scripts/workforce-remote.mjs status
node scripts/workforce-remote.mjs list
node scripts/workforce-remote.mjs claim
node scripts/workforce-remote.mjs update /tmp/glass-work-update.json
```

Equivalent direct commands:

```sh
fly ssh console -a glass-pbm-demo -g worker -C 'node --conditions=react-server --import tsx /app/scripts/workforce.ts status'
fly ssh console -a glass-pbm-demo -g worker -C 'node --conditions=react-server --import tsx /app/scripts/workforce.ts list'
fly ssh console -a glass-pbm-demo -g worker -C 'node --conditions=react-server --import tsx /app/scripts/workforce.ts claim'
```

For create/update remotely, read a JSON payload file, encode its UTF-8 contents as base64, and pass the encoded value after `--base64`. Use an argument-array subprocess call and a strictly validated base64 token in the remote command; never interpolate arbitrary user text into shell code. This payload contains queue content, not secrets.

Update example (use actual id and current revision returned by claim/list):

```json
{
  "id": "actual-work-item-id",
  "revision": 1,
  "status": "review",
  "message": "Implemented and independently tested; release candidate is ready.",
  "evidence": [
    {"label": "Verification", "detail": "Exact commands, results, and limitations."},
    {"label": "Changes", "detail": "Branch/commit or saved patch path; deployed or local."}
  ]
}
```

To ask a question, use status `needs_input` and a nonempty `question`. To resume it, use status `queued` and a nonempty `answer`. Never advance revisions speculatively; reread after conflicts.

## Slack

### Planned Slack operating experience — requested November 26

Joshua wants to experience the agent workforce and synthetic PBM through Slack, including visible activity and direct conversations with individual agents. Treat this as a high-priority product workstream alongside operational correctness. The requirements below describe the full target; the implemented subset and remaining gaps are documented below.

- **Activity feed:** publish meaningful starts, progress, handoffs, blockers, test results and completed outcomes into configured workforce channels. Keep one thread per work item, with links to its queue record and evidence. Provide a daily digest and configurable notification levels; do not flood Slack with every claim or internal step. Report observable actions and concise explanations.
- **Direct agent conversations:** provide a directory of named operations, member-service, account, QA and engineering agents. Let Joshua select and message a specific agent, ask what it is doing, assign work, supply context and follow up in the same conversation. Preserve the selected agent and authorized task context across replies. Start with explicit agent routing within Glass Agent Desk; determine whether separate installed agent apps are needed for distinct native DM identities. Never portray several routed roles as separate installed bot users.
- **Questions and decisions:** deliver agent questions in the relevant task thread, accept natural-language answers, and resume the correct queue item. Add explicit controls for supported review/approval, pause/resume and priority changes. Bind any consequential approval to the exact proposal revision and authorized person; a casual reply is not a blanket clinical, financial or deployment approval.
- **Visible collaboration:** show agent-to-agent requests and handoffs with a clear sender, recipient, purpose and resulting work. Use durable orchestration and bounded delegation; Slack bot messages must not trigger endless agent reply loops.
- **Synthetic business activity:** let Joshua follow labeled synthetic pharmacy claims, member conversations, account questions and their resulting cases in dedicated threads or a curated activity stream. Make the difference between scripted events, model-driven conversations and verified outcomes visible. Include an on-demand walkthrough of a connected member journey.
- **One source of truth:** web and Slack must show the same owners, status, questions, answers and evidence. Persist outgoing notifications with retry/deduplication and delivery status; preserve isolation and access checks. A missed Slack notification must not lose the business task.

Acceptance journey: Joshua opens Slack, sees an agent investigate a synthetic claim failure, messages that agent for details, assigns follow-up work, answers its question, sees a handoff to engineering, and receives verified results in the same task thread. Every step resolves to the corresponding persistent Glass work item and evidence.

### Implemented Slack workflow

One Glass bot routes named task owners; these are not separate installed Slack users. Activity subscriptions are explicit and restricted to the authorized administrator’s direct message with Glass. Queue changes and outgoing notification records commit in the same database transaction. Every task gets one root message; handoffs, questions and outcomes become replies in that thread. No ambient channel history is read and bot messages do not trigger agent loops.

Commands (the existing general allowlist and workforce/PBM reader roles still apply):

- `workforce watch` / `workforce unwatch`: enable or pause new task activity in this DM; administrator only.
- `workforce agents`: list named task owners and their work.
- `workforce task <id>`: facts, status, evidence and a deep link.
- `workforce ask <id> | <question>`: explain the selected task using its recorded evidence. Model explanations use the shared budget; recorded facts remain available when the model cannot run.
- Reply inside a task thread to discuss its owner’s work. A natural-language answer to the latest delivered question resumes that task; stale question revisions and replies predating the question are refused. Questions such as “why is this blocked?” request an explanation instead of resuming it.
- `workforce answer <id> <revision> | <answer>`: explicit versioned answer, administrator only. Slack event receipts make repeated delivery idempotent. An answer is never approval of a payment, clinical decision or deployment.
- `workforce request <title> | <description>`: queue engineering work. In a task thread, `follow up: <request>` creates a linked engineering item. Administrator only; repeated Slack event delivery creates no duplicate work. This queues a request, not a claim of implementation.
- `workforce journey`: enqueue today’s persistent synthetic eligibility journey, administrator only. Repeating it returns the same journey.
- `workforce`, `workforce questions`, `workforce budget`: queue, questions and shared spending allowance.

Slack rate limits honor Retry-After. Unknown network outcomes and expired sender leases are marked uncertain and never blindly resent. Later updates in the same task thread wait for reconciliation; other tasks continue. Check the workforce page for failed/uncertain delivery alerts. A trusted operator must reconcile the actual Slack message timestamp and delivery record before clearing a hold. Incoming replies retain their prepared text through known retries, so a repeated delivery does not repeat the model call or the task mutation. This favors avoiding duplicates over silently pretending delivery succeeded.

Daily digests, configurable notification levels, arbitrary operational work assignment, separate installed agent identities, proposal-specific approval buttons, priority controls and broader channel subscriptions remain backlog items. The browser queue retains its existing authenticated staff/demo access; a selected demo persona is not authorization.

### Persistent eligibility journey

In addition to the older daily scenario batch, one isolated eligibility journey per service date now writes actual `WorkforceJourney`, `WorkforceEnrollment`, `WorkforceServiceCase`, `WorkforceClaim` and `WorkforceLedgerEntry` records. It uses the real adjudication engine and an explicitly fictional $25 allowed / $5 member / $20 plan contract. It does not change reference Claim/Enrollment rows, call a real pharmacy, deny care or move cash.

Each stage is its own transaction and durable job: rejected claim → member-service investigation of a verified fictional sponsor-feed record → evidence-backed enrollment correction → retry using a fresh database read → independent persisted-state verification. Handoffs and proof appear in the same queue item and Slack thread. The service case closes only when both claim attempts, corrected enrollment/version, member accumulator and balanced receivable/payable entries match independently specified expectations. Duplicate jobs and replayed stage revisions cannot apply a second correction or posting. Missing evidence blocks correction; mismatches create a P0 bug and leave the case unresolved.

These are rule-based operational agents and scripted fictional member messages, not model-generated telephone conversations. The broader multi-turn service-agent dialogue task remains open. A Slack answer to a missing-evidence question records input for investigation; it cannot silently authorize a coverage change or unblock an unverified source. Daily operations enqueue the journey automatically; the button and Slack command run the same idempotent workflow on demand. Journey totals are separate from the older daily scenario batch and are labeled accordingly.

## Verification and rollout

```sh
npx prisma generate
npx vitest run tests/workforce.test.ts --reporter=default
WORKFORCE_DB_TEST=1 node --env-file=.env node_modules/vitest/vitest.mjs run tests/workforce-store.test.ts --reporter=default
npm run typecheck
npm run build
```

The database integration suite creates and cleans up its own synthetic tenant. Migration `20261127_workforce` is additive and is included in the existing Fly release migration runner. Initialize and enable explicitly after deployment with the CLI `init`, `enable`, and `schedule` commands. The default worker owns execution. `status` and the UI report actual heartbeat and completion.

Limits still to build: richer benefit/contract and drug mix, specialty/medical integration, genuine service-agent dialogues and voice transport, staged data feeds, invoice/remittance/cash settlement, rebate contracting and receipts, full client commitments, metering of any future external paid tools, detailed capability maturity and retention/archive. These are backlog work, not delivered capabilities.
