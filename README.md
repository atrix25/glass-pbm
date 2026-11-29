# Glass

Glass is a **Caremark small-employer offering concept** with an illustrative commercial model and a separate working Wisconsin/Navitus reference book. See [offering scope and assumptions](docs/caremark-offering.md).

## Architecture (foundation)

- **Postgres** book (not SQLite-on-volume)
- **Stateless Fly app** (≥2 machines) + **worker** for replay / NPS / rollups
- **Session or Basic auth**, durable copy overrides + harness results in DB
- Ops: [docs/ops-runbook.md](docs/ops-runbook.md) · Cutover: [docs/cutover.md](docs/cutover.md) · Growth: [docs/data-growth.md](docs/data-growth.md)

## Local

```bash
brew services start postgresql@16   # or: docker compose up -d postgres
cp .env.example .env                # DATABASE_URL=postgresql://…
npm install
npm run db:generate && npm run db:push
# Optional import from existing SQLite book:
npm run db:import
npm run dev
# Separate terminal:
npm run worker
```

## Scripts

| Script | Purpose |
|--------|---------|
| `npm run worker` | Job worker |
| `npm run db:import` | SQLite → Postgres import |
| `npm run harness:publish` | Push `tests/results.json` into `HarnessResult` |
| `npm run deploy` | `fly deploy` + health wait |

## Slack Agent Desk

The first Slack adapter is described in [docs/slack-workforce-v1.md](docs/slack-workforce-v1.md).
It supports DMs and app mentions, routes general requests to Glass team
assistants, and exposes the existing PBM agents with message prefixes such as
`pbm:`, `pa:`, `appeal:`, `eligibility:`, `integrity:`, `plan:`, and
`member: <member-id> | <question>`.
The Slack app manifest is in [slack/manifest.yml](slack/manifest.yml). Install
the app only after the endpoint is deployed, then set `SLACK_SIGNING_SECRET`,
`SLACK_BOT_TOKEN`, `SLACK_ALLOWED_USER_IDS`, `SLACK_ALLOWED_CHANNEL_IDS`, and
`SLACK_PBM_ALLOWED_USER_IDS` as deployment secrets. Team assistants also need
`OPENAI_API_KEY` configured. The app subscribes only to direct messages and
app mentions; mentions outside the configured channel allow-list are ignored.

## Member-service evaluation

Run `npm run service:eval` for the unpaid ten-case regression suite. Use
`-- --mode live --case <id>` for an optional budgeted sample, or `-- --persist`
to publish results and linked QA failures. See [evaluation commands and limits](docs/member-service-evaluation.md).

## Continuous synthetic operations

Open `/simulation` for the connected claim, conversation, PA, settlement and rebate
world. See [setup, controls, verification and boundaries](docs/continuous-simulation.md).
Use `npm run simulation:eval` for the 32-case contract fixture suite.

## Engineering runner

Run `npm run compound -- report` for a read-only preflight against the live
workforce queue. The [engineering runner guide](docs/compound-engineering-runner.md)
covers isolated worktrees, lease renewal, verification, review receipts and draft
PRs. Run `npm run compound:test` for its isolated lifecycle tests.
