# Agent dashboard

Open `/workforce/agents` (Agent dashboard in the sponsor/admin navigation). The dashboard reads persisted WorkforceItem, WorkforceEvent and WorkforceServiceSession records within the deployment's workforce scope. It refreshes every 15 seconds while visible.

## What it shows
- Recorded task owners, currently leased work, queued plans, next steps, questions, and review counts.
- Planning, setup, implementing, verifying, testing, pull request and review stages. Stage and task status are separate: a task marked testing is not claimed to have passed tests.
- Expired/missing work leases appear as activity overdue. Service sessions use their own actual execution lease. A worker heartbeat does not establish that each agent is running.
- Task evidence, actual service transcripts, model-step counts, and the latest 50 task events.
- Registered specialist profiles link to their existing reference run histories. They are not falsely represented as workforce workers.
- Up to 5,000 compact task records; if more exist, the subset and total are disclosed. Latest activity shows 30 events; task detail is read separately.

## Summary tile drill-down

Each summary tile uses a native link to `/workforce/tasks?status=review` (or `working`, `questions`, `overdue`). This dedicated list and `/workforce/tasks/[id]` evidence pages are server-rendered with the same workforce authorization and scope as the API. Task titles and evidence are available without waiting for client hydration. Other dashboard filters do not hide list results. Refresh the list to fetch newer data. The legacy `/workforce/agents?status=review` URL redirects here. Detail pages link back to the existing task management controls for updates or answers.

The earlier in-page filter had a repeated-click no-op and a scroll timing race when data had not loaded; the native-navigation path replaces that behavior.

## Recording progress
The agent/operator CLI supports `progress` with JSON:

```json
{
  "id": "TASK_ID",
  "revision": 3,
  "stage": "testing",
  "message": "Implementation complete; running the integration suite.",
  "nextStep": "Review failures and attach test results.",
  "evidence": [{"label": "Implementation", "detail": "Concrete files and behavior changed."}]
}
```

Use `node --conditions=react-server --import tsx scripts/workforce.ts progress /path/to/progress.json`, or the existing remote helper with the `progress` command. PR stage requires an HTTPS github.com owner/repository/pull/number URL. The UI's Record progress form calls the same mutation. Updates use optimistic revision checks, retain evidence and append a Slack-capable activity event. This does not start a worker, extend its lease, change task status, approve work, create a PR or claim GitHub checks passed.

New engineering claims record planning. New service cases record planning; completed replies update implementing/review. Persistent eligibility steps record setup, implementing, verifying and review. Older tasks without structured stages remain explicitly unclassified; no title-based migration invents progress.

## Boundaries
This is an activity and workflow dashboard. GitHub webhooks/check statuses and an autonomous PR-producing engineering runner are not supplied by this feature. Existing queue questions can be answered here using the same authenticated, revision-checked workflow as `/workforce`. This dashboard does not change agent permissions.
