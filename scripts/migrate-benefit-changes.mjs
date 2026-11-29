import './migrate-gemma.mjs';
import pg from 'pg';
import fs from 'node:fs';
const c=new pg.Client({connectionString:process.env.DATABASE_URL_DIRECT??process.env.DATABASE_URL??'postgresql://localhost:5432/glass'});
await c.connect();
try {
  await c.query('BEGIN');
  await c.query('SELECT pg_advisory_xact_lock(876241014)');
  await c.query('CREATE TABLE IF NOT EXISTS "GlassMigration" ("id" TEXT PRIMARY KEY,"appliedAt" TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)');
  const migrations = [
    '20261012_benefit_changes',
    '20261022_sapphire_onboarding',
    '20261022_plan_studio',
    '20261126_slack_workforce',
    '20261127_workforce',
    '20261128_model_budget',
    '20261129_workforce_slack_journeys',
    '20261130_workforce_service_agent',
    '20261201_workforce_stages',
    '20261202_continuous_simulation',
  ];
  for (const id of migrations) {
    if ((await c.query('SELECT id FROM "GlassMigration" WHERE id=$1', [id])).rowCount) continue;
    await c.query(fs.readFileSync(new URL(`../prisma/migrations/${id}/migration.sql`, import.meta.url), 'utf8'));
    await c.query('INSERT INTO "GlassMigration" (id) VALUES ($1)', [id]);
  }
  await c.query('COMMIT');
  console.log('Additive migrations ready.');
} catch (e) {
  await c.query('ROLLBACK');
  throw e;
} finally {
  await c.end();
}
