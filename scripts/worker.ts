import { startSimulationLoops } from '../src/lib/simulation/worker';
import { runServiceTurn, runServiceFollowup } from '../src/lib/workforce/service-runtime';
import { advanceEligibilityJourney } from '../src/lib/workforce/journey';
import { deliverWorkforceActivity } from '../src/lib/workforce/notifications';
import { workforceScope } from '../src/lib/workforce/scope';
/**
 * Background worker: claims Postgres jobs with SKIP LOCKED and runs them.
 *
 *   npx tsx scripts/worker.ts
 *
 * On Fly this is the `worker` process group in fly.toml.
 */

import {analyze as analyzeBenefitChange} from "../src/lib/benefit-changes/store";
import { randomBytes } from "node:crypto";
import { prisma } from "../src/lib/db";
import {
  claimNextJob,
  DeferredJobError,
  deferJob,
  renewJobLease,
  completeJob,
  failJob,
  setJobProgress,
} from "../src/lib/jobs";
import {validateGemma} from "../src/lib/gemma/validate";
import { runSavings } from "../src/lib/savings/run";
import type { Goals } from "../src/lib/savings/types";
import { replay } from "../src/lib/engine/replay";
import { getCurrentReading, saveSnapshot } from "../src/lib/queries/nps";
import { resolveClock } from "../src/lib/clock";
import { refreshBookDayRollups } from "../src/lib/rollups";
import { processSlackEvent } from "../src/lib/slack/process-event";
import { scheduleWorkforceDay, runWorkforceDay, recordWorkforceFailure } from "../src/lib/workforce/store";
import { answerDailyAccountQuestion, applyClientDisagreement } from "../src/lib/workforce/brief";

const WORKER_ID = process.env.FLY_MACHINE_ID ?? `worker-${randomBytes(4).toString("hex")}`;
const POLL_MS = Number(process.env.WORKER_POLL_MS ?? 2000);

async function handleJob(type: string, payload: Record<string, unknown>, jobId: string) {
  switch (type) {
    case 'workforce-service': {
      if(typeof payload.sessionId!=='string'||!Number.isInteger(payload.turn))throw Error('Invalid service job.');
      return runServiceTurn(payload.sessionId,payload.turn as number);
    }
    case 'workforce-service-followup': {
      if(typeof payload.sessionId!=='string')throw Error('Invalid service follow-up.');
      return runServiceFollowup(payload.sessionId);
    }
    case 'workforce-journey': {
      if(typeof payload.journeyId!=='string'||!Number.isInteger(payload.revision))throw Error('Invalid journey job.');
      return advanceEligibilityJourney(payload.journeyId,payload.revision as number);
    }
    case 'workforce-brief': {
      if (typeof payload.day !== 'string' || (payload.itemId !== undefined && typeof payload.itemId !== 'string')) {
        throw Error('Invalid account brief job.');
      }
      if (payload.disagreementReviewRevision !== undefined) {
        if (typeof payload.itemId !== 'string' || typeof payload.disagreementReviewRevision !== 'number' ||
          !Number.isSafeInteger(payload.disagreementReviewRevision) || payload.disagreementReviewRevision < 1) {
          throw Error('Invalid client disagreement job.');
        }
        return applyClientDisagreement(payload.day, payload.itemId, payload.disagreementReviewRevision);
      }
      return answerDailyAccountQuestion(payload.day, payload.itemId);
    }
    case "workforce-day": {
      if (typeof payload.day !== 'string' || typeof payload.scope !== 'string') throw Error('Invalid workforce job.');
      try { return await runWorkforceDay(payload.day, payload.scope); }
      catch (error) {
        await recordWorkforceFailure(payload.day, error instanceof Error ? error.message : String(error));
        throw error;
      }
    }
    case "slack_message": {
      if (typeof payload.eventId !== "string") throw new Error("Slack job is missing eventId");
      return processSlackEvent(payload.eventId);
    }
    case "benefit-impact": return analyzeBenefitChange(payload as Parameters<typeof analyzeBenefitChange>[0]);
    case "gemma-validate": return validateGemma(payload as Parameters<typeof validateGemma>[0]);
    case "savings-v1": {
      return runSavings(payload as {cutoff:string;goals:Goals},jobId);
    }
    case "replay": {
      await setJobProgress(jobId, 0.05);
      const result = await replay((payload.override as object) ?? {}, {
        asOf: typeof payload.asOf === "string" ? new Date(payload.asOf) : undefined,
        maxDiffs: typeof payload.maxDiffs === "number" ? payload.maxDiffs : 200,
        nps: payload.nps !== false,
        sampleRate: typeof payload.sampleRate === "number" ? payload.sampleRate : undefined,
      });
      await setJobProgress(jobId, 1);
      return result;
    }
    case "nps_snapshot": {
      const clock = resolveClock(
        typeof payload.clockIso === "string" ? payload.clockIso : undefined,
      );
      const reading = await getCurrentReading(clock);
      const id = await saveSnapshot({
        label: String(payload.label ?? "Scheduled snapshot"),
        note: typeof payload.note === "string" ? payload.note : null,
        clock,
        reading,
      });
      return {
        id,
        npsCensus: reading.census.nps,
        npsSurveyed: reading.surveyed.nps,
      };
    }
    case "rollup_refresh": {
      const stats = await refreshBookDayRollups(
        typeof payload.fromIso === "string" ? new Date(payload.fromIso) : undefined,
        typeof payload.toIso === "string" ? new Date(payload.toIso) : undefined,
      );
      return stats;
    }
    default:
      throw new Error(`Unknown job type: ${type}`);
  }
}

async function tick() {
  const job = await claimNextJob(WORKER_ID);
  if (!job) return false;
  console.log(`[worker ${WORKER_ID}] claimed ${job.id} (${job.type})`);
  const heartbeat=setInterval(()=>{void renewJobLease(job.id,WORKER_ID).catch(()=>{});},30000);
  try {
    const payload = JSON.parse(job.payload || "{}") as Record<string, unknown>;
    const result = await handleJob(job.type, payload, job.id);
    await completeJob(job.id, (result as Record<string, unknown>) ?? {},WORKER_ID);
    console.log(`[worker ${WORKER_ID}] completed ${job.id}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof DeferredJobError) {
      await deferJob(job.id, message, err.availableAt, WORKER_ID);
      console.log(`[worker ${WORKER_ID}] deferred ${job.id} until ${err.availableAt.toISOString()}`);
    } else {
      console.error(`[worker ${WORKER_ID}] failed ${job.id}:`, message);
      await failJob(job.id, message,WORKER_ID);
    }
  } finally {clearInterval(heartbeat)}
  return true;
}

async function main() {
  console.log(`[worker ${WORKER_ID}] starting`);
  // Touch DB so a bad DATABASE_URL fails fast.
  await prisma.$queryRaw`SELECT 1`;
  startSimulationLoops();
  let nextWorkforceTick = 0;
  for (;;) {
    try {
      if (Date.now() >= nextWorkforceTick) {
        nextWorkforceTick = Date.now() + 60_000;
        // Scheduling failures must not interrupt Slack or other operational jobs.
        try { await scheduleWorkforceDay(); }
        catch (error) { console.error('[workforce] scheduler failed', error instanceof Error ? error.message : String(error)); }
      }
      try { await deliverWorkforceActivity(workforceScope()); }
      catch(error) { console.error("[workforce] notification delivery failed",error instanceof Error?error.message:String(error)); }
      const worked = await tick();
      if (!worked) await new Promise((r) => setTimeout(r, POLL_MS));
    } catch (err) {
      console.error(`[worker ${WORKER_ID}] tick error`, err);
      await new Promise((r) => setTimeout(r, POLL_MS * 2));
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
