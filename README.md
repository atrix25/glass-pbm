# Glass

Transparent PBM proof of concept (Wisconsin ETF / Navitus ETG0013), evolving into a **single-tenant production** deploy.

## Architecture (foundation)

- **Postgres** book (not SQLite-on-volume)
- **Stateless Fly app** (≥2 machines) + **worker** for replay / NPS / rollups
- **Session or Basic auth**, durable copy overrides + harness results in DB
- Ops: [docs/ops-runbook.md](docs/ops-runbook.md) · Cutover: [docs/cutover.md](docs/cutover.md) · Growth: [docs/data-growth.md](docs/data-growth.md)

## Local

For fictional claims without Postgres, run `npm install` and `npm run dev`, then open [the sandbox](http://localhost:3000/sandbox). It uses the 2026 IYC rules with fictional products, prices and coverage. Only the latest paid fill can be reversed. Refresh to clear all history.

For the full database-backed app:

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
