import { prisma } from '@/lib/db';
import type { PrismaClient } from '@/generated/prisma';
import { accountedCost, budgetDay, BudgetDenied, DAILY_LIMIT_MICROS, MODEL, PENDING_STATES, PRICE_VALID_BEFORE, PRICE_VERSION } from './policy';

// Namespace and clock injection are only used by isolated DB tests. Application
// entry points use the singleton below; no request may pick its own allowance.
export function createBudgetStore(db: PrismaClient, budgetId = 'glass', clock = () => new Date()) {
  async function reserve(agentId: string, reservedMicros: number) {
    if (!Number.isSafeInteger(reservedMicros) || reservedMicros <= 0 || reservedMicros > DAILY_LIMIT_MICROS) throw new BudgetDenied('Invalid cost reservation.');
    return db.$transaction(async tx => {
      // Updating the global row takes a transaction-scoped lock, serializing
      // reserve and settle across the app, worker and Gemma processes.
      const control = await tx.modelBudgetControl.update({where:{id:budgetId},data:{updatedAt:clock()}});
      const day = budgetDay(clock());
      if (control.haltedReason) throw new BudgetDenied(control.haltedReason);
      if (day < control.enabledFromDay) throw new BudgetDenied(`Paid calls resume ${control.enabledFromDay} at midnight New York time; earlier rollout-day usage was unmetered.`);
      if (day >= PRICE_VALID_BEFORE) throw new BudgetDenied('Model price review is due; paid calls are paused.');
      const daily = await tx.modelBudgetDay.upsert({where:{budgetId_day:{budgetId,day}},create:{id:`${budgetId}:${day}`,budgetId,day},update:{}});
      // Uncertain charges survive crashes, restarts AND midnight. Only explicit
      // usage reconciliation releases them; no automatic TTL or blind retry.
      const pending = await tx.modelBudgetReservation.aggregate({where:{budgetId,status:{in:PENDING_STATES}},_sum:{reservedMicros:true}});
      if (daily.accountedMicros + (pending._sum.reservedMicros ?? 0) + reservedMicros > DAILY_LIMIT_MICROS) throw new BudgetDenied('Shared $20/day model allowance is committed. Deterministic work continues; paid work can retry when allowance is available.');
      return tx.modelBudgetReservation.create({data:{budgetId,day,agentId:agentId.slice(0,120),model:MODEL,priceVersion:PRICE_VERSION,reservedMicros}});
    });
  }
  async function settle(id: string, inputTokens: number, outputTokens: number) {
    const cost = accountedCost(inputTokens, outputTokens);
    return db.$transaction(async tx => {
      await tx.modelBudgetControl.update({where:{id:budgetId},data:{updatedAt:clock()}});
      const row = await tx.modelBudgetReservation.findFirstOrThrow({where:{id,budgetId}});
      if (row.status === 'settled') return row; // duplicate settlement cannot credit twice
      const completedDay = budgetDay(clock());
      // Charge both dates for a call spanning midnight. Conservative, and keeps
      // completion-day spend covered by the carried reservation.
      for (const day of new Set([row.day, completedDay])) {
        await tx.modelBudgetDay.upsert({where:{budgetId_day:{budgetId,day}},create:{id:`${budgetId}:${day}`,budgetId,day,accountedMicros:cost},update:{accountedMicros:{increment:cost}}});
      }
      if (cost > row.reservedMicros) await tx.modelBudgetControl.update({where:{id:budgetId},data:{haltedReason:'Provider usage exceeded its reservation; operator reconciliation required.'}});
      return tx.modelBudgetReservation.update({where:{id},data:{status:'settled',inputTokens,outputTokens,accountedMicros:cost,settledAt:clock(),note:completedDay!==row.day?'Spans midnight; charged conservatively to both days.':null}});
    });
  }
  async function uncertain(id: string) {
    await db.modelBudgetReservation.updateMany({where:{id,budgetId,status:'pending'},data:{status:'uncertain',note:'Provider charge unknown; full reservation retained until reconciliation.'}});
  }
  async function snapshot() {
    const now = clock();
    const day = budgetDay(now);
    const recent = new Date(now.getTime() - 48 * 3600000);
    // One statement sees a consistent committed ledger without taking the writer's lock.
    // The left joins also retain a control with no activity yet.
    const rows = await db.$queryRaw<{
      enabledFromDay: string; haltedReason: string | null; dailyMicros: number | null;
      agentId: string | null; status: string | null; day: string | null; settledAt: Date | null;
      reservedMicros: number | null; accountedMicros: number | null;
    }[]>`
      SELECT c."enabledFromDay", c."haltedReason", d."accountedMicros" AS "dailyMicros",
             r."agentId", r."status", r."day", r."settledAt", r."reservedMicros", r."accountedMicros"
      FROM "ModelBudgetControl" c
      LEFT JOIN "ModelBudgetDay" d ON d."budgetId" = c."id" AND d."day" = ${day}
      LEFT JOIN "ModelBudgetReservation" r ON r."budgetId" = c."id" AND (
        r."status" = ANY(${PENDING_STATES}::text[])
        OR (r."status" = 'settled' AND (r."day" = ${day} OR r."settledAt" >= ${recent}))
      )
      WHERE c."id" = ${budgetId}
    `;
    const control = rows[0];
    if (!control) throw new BudgetDenied('Shared model allowance is unavailable.');
    const agents = new Map<string, {agentId:string;accountedMicros:number;reservedMicros:number;uncertainCalls:number}>();
    for (const row of rows) {
      if (row.agentId === null || row.status === null) continue;
      const pending = PENDING_STATES.includes(row.status);
      if (!pending && row.day !== day && (!row.settledAt || budgetDay(row.settledAt) !== day)) continue;
      const agent = agents.get(row.agentId) ?? {agentId:row.agentId,accountedMicros:0,reservedMicros:0,uncertainCalls:0};
      if (pending) {
        agent.reservedMicros += row.reservedMicros ?? 0;
        if (row.status === 'uncertain') agent.uncertainCalls++;
      } else {
        agent.accountedMicros += row.accountedMicros ?? 0;
      }
      agents.set(row.agentId, agent);
    }
    const reservedMicros = Array.from(agents.values()).reduce((sum,a)=>sum+a.reservedMicros,0);
    const accountedMicros = control.dailyMicros ?? 0;
    const pauseReason=control.haltedReason ?? (day<control.enabledFromDay ? `Paid calls resume ${control.enabledFromDay} at midnight New York time; rollout-day usage was unmetered.` : day>=PRICE_VALID_BEFORE?'Price review due.':null);
    return {day,timeZone:'America/New_York',limitMicros:DAILY_LIMIT_MICROS,accountedMicros,reservedMicros,remainingMicros:pauseReason?0:Math.max(0,DAILY_LIMIT_MICROS-accountedMicros-reservedMicros),pauseReason,priceVersion:PRICE_VERSION,agents:Array.from(agents.values())};
  }
  return {reserve,settle,uncertain,snapshot};
}
export const modelBudget = createBudgetStore(prisma);
