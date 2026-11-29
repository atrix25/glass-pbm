import { describe, expect, it } from 'vitest';
import { adjudicate } from '@/lib/engine/adjudicate';
import { addDays } from '@/lib/workforce/domain';
import { lifecycleMember, lifecycleDue, lifecycleCoverage, applyLifecycle } from '@/lib/workforce/lifecycle';
import { simulateDay, syntheticContext, type MemberState } from '@/lib/workforce/simulation';
import { serviceSource } from '@/lib/workforce/service-facts';

function member(id = 'synthetic-member-0001', day = '2026-12-01') {
  const m = lifecycleMember({ id, oop: 0, planYear: day.slice(0, 4) }, day);
  m.lifecycle.gapDays = 0;
  m.lifecycle.coverageStart = '2020-01-01';
  delete m.lifecycle.coverageEnd; delete m.lifecycle.reinstatementDay; delete m.lifecycle.specialtyStart;
  return m;
}
const run = (day: string, members: MemberState[]) => simulateDay(day, 16, members, adjudicate, 2);

describe('versioned persistent member lifecycle', () => {
  it('preserves household identity and upgrades old fills without inventing event history', () => {
    const a = lifecycleMember({ id: 'synthetic-member-0003', oop: 500, lastFill: '2026-12-01' }, '2026-12-10');
    const b = lifecycleMember({ id: 'synthetic-member-0004', oop: 0 }, '2026-12-11');
    expect(a.lifecycle.householdId).toBe(b.lifecycle.householdId);
    expect(a.lifecycle.relationship).toBe('subscriber'); expect(b.lifecycle.relationship).toBe('spouse');
    expect(a.lastFill).toBe('2026-12-01'); expect(a.lifecycle.lastDaysSupply).toBe(30);
    expect(a.lifecycle.previousFillEvent).toBeUndefined(); expect(b.lastFill).toBeUndefined();
    expect(a.oop).toBe(500); expect(b.oop).toBe(0);
  });
  it.each([30, 90] as const)('adjudicates %i-day supply and schedules the next fill across a year boundary', supply => {
    const m = member(); m.lifecycle.daysSupply = supply;
    const first = run('2026-12-01', [m]);
    const filled = first.members.find(x => x.id === m.id)!;
    expect(first.findings).toEqual([]);
    const claim = first.events.find(e => e.journey === `2026-12-01:${m.id}` && e.kind === 'claim_received')!;
    expect(claim.data.daysSupply).toBe(supply);
    const due = addDays('2026-12-01', supply);
    expect(lifecycleDue(filled, due)).toBe(due);
    expect(run(addDays(due, -1), [filled]).members.some(x => x.id === m.id)).toBe(false);
    const later = run(due, [filled]);
    const received = later.events.find(e => e.kind === 'claim_received' && e.data.memberId === m.id)!;
    expect(received.data.previousFillEvent).toBe(filled.lifecycle!.previousFillEvent);
    expect(later.members.find(x => x.id === m.id)!.lastFill).toBe(due);
    if (supply === 90) expect(later.members.find(x => x.id === m.id)!.oop).toBe(500);
  });
  it('counts elapsed UTC days through leap day and records a delayed-fill gap without alleging consumption', () => {
    const m = member('synthetic-member-0001', '2028-02-01');
    m.lastFill = '2028-02-01'; m.lifecycle.lastDaysSupply = 30; m.lifecycle.lastDrug = 'synthetic-generic'; m.lifecycle.gapDays = 7;
    expect(lifecycleDue(m, '2028-03-09')).toBe('2028-03-09');
    const out = run('2028-03-09', [m]);
    const gap = out.events.find(e => e.journey.endsWith(m.id) && e.kind === 'fill_gap')!;
    expect(gap.data.expectedRefillDay).toBe('2028-03-02'); expect(gap.data.gapDays).toBe(7);
    expect(gap.detail).toContain('unknown'); expect(out.findings).toEqual([]);
  });
  it('keeps a coverage rejection open until a later independently checked paid claim links the original case', () => {
    const m = member(); m.lifecycle.coverageStart = '2026-12-04';
    const first = run('2026-12-01', [m]);
    const rejected = first.members.find(x => x.id === m.id)!;
    expect(rejected.lastFill).toBeUndefined(); expect(rejected.oop).toBe(0);
    expect(rejected.lifecycle!.pendingCases).toHaveLength(1);
    const before = run('2026-12-03', [rejected]).members.find(x => x.id === m.id)!;
    expect(before.lastFill).toBeUndefined();
    const later = run('2026-12-04', [before]);
    const outcome = later.events.find(e => e.journey.endsWith(m.id) && e.kind === 'prior_case_outcome')!;
    expect(outcome.data.priorCaseEvents).toContain(rejected.lifecycle!.pendingCases[0].eventId);
    expect(later.members.find(x => x.id === m.id)!.lifecycle!.pendingCases).toEqual([]);
    expect(outcome.detail).toContain('were not executed');
    const source = serviceSource('2026-12-01', first.events, first.events.find(e => e.journey.endsWith(m.id) && e.kind === 'member_call')!.id, 2);
    expect(source.accessVerified).toBe(false); expect(source.facts.some(f => f.id === 'lifecycle-source')).toBe(true);
  });
  it('models termination and reinstatement as dated sponsor inputs, and starts specialty before a long refill is due', () => {
    const m = member(); m.lifecycle.coverageEnd = '2026-12-20'; m.lifecycle.reinstatementDay = '2026-12-27';
    expect(lifecycleCoverage(m.lifecycle, '2026-12-19').active).toBe(true);
    expect(lifecycleCoverage(m.lifecycle, '2026-12-20').active).toBe(false);
    expect(lifecycleCoverage(m.lifecycle, '2026-12-27').active).toBe(true);
    m.lastFill = '2026-12-01'; m.lifecycle.lastDaysSupply = 90; m.lifecycle.lastDrug = 'synthetic-generic'; m.lifecycle.specialtyStart = '2027-01-15';
    expect(lifecycleDue(m, '2027-01-15')).toBe('2027-01-15');
    const result = run('2027-01-15', [m]);
    expect(result.events.some(e => e.journey.endsWith(m.id) && e.kind === 'specialty_start')).toBe(true);
    const updated = result.members.find(x => x.id === m.id)!;
    expect(updated.lifecycle!.lastDrug).toBe('synthetic-specialty'); expect(updated.lifecycle!.lastDaysSupply).toBe(30);
    expect(result.findings).toEqual([]);
  });
  it('does not accept corrupt paid outcomes as fill history, and replays inputs without mutation', () => {
    const m = member(); const original = structuredClone(m);
    const faulty = simulateDay('2026-12-01', 16, [m], ctx => ({ ...adjudicate(ctx), patientPayCents: 1 }), 2);
    expect(faulty.members.find(x => x.id === m.id)!.lastFill).toBeUndefined();
    expect(m).toEqual(original);
    expect(run('2026-12-01', [m])).toEqual(run('2026-12-01', [m]));
  });
  it('does not report a corrupt eligibility or network retry as resolved access', () => {
    const result = simulateDay('2026-11-25', 64, [], ctx => {
      const out = adjudicate(ctx);
      return out.responseStatus === 'P' ? { ...out, patientPayCents: 1 } : out;
    }, 2);
    expect(result.summary.retries).toBeGreaterThan(0);
    expect(result.findings.length).toBeGreaterThan(0);
    expect(result.summary.resolvedCalls).toBe(0);
    expect(result.summary.calls).toBe(result.summary.resolvedCalls + result.summary.openCases);
    expect(result.openCases.filter(c => ['eligibility', 'network'].includes(c.scenario)).every(c => c.reason.includes('failed independent checks'))).toBe(true);
    expect(result.events.filter(e => e.kind === 'prior_case_outcome')).toEqual([]);
    expect(result.events.filter(e => e.kind === 'member_followup')).toEqual([]);
    expect(result.events.filter(e => e.kind === 'ledger_posted')).toEqual([]);
    expect(result.members.every(m => m.lastFill === undefined)).toBe(true);
  });
  it('uses termination rejection 69 and refuses an unexpectedly paid coverage response', () => {
    const m = member(); m.lifecycle.coverageEnd = '2026-12-20'; m.lifecycle.reinstatementDay = '2026-12-27';
    const rejected = run('2026-12-20', [m]);
    expect(rejected.events.find(e => e.journey.endsWith(m.id) && e.kind === 'claim_adjudicated')!.data.rejectCodes).toContain('69');
    const next = rejected.members.find(x => x.id === m.id)!;
    expect(run('2026-12-27', [next]).members.find(x => x.id === m.id)!.lastFill).toBe('2026-12-27');
    const bad = simulateDay('2026-12-20', 16, [m], ctx => adjudicate({ ...ctx, eligibility: { ...ctx.eligibility!, effectiveDate: new Date('2020-01-01'), terminationDate: null } }), 2);
    expect(bad.members.find(x => x.id === m.id)!.lastFill).toBeUndefined();
    expect(bad.events.some(e => e.journey.endsWith(m.id) && e.kind === 'ledger_posted')).toBe(false);
  });
  it('replays a multi-month population across year end with unique members and valid links', () => {
    function world() {
      const members = new Map<string, MemberState>(); const eventIds = new Set<string>();
      for (let n = 0; n < 100; n++) {
        const day = addDays('2026-12-01', n), result = run(day, [...members.values()]);
        expect(result.findings, day).toEqual([]); expect(new Set(result.members.map(m => m.id)).size).toBe(16);
        for (const e of result.events) {
          if (e.kind === 'claim_received' && e.data.previousClaimEvent) expect(eventIds.has(String(e.data.previousClaimEvent))).toBe(true);
          eventIds.add(e.id);
        }
        for (const m of result.members) members.set(m.id, m);
      }
      return [...members.values()];
    }
    expect(world()).toEqual(world());
  });
  it('keeps old fixed adverse fixtures separate and reversed fills do not advance persistent history', () => {
    const result = simulateDay('2026-11-25', 64, [], adjudicate, 2);
    for (const e of result.events.filter(e => e.kind === 'claim_received' && e.data.scenario === 'reversal')) {
      expect(result.members.find(m => m.id === e.data.memberId)!.lastFill).toBeUndefined();
    }
    const call = result.events.find(e => e.kind === 'member_call' && e.data.scenario === 'refill_early')!;
    expect(serviceSource('2026-11-25', result.events, call.id, 2).eligibleDay).toBe('2026-12-13');
    expect(simulateDay('2026-11-25', 64).summary.scenarioVersion).toBe(1);
    const ctx = syntheticContext('2026-12-01', member());
    applyLifecycle(ctx, member(), '2026-12-01'); expect(ctx.request.daysSupply).toBe(30);
  });
});
