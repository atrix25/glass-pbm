import type { AdjudicationContext } from '@/lib/engine/adjudicate';
import { addDays } from './domain';

export type Lifecycle = {
  version: 2; householdId: string; relationship: 'subscriber' | 'spouse' | 'dependent';
  introducedDay: string; coverageStart: string; coverageEnd?: string; reinstatementDay?: string;
  daysSupply: 30 | 90; gapDays: number; specialtyStart?: string;
  lastDaysSupply?: number; lastDrug?: string; previousJourney?: string; previousClaimEvent?: string;
  previousFillEvent?: string; pendingCases: { eventId: string; scenario: string; drugId: string }[];
};
export type LifecycleMember = { id: string; oop: number; lastFill?: string; planYear?: string; lifecycle?: Lifecycle };

function memberNumber(id: string) {
  const numeric = /synthetic-member-(\d+)$/.exec(id);
  if (numeric) return Number(numeric[1]);
  return [...id].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 0);
}
/** Profiles are fixed fictional inputs; upgrading never invents a prior fill. */
export function lifecycleMember(member: LifecycleMember, day: string): LifecycleMember & { lifecycle: Lifecycle } {
  if (member.lifecycle) return { ...member, lifecycle: { ...member.lifecycle, pendingCases: [...member.lifecycle.pendingCases] } };
  const n = memberNumber(member.id), delayed = n % 11 === 0, terminates = n % 13 === 0;
  return { ...member, lifecycle: {
    version: 2, householdId: `synthetic-household-${Math.floor(n / 3)}`,
    relationship: (['subscriber', 'spouse', 'dependent'] as const)[n % 3], introducedDay: day,
    coverageStart: delayed ? addDays(day, 3) : `${day.slice(0, 4)}-01-01`,
    ...(terminates ? { coverageEnd: addDays(day, 60), reinstatementDay: addDays(day, 67) } : {}),
    daysSupply: n % 3 === 0 ? 90 : 30, gapDays: n % 5 === 0 ? 7 : 0,
    ...(n % 7 === 0 ? { specialtyStart: addDays(day, 45) } : {}),
    ...(member.lastFill ? { lastDaysSupply: 30, lastDrug: 'synthetic-generic' } : {}), pendingCases: [],
  } };
}
export function lifecycleDrug(life: Lifecycle, day: string) {
  return life.specialtyStart && day >= life.specialtyStart ? 'synthetic-specialty' : 'synthetic-generic';
}
export function lifecycleDue(member: LifecycleMember, day: string) {
  if (!member.lastFill) return day;
  const life = member.lifecycle;
  if (!life) return addDays(member.lastFill, 30);
  if (life.specialtyStart && day >= life.specialtyStart && life.lastDrug !== 'synthetic-specialty') return life.specialtyStart;
  return addDays(member.lastFill, (life.lastDaysSupply ?? 30) + life.gapDays);
}
export function lifecycleCoverage(life: Lifecycle, day: string) {
  if (day < life.coverageStart) return { active: false, effectiveDay: life.coverageStart, rejectCode: '67' };
  if (life.coverageEnd && day >= life.coverageEnd && (!life.reinstatementDay || day < life.reinstatementDay)) {
    return { active: false, effectiveDay: life.coverageStart, terminationDay: addDays(life.coverageEnd, -1), rejectCode: '69' };
  }
  return { active: true, effectiveDay: life.reinstatementDay && day >= life.reinstatementDay ? life.reinstatementDay : life.coverageStart };
}
/** Apply a fictional prescription/coverage fixture to the real engine context. */
export function applyLifecycle(ctx: AdjudicationContext, member: LifecycleMember & { lifecycle: Lifecycle }, day: string) {
  const life = member.lifecycle, drug = lifecycleDrug(life, day), specialty = drug === 'synthetic-specialty';
  const supply = specialty ? 30 : life.daysSupply;
  ctx.request.daysSupply = supply; ctx.request.quantityDispensed = supply;
  ctx.request.ingredientCostSubmittedCents = supply === 90 ? 7200 : 2400;
  ctx.request.usualAndCustomaryCents = supply === 90 ? 10000 : 5000;
  ctx.drug.id = drug; ctx.drug.isSpecialty = specialty;
  ctx.drug.ndc11 = specialty ? '99999000002' : '99999000001';
  ctx.request.productServiceId = ctx.drug.ndc11;
  ctx.request.rxNumber = `rx-${member.id}-${specialty ? 'specialty' : 'maintenance'}`;
  ctx.drug.name = specialty ? 'FICTIONAL SPECIALTY MEDICINE' : ctx.drug.name;
  ctx.pharmacy.isDesignatedSpecialty = specialty;
  ctx.plan.costShareRules = (['Retail', 'Retail90', 'Specialty'] as const).map(channel => ({ ...ctx.plan.costShareRules[0], channel }));
  ctx.contract.rates = (['Retail', 'Retail90', 'Specialty'] as const).map(channel => ({ ...ctx.contract.rates[0], channel }));
  const coverage = lifecycleCoverage(life, day);
  ctx.eligibility!.effectiveDate = new Date(`${coverage.effectiveDay}T00:00:00Z`);
  ctx.eligibility!.terminationDate = 'terminationDay' in coverage ? new Date(`${coverage.terminationDay}T23:59:59Z`) : null;
  ctx.priorFills = member.lastFill && life.lastDrug === drug ? [{ drugId: drug, dateOfService: new Date(`${member.lastFill}T12:00:00Z`), daysSupply: life.lastDaysSupply ?? 30, quantityDispensed: life.lastDaysSupply ?? 30 }] : [];
  return { coverage, supply, drug, allowedCents: supply === 90 ? 7300 : 2500 };
}
