# Slack agent workforce — first release

## Product shape

Slack is the shared front door for two agent groups in Glass:

1. **PBM operations agents** use the existing Glass registry, tools, run log,
   and review gates.
2. **Team assistants** help the Glass team coordinate work and answer
   questions using only context explicitly provided to them.

The Slack app is a dispatcher and notification surface. It is not a new
unrestricted agent runtime. A person can DM the app or mention it in a channel;
the app answers in a thread. Agents should not read ambient channel history or
message other agents in public channels as a substitute for structured
handoffs.

## Initial agent directory

| Agent | Group | First-release responsibility | Boundaries |
| --- | --- | --- | --- |
| Glass Coordinator | Team | Understand a request, choose the right agent, summarize ownership and next steps | Does not claim work was completed unless a tool or human confirms it |
| Chief of Staff | Team | Turn supplied meeting notes or decisions into a concise brief, decisions, and action list | Does not access meetings or calendars unless separately connected |
| Project Coordinator | Team | Break a request into tasks, identify dependencies and draft status updates | Does not change the system of record or assign people without an approved integration |
| Research and Briefing | Team | Synthesize links or source material supplied in the conversation | Does not claim to browse or verify material it was not given |
| Data Agent | PBM | Answer sponsor questions from the claims ledger and contract reports | Uses the existing Glass data tools and citations |
| PBM specialists | PBM | Handle eligibility, PA intake, plan design, integrity triage, appeals, member-service, and analytics work | Use each existing agent's allowed tools and human-review gates |

The PBM specialist roster remains defined by `src/lib/agents/registry.ts`.
Team assistants need their own explicit scopes before they receive tools or
access to project data.

## How people use it

- **DM:** ask Glass directly. The coordinator routes a general request, or the
  user can start with a prefix such as `research:`, `project:`, `pbm:`,
  `pa: <request-id>`, `appeal: <appeal-id>`, `eligibility: <transaction-id>`,
  `integrity: <signal-id>`, `plan:`, or `member: <member-id> | <question>`.
- **Channel:** `@Glass` followed by a request. The agent replies in a thread so
  the channel stays readable.
- **Agent selection:** a PBM question routes to the data agent by topic or the
  user can choose a specialist with a prefix. Each message runs one agent and
  returns one reply; cross-agent delegation is a later step.
- **Proactive updates (next phase):** agents will post only for explicit
  events or subscriptions (for example, a case ready for pharmacist review).
  Each subscription will name its channel and owner.
- **Approvals:** consequential PBM actions remain in Glass's review surface.
  A chat message alone does not authorize a change. Slack links to exact
  proposals are part of the next phase.

## Access and audit requirements

- Verify Slack's request signature and reject stale requests.
- Deduplicate Slack event deliveries before queueing work.
- Map Slack user IDs to Glass roles; do not treat workspace membership as
  authorization to see every PBM record.
- Allow-list the first users and channels. Expand access by role only after
  reviewing what data each agent can return. Team assistants and PBM data have
  separate user lists.
- Record the Slack event, selected agent, tool calls, response, and any
  proposal in the existing audit/run history.
- Delete stored Slack thread content after the configured retention period
  (`SLACK_THREAD_RETENTION_DAYS`, default 30 days; cleanup runs when new
  messages are processed).
- Keep bot tokens and signing secrets in deployment secrets, never in source
  control.
- Do not ingest or summarize uninvoked channel conversations in the first
  release.

## Implementation sequence

1. **Scaffolded here:** Slack event endpoint with request signature checking,
   replay protection, event deduplication, and a worker queue.
2. **Scaffolded here:** Coordinator, Chief of Staff, Project Coordinator, and
   Research and Briefing team assistants, plus adapters for the PBM data,
   prior-auth, appeal, eligibility, integrity, plan-design, and member-service
   agents.
3. Add a scheduled retention cleanup and include Glass run links in replies.
4. Add explicit channel subscriptions for proactive agent-generated updates.
5. Install the Slack app in the Glass workspace and configure the deployed
   endpoint, bot token, signing secret, and user/channel allow-lists.

## Slack app setup boundary

The shared workspace invite is for joining the workspace; it does not install
an app or grant bot credentials. A workspace admin must create/install the
Glass bot app after its event endpoint is deployed. The app should subscribe
only to `app_mention` and `message.im` initially, with the minimum bot scopes
needed to receive those events and post replies.

## Workforce activity and task threads

The persistent workforce workflow is implemented in `src/lib/workforce/notifications.ts` and `conversations.ts`. It uses an explicit administrator DM subscription, durable transactional outbox and one thread per task. Send `workforce watch`, `workforce agents`, `workforce task <id>`, `workforce ask <id> | question` or `workforce journey`. Task questions support versioned, idempotent answers. See `docs/workforce-operating-model.md` for exact commands, delivery reconciliation and the limits of the synthetic eligibility journey. Proactive workforce updates are authorized by the subscription; ordinary channels remain excluded. The initial single-agent routing notes above describe PBM specialist commands, while workforce task handoffs now use durable jobs.

## Synthetic contact reasons and outcome reporting

`workforce calls` returns the latest completed daily batch's date-specific scorecard (or the latest persistent contact date if no daily batch exists). `workforce calls YYYY-MM-DD` selects a day, combining the daily scripted contacts with separately counted persistent journey contacts. Reasons, verified/open/unverified outcomes, resolution-rate denominator, workflow handlers, routing and retries come from stored evidence, with no model call or grading cost. Another available persistent date is signposted when applicable.

`workforce calls YYYY-MM-DD page 1` lists every contact in pages of twelve. `workforce call <contact-id>` returns the recorded scripted transcript, action, outcome and claim/check evidence. Reads require the existing workforce allowlist and use the deployment's synthetic scope, including direct-ID lookup. These explicit commands also work inside an existing task thread.

Each newly completed daily batch creates one idempotent service-quality report work item in the same transaction as the simulation. Existing `workforce watch` subscribers receive it through the durable Slack outbox. This publication is a batch snapshot; the dated command adds the separate persistent journey's current progress. Historical batches are not replayed to publish reports.

Limits: these are contact episodes, not live voice calls, unique customers or every possible PBM contact reason. Reference MemberServiceCase records and account-team questions remain separate. Scripted/rule-based resolution rates are not model-agent quality scores; CSAT, empathy, real call duration and first-contact resolution are unmeasured. Expected clinical/benefit escalation remains open, not an automatic agent failure. Failed/missing outcome checks cannot count as verified resolutions even if a script says resolved.

## Calls-only channel

`SLACK_CALLS_CHANNEL_IDS` is a comma-separated channel allowlist. It enables those channels in the event processor and restricts replies before general workforce/PBM routing. General user and workforce-reader checks still apply. Mention Glass with `workforce calls`, `workforce calls YYYY-MM-DD page 1`, or `workforce call <contact-id>`. `help` and other text return the calls-only command guide; unrelated topics and task mutations cannot reach general agents from these channels. Mention events are required; ordinary channel messages are not subscribed. Automatic activity subscriptions remain DM-only.

Initial configured channel: `C0CMBFQA8F4`, identified from the administrator's signed app-mention events. Its previously ignored `workforce calls` event can be retried once with a conditional ignored-to-queued update and deduplicated job, rather than inventing a user message or sending another reply to an uncertain event.

## Conversational call questions

Calls-only channels also accept questions such as “Show me the last two transcripts”, “Why are members calling?” and “How many calls were resolved?” Exact transcript retrieval, contact counts and overview reports use stored data without a model call. “Last” orders synthetic dates first, then recorded contact timestamps, with numeric ID tie-breaking. Results can span dates and distinguish batch contacts from persistent journeys. Requests are limited to ten transcripts; earlier days and paginated commands remain available. Today/yesterday use New York dates.

Follow-ups such as “What happened on the second call?” resolve only from contact IDs in the latest successfully sent reply in the same user's channel/thread, after verifying the incoming event. They re-read those contacts under the current synthetic scope. If the reference is unavailable, Glass asks the user to reply in the original thread instead of guessing.

Other questions use a read-only call analyst through the shared model-budget gate, grounded in up to six recent contacts or previously referenced contacts. Outputs are labeled model explanations; they are not independently verified quality assessments. Unknown citations are rejected. When the model is unavailable or budget-paused, Glass returns stored evidence and states the limitation. There are no mutation tools, and general agent routing remains inaccessible in calls-only channels. Transcript text is copied from storage, not reconstructed. Slack still requires an actual @Glass mention for each request.

## AI service conversations (new execution path)

New daily contact events now create durable `WorkforceServiceSession` records and `workforce-service` jobs. A terminal verified/blocked persistent eligibility journey also dispatches a service interaction. Existing contacts can be started with the trusted `startServiceForContact` entry point; this starts a new interaction and does not rewrite historical dialogue.

Each of two scripted member turns runs a model plan, allowed synthetic tool action and model response. Plan/tool checkpoints survive budget deferral without repeating committed actions. A per-session lease fences concurrent workers; turn numbers make replay a no-op. Replies persist with model/reservation/token metadata and evidence citations. Missing models, schema/validation failures and budget waits never become fake AI replies. Invalid replies are withheld and their drafts/usage retained in the audit record. Basic guards check evidence IDs, dates, price statements and unsupported approval/resolution assertions; they are not a comprehensive independent clinical/narrative assessment.

Supported actions: read the recorded claim/policy, prepare an internal review work item, confirm previously verified access, or—with the scripted member's explicit consent—schedule an early-refill retry for the date returned by the adjudication engine. The historical version-1 refill fixture is reconstructed explicitly (five-day-old 30-day fill, engine default 75% threshold), checked against the original rejection, and labeled as fixture policy. A scheduled retry does not imply payment or access today. When due, the worker adjudicates in a separate synthetic service context, checks fixed independent pricing expectations, and stores outcome, balanced obligations and member accumulator evidence atomically. No reference/production member records or external pharmacy/payment actions are modified. Prior authorization, exclusion and quantity-limit reviews remain open pending accountable review.

Call detail/transcript reads join these sessions to the original contact under the tenant scope. Speaker labels distinguish scripted member turns from actual model replies. Reports separate AI-response coverage from verified access outcomes. The new dialogue's start time is shown; no later reply is presented as if it occurred in the historical batch. An unresolved business case remains unresolved even after an AI conversation is answered.

Automatic service sessions retain all events in Glass but do not emit every routine turn to Slack. Manually started verification sessions can notify the existing administrator DM; failures remain visible. Daily summaries and on-demand calls-channel queries provide coverage. Slack jobs are prioritized over queued background work, though a currently running model turn can still delay a response. The existing $20/day budget is shared; budget-deferred jobs automatically become eligible at the next New York midnight without spending retries. The rollout-day pause has not been overridden.

Remaining: freely generated member personas and longer conversations, voice transport, human review execution and integrations, callback notification after scheduled retries, broader operational loops, and comprehensive independent response-quality evaluation. This is not a production-ready PBA.
