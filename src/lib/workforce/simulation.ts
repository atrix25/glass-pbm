import { adjudicate, type AdjudicationContext } from '@/lib/engine/adjudicate';
import type { AdjudicationOutcome } from '@/lib/engine/types';
import { addDays } from './domain';
import { applyLifecycle, lifecycleDue, lifecycleMember, type LifecycleMember } from './lifecycle';

export type MemberState = LifecycleMember;
export type WorldEvent = {
  id: string; at: string; journey: string; kind: string; actor: string;
  detail: string; data: Record<string, unknown>;
};
export type Finding = { key: string; title: string; detail: string; journey: string };
export type SimulationResult = ReturnType<typeof simulateDay>;
const scenarios = ['routine', 'routine', 'eligibility', 'prior_auth', 'quantity_limit', 'refill_early', 'network', 'excluded', 'oop_limit', 'reversal', 'duplicate', 'routine', 'routine', 'routine', 'routine', 'routine'] as const;
const memberMessages: Record<string, string> = {
  enrollment_change: 'My coverage record changed and the prescription was rejected. Please check the effective date.',
  eligibility: 'My pharmacy says my coverage is not active, but I thought I enrolled. Can you check what is happening?',
  prior_auth: 'The pharmacy says my plan needs prior authorization. Has my prescriber sent the information?',
  quantity_limit: 'The pharmacy says this prescription is over my plan’s quantity limit. What can I do next?',
  refill_early: 'The refill was rejected as too soon. Can you tell me when it may be eligible and what I should do meanwhile?',
  network: 'The pharmacy says it is out of network. Can you help me find an in-network option?',
  excluded: 'The pharmacy says this medication is excluded from my benefit. Can you explain the next review step?',
};

/** Explicit fictional contract; no licensed drug data or actual member identities. */
export function syntheticContext(day: string, member: MemberState): AdjudicationContext {
  return {
    request: { dateOfService: new Date(`${day}T12:00:00Z`), cardholderId: member.id, personCode: '01', serviceProviderId: '9999999991', productServiceId: '99999000001', rxNumber: `rx-${member.id}`, fillNumber: 0, quantityDispensed: 30, daysSupply: 30, dawCode: '0', usualAndCustomaryCents: 5000, ingredientCostSubmittedCents: 2400 },
    member: { id: member.id, diagnosisCodes: [] },
    eligibility: { id: `elig-${member.id}`, effectiveDate: new Date(`${day.slice(0,4)}-01-01T00:00:00Z`), benefitPlanId: 'synthetic-standard' },
    plan: { id: 'synthetic-standard', name: 'Synthetic $5 generic plan', lineOfBusiness: 'Commercial', deductibleIndividual: 0, deductibleIntegratedWithMedical: false, rxOopLimitIndividual: 100000, federalOopLimitIndividual: 100000, dawPenaltyEnabled: false, specialtyChannelRestricted: false,
      costShareRules: [{ level: '1', channel: 'Retail', costShareType: 'Copay', copayCents: 500, accumulatesToRxOop: true, accumulatesToFederalOop: true }] },
    drug: { id: 'synthetic-generic', ndc11: '99999000001', name: 'FICTIONAL GENERIC TABLET', monyCode: 'Y', isBrandLabel: false, isSpecialty: false, nadacPerUnit: 1, packageSize: 1, unitOfMeasure: 'EA' },
    formularyEntry: { level: '1', requiresPA: false, requiresStep: false, hasQuantityLimit: false, diagnosisRestricted: false, mandatorySpecialty: false, notCovered: false, planExclusion: false, requiredDiagnosisCodes: [] },
    pharmacy: { id: 'synthetic-pharmacy', npi: '9999999991', name: 'Synthetic pharmacy', pharmacyType: 'Independent', isDesignatedSpecialty: false, is340B: false, inNetwork: true },
    contract: { id: 'synthetic-contract', model: 'PassThrough', retailMaxDaysSupply: 34, discountExclusions: [], rebateExclusions: [], rebateMemberShareThresholdBps: 5000, rebatePassThroughBps: 10000,
      rates: [{ channel: 'Retail', drugClass: 'Generic', dispensingFeeCents: 100, lesserOfArms: ['SUBMITTED', 'UANDC'], includeUandC: true }] },
    accumulators: { rxOopAccumulatedCents: member.oop, federalOopAccumulatedCents: member.oop, deductibleAccumulatedCents: 0 },
    priorFills: member.lastFill ? [{ drugId: 'synthetic-generic', dateOfService: new Date(`${member.lastFill}T12:00:00Z`), daysSupply: 30, quantityDispensed: 30 }] : [],
    approvedPAs: [],
  };
}

/** Expected prices are independently specified contract arithmetic, never an engine replay. */
export function verifyOutcome(out: AdjudicationOutcome, expectedCode: string | null, oop: number, allowedCents = 2500): string[] {
  const errors: string[] = [];
  if (expectedCode) {
    if (out.responseStatus !== 'R' || !out.rejectCodes.includes(expectedCode)) errors.push(`Expected rejection ${expectedCode}; got ${out.responseStatus}/${out.rejectCodes.join(',')}.`);
    if (out.planPaidCents !== 0 || out.patientPayCents !== 0) errors.push('Rejected claim created a payment.');
  } else {
    const patient = Math.min(500, Math.max(0, 100000 - oop));
    if (out.responseStatus !== 'P') errors.push(`Expected paid claim; got ${out.rejectCodes.join(',')}.`);
    if (out.totalAllowedCents !== allowedCents || out.totalBilledCents !== allowedCents) errors.push(`Expected ${allowedCents} cents allowed/billed from the independent prescription fixture.`);
    if (out.patientPayCents !== patient || out.planPaidCents !== allowedCents - patient) errors.push(`Expected patient ${patient} and plan ${allowedCents - patient} cents; got ${out.patientPayCents}/${out.planPaidCents}.`);
    if (out.patientPayCents + out.planPaidCents !== out.totalBilledCents) errors.push('Patient + plan does not reconcile to billed amount.');
  }
  return errors;
}

export function simulateDay(day: string, count: number, existing: MemberState[] = [], engine = adjudicate, version: 1 | 2 = 1) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day)) || new Date(day).toISOString().slice(0,10) !== day) throw Error('Invalid simulation day.');
  if (!Number.isInteger(count) || count < 16 || count > 1000) throw Error('Daily claim volume must be between 16 and 1,000.');
  const events: WorldEvent[] = [], findings: Finding[] = [], members: MemberState[] = [];
  const states = new Map(existing.map(m => [m.id, m]));
  const dayNumber = Math.floor(Date.parse(day) / 86400000);
  const summary = { day, submitted: 0, paid: 0, rejected: 0, retries: 0, calls: 0, resolvedCalls: 0, openCases: 0, reversals: 0, duplicatesSuppressed: 0, planPaidCents: 0, patientPayCents: 0, pharmacyPayableCents: 0, checks: 0, failures: 0, modelCalls: 0, inputTokens: 0, outputTokens: 0, scenarioVersion: version };
  const openCases: { journey: string; scenario: string; member: string; reason: string }[] = [];
  let sequence = 0;
  const emit = (journey: string, kind: string, actor: string, detail: string, data: Record<string, unknown> = {}) => {
    sequence++;
    // All events occur in the completed simulated date, ordered by causality.
    events.push({ id: `${day}:${sequence}`, at: new Date(Date.parse(`${day}T00:00:00Z`) + sequence * 1000).toISOString(), journey, kind, actor, detail, data });
  };
  const population = Math.max(3600, count * (version === 2 ? 100 : 30));
  const selected = new Set<string>();
  const due = version === 2 ? existing.filter(m => lifecycleDue(m, day) <= day)
    .sort((a, b) => lifecycleDue(a, day).localeCompare(lifecycleDue(b, day)) || a.id.localeCompare(b.id)) : [];
  let candidate = (dayNumber * count) % population;
  for (let i = 0; i < count; i++) {
    // Choose members due for a refill; early refills are explicit adverse scenarios.
    let state: MemberState | undefined;
    for (let tries = 0; tries < population; tries++) {
      const id = due.length ? due.shift()!.id : `synthetic-member-${String(candidate++ % population).padStart(4, '0')}`;
      if (selected.has(id)) continue;
      const prior = states.get(id);
      if (version === 2 ? !prior || lifecycleDue(prior, day) <= day : !prior?.lastFill || prior.lastFill <= addDays(day, -30)) {
        state = { ...(prior ?? { id, oop: 0 }), planYear: day.slice(0,4), oop: prior?.planYear === day.slice(0,4) ? prior.oop : 0 };
        if (version === 2) state = lifecycleMember(state, day);
        selected.add(id); break;
      }
    }
    if (!state) throw Error('No members due for a refill; reduce volume or expand the synthetic population.');
    let scenario: string = version === 2 && states.has(state.id) ? 'routine' : scenarios[(i + dayNumber) % scenarios.length];
    const journey = `${day}:${state.id}`, ctx = syntheticContext(day, state);
    let expected: string | null = null, allowedCents = 2500;
    // Adverse scenarios retain their explicit v1 fixture. Ordinary fills exercise
    // persistent prescription and enrollment state, not fabricated refill history.
    if (version === 2 && scenario === 'routine' && state.lifecycle) {
      const facts = applyLifecycle(ctx, state as MemberState & { lifecycle: NonNullable<MemberState['lifecycle']> }, day);
      allowedCents = facts.allowedCents;
      emit(journey, 'lifecycle_source', 'Versioned fictional sponsor and prescription inputs', 'Recorded household, enrollment and prescription source for this claim.', { ...state.lifecycle, coverageActive: facts.coverage.active, effectiveDay: facts.coverage.effectiveDay, drugId: facts.drug, daysSupply: facts.supply });
      if (state.lastFill && state.lifecycle.lastDrug === facts.drug) {
        const exhaustedDay = addDays(state.lastFill, state.lifecycle.lastDaysSupply ?? 30);
        if (day > exhaustedDay) emit(journey, 'fill_gap', 'Synthetic refill scheduler', 'No successful fill is recorded after the previous supply ended; consumption and clinical adherence are unknown.', { priorFillEvent: state.lifecycle.previousFillEvent ?? null, lastFill: state.lastFill, expectedRefillDay: exhaustedDay, gapDays: Math.floor((Date.parse(day) - Date.parse(exhaustedDay)) / 86400000) });
      }
      if (facts.drug === 'synthetic-specialty' && state.lifecycle.lastDrug !== facts.drug) emit(journey, 'specialty_start', 'Synthetic prescription fixture', 'Submitted a fictional specialty prescription at a designated pharmacy; this is not a clinical approval.', { sourceDay: state.lifecycle.specialtyStart, drugId: facts.drug });
      if (!facts.coverage.active) { scenario = 'enrollment_change'; expected = facts.coverage.rejectCode ?? '67'; }
    }
    if (scenario === 'eligibility') { ctx.eligibility!.effectiveDate = new Date(`${addDays(day, 1)}T00:00:00Z`); expected = '67'; }
    if (scenario === 'prior_auth') { ctx.formularyEntry!.requiresPA = true; expected = '75'; }
    if (scenario === 'quantity_limit') { Object.assign(ctx.formularyEntry!, { hasQuantityLimit: true, qlQuantity: 15, qlDays: 30, qlUnit: 'EA', qlBasis: 'dispensing-unit' }); expected = '76'; }
    if (scenario === 'refill_early') { ctx.priorFills = [{ drugId: ctx.drug.id, dateOfService: new Date(`${addDays(day, -5)}T12:00:00Z`), daysSupply: 30, quantityDispensed: 30 }]; expected = '79'; }
    if (scenario === 'network') { ctx.pharmacy.inNetwork = false; expected = '40'; }
    if (scenario === 'excluded') { ctx.formularyEntry!.planExclusion = true; expected = '70'; }
    // Boundary fixture is local to this journey, not a fabricated historical payment.
    if (scenario === 'oop_limit') { ctx.accumulators.rxOopAccumulatedCents = 99800; ctx.accumulators.federalOopAccumulatedCents = 99800; }
    const startingOop = ctx.accumulators.rxOopAccumulatedCents;
    emit(journey, 'claim_received', 'Synthetic pharmacy', `Submitted ${scenario} scenario for ${state.id}.`, { scenario, memberId: state.id, rxNumber: ctx.request.rxNumber, expectedReject: expected, fixtureOopCents: startingOop, ...(version === 2 ? { sourceVersion: 2, daysSupply: ctx.request.daysSupply, drugId: ctx.drug.id, previousJourney: state.lifecycle?.previousJourney ?? null, previousClaimEvent: state.lifecycle?.previousClaimEvent ?? null, previousFillEvent: state.lifecycle?.previousFillEvent ?? null, pendingCases: state.lifecycle?.pendingCases ?? [], householdId: state.lifecycle?.householdId } : {}) });
    let out = engine(ctx), outcomeVerified = false;
    const check = (result: AdjudicationOutcome, code: string | null) => {
      summary.checks++;
      const errors = verifyOutcome(result, code, startingOop, allowedCents);
      outcomeVerified = errors.length === 0;
      for (const detail of errors) findings.push({ key: `${scenario}:${detail.split(';')[0]}`, title: `Adjudication mismatch: ${scenario}`, detail, journey });
      emit(journey, 'claim_adjudicated', 'Glass adjudication engine', `${result.responseStatus === 'P' ? 'Paid' : 'Rejected'}${result.rejectCodes.length ? ` (${result.rejectCodes.join(', ')})` : ''}.`, { status: result.responseStatus, rejectCodes: result.rejectCodes, patientPayCents: result.patientPayCents, planPaidCents: result.planPaidCents, totalBilledCents: result.totalBilledCents, checksPassed: !errors.length });
    };
    summary.submitted++;
    check(out, expected);
    if (out.responseStatus === 'R') {
      summary.rejected++; summary.calls++;
      emit(journey, 'member_call', 'Scripted member actor', memberMessages[scenario] ?? 'My pharmacy could not fill my prescription. What happens next?', { claimEventId: events[events.length-1].id, scenario });
      if (scenario === 'eligibility' || scenario === 'network') {
        emit(journey, 'synthetic_resolution', 'Scripted operations actor', scenario === 'eligibility' ? 'Applied the scenario’s verified enrollment effective date to this isolated retry.' : 'Member selected the scenario’s in-network pharmacy.', { authority: 'Synthetic scenario fixture; no reference enrollment or network record changed.' });
        ctx.eligibility!.effectiveDate = new Date(`${day.slice(0,4)}-01-01T00:00:00Z`); ctx.pharmacy.inNetwork = true;
        out = engine(ctx); summary.retries++; check(out, null);
        if (out.responseStatus === 'P' && (version === 1 || outcomeVerified)) { summary.resolvedCalls++; emit(journey, 'member_followup', 'Scripted member actor', 'The pharmacy confirmed a paid retry. Synthetic access issue resolved.'); }
      }
      if (out.responseStatus === 'R' || (version === 2 && !outcomeVerified)) {
        const reason = version === 2 && !outcomeVerified ? 'Claim outcome failed independent checks; access remains unverified.' : out.rejectMessage ?? out.rejectCodes.join(',');
        openCases.push({ journey, scenario, member: state.id, reason });
        emit(journey, 'case_opened', 'Scenario router', 'Evidence package queued; no clinical decision or benefit override performed.', { scenario, status: 'open', ...(version === 2 ? { reason } : {}) });
      }
    }
    if (out.responseStatus === 'P' && (version === 1 || outcomeVerified)) {
      summary.paid++;
      const post = (sign: number) => {
        summary.planPaidCents += sign * out.planPaidCents;
        summary.patientPayCents += sign * out.patientPayCents;
        summary.pharmacyPayableCents += sign * out.pharmacyPaidCents;
        emit(journey, sign === 1 ? 'ledger_posted' : 'ledger_reversed', 'Synthetic financial ledger', 'Synthetic obligation recorded; no cash moved.', { planReceivableCents: sign * out.planPaidCents, memberPaidAtPharmacyCents: sign * out.patientPayCents, pharmacyPayableCents: sign * out.pharmacyPaidCents });
      };
      post(1);
      if (scenario === 'reversal') { summary.reversals++; post(-1); emit(journey, 'reversal_acknowledged', 'Scripted pharmacy actor', 'Prescription not picked up. Offset the original synthetic ledger posting; engine B2 transport is not exercised.'); }
      else {
        state.oop += out.patientPayCents; state.lastFill = day;
        if (version === 2 && state.lifecycle) {
          const fillEvent = events.filter(e => e.journey === journey && e.kind === 'claim_adjudicated').at(-1)!;
          const resolved = state.lifecycle.pendingCases.filter(c => c.scenario === 'enrollment_change' && c.drugId === ctx.drug.id);
          if (resolved.length) emit(journey, 'prior_case_outcome', 'Independent synthetic outcome check', 'Coverage now permits this prescription and its paid claim passed fixture checks. This outcome links the earlier coverage cases; their queued service conversations were not executed.', { priorCaseEvents: resolved.map(c => c.eventId), resolvedClaimEvent: fillEvent.id });
          state.lifecycle.lastDaysSupply = ctx.request.daysSupply; state.lifecycle.lastDrug = ctx.drug.id;
          state.lifecycle.previousFillEvent = fillEvent.id; state.lifecycle.pendingCases = state.lifecycle.pendingCases.filter(c => !resolved.includes(c));
        }
      }
      if (scenario === 'duplicate') { summary.duplicatesSuppressed++; emit(journey, 'duplicate_suppressed', 'Scenario receipt ledger', 'Repeated synthetic receipt ID recognized; no second financial posting. Actual switch/API deduplication is a separate integration test.'); }
    }
    if (version === 2 && state.lifecycle) {
      state.lifecycle.previousJourney = journey;
      state.lifecycle.previousClaimEvent = events.filter(e => e.journey === journey && e.kind === 'claim_adjudicated').at(-1)?.id;
      const unresolved = events.find(e => e.journey === journey && e.kind === 'case_opened');
      if (unresolved) state.lifecycle.pendingCases = [...state.lifecycle.pendingCases, { eventId: unresolved.id, scenario, drugId: ctx.drug.id }];
    }
    members.push(state); states.set(state.id, version === 1 ? { ...state, lastFill: day } : state);
  }
  summary.openCases = openCases.length;
  summary.checks++;
  // Pass-through contract identity, independently checked across reversals.
  if (summary.planPaidCents !== summary.pharmacyPayableCents) findings.push({ key: 'ledger-balance', title: 'Synthetic daily ledger does not balance', detail: JSON.stringify(summary), journey: day });
  summary.failures = findings.length;
  const openByScenario = new Map<string, number>();
  for (const open of openCases) openByScenario.set(open.scenario, (openByScenario.get(open.scenario) ?? 0) + 1);
  const leadingScenario = [...openByScenario].sort((a, b) => b[1] - a[1])[0]?.[0];
  const focus = leadingScenario
    ? `The batch includes open ${leadingScenario.replaceAll('_', ' ')} cases.`
    : 'Review access in the completed batch.';
  emit(day, 'account_question', 'Scripted account team',
    version === 1
      ? 'How many members had access problems, how many remain unresolved, and what is our net plan obligation?'
      : `For the ${day} New York synthetic batch, how many scripted contacts, paid-retry follow-ups and opened cases were recorded, and what was the net plan obligation after reversals? ${focus}`,
    { sourceJourneys: openCases.map(c => c.journey), expectedAnswer: { calls: summary.calls, resolvedCalls: summary.resolvedCalls, openCases: summary.openCases, planPaidCents: summary.planPaidCents } });
  if (openCases.length) {
    const source = openCases[dayNumber % openCases.length];
    emit(day, 'client_complaint', 'Synthetic employer benefits manager', `An employee reported that a prescription was rejected for ${source.scenario.replaceAll('_', ' ')}. Please investigate the affected synthetic claims, explain what is known, and tell us what update to expect.`, {
      sourceJourney: source.journey,
      scenario: source.scenario,
      complaintVersion: 1,
      scopeNote: 'One representative unresolved synthetic journey; affected population is not inferred from this single report.',
    });
  }
  return { summary, events, findings, members, openCases };
}
