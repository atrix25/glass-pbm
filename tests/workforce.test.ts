import { describe, expect, it } from 'vitest';
import { adjudicate } from '@/lib/engine/adjudicate';
import { simulateDay, syntheticContext, verifyOutcome, type MemberState } from '@/lib/workforce/simulation';
import { nextSimulationDay, dateInNewYork, addDays, updateInput, validateTransition } from '@/lib/workforce/domain';

describe('connected synthetic operations', () => {
  it('reconciles real engine output against independent contract expectations', () => {
    const result = simulateDay('2026-11-25', 120);
    expect(result.findings).toEqual([]);
    expect(result.summary.calls).toBeGreaterThan(0);
    expect(result.summary.openCases).toBeGreaterThan(0);
    expect(result.summary.resolvedCalls + result.summary.openCases).toBe(result.summary.calls);
    expect(result.summary.planPaidCents).toBe(result.summary.pharmacyPayableCents);
    expect(result.events.some(e=>e.kind==='account_question')).toBe(true);
    const complaint=result.events.find(e=>e.kind==='client_complaint');
    expect(complaint).toBeDefined();
    expect(result.openCases.some(c=>c.journey===complaint?.data.sourceJourney)).toBe(true);
    expect(complaint?.detail).toContain('investigate');
    expect(complaint?.detail).not.toContain('synthetic-member-');
    expect(result.events.filter(e=>e.kind==='member_call').every(e=>e.detail!=='My pharmacy could not fill my prescription. What happens next?')).toBe(true);
    for (const call of result.events.filter(e=>e.kind==='member_call')) {
      expect(result.events.find(e=>e.id===call.data.claimEventId)?.journey).toBe(call.journey);
      expect(result.events.findIndex(e=>e.id===call.data.claimEventId)).toBeLessThan(result.events.indexOf(call));
    }
  });
  it('replays the same world and date identically, with no wall-clock randomness', () => {
    expect(simulateDay('2026-11-25', 64)).toEqual(simulateDay('2026-11-25', 64));
  });
  it('catches a real pricing mutation independently of the engine', () => {
    const result = simulateDay('2026-11-25', 32, [], ctx => {
      const out = adjudicate(ctx);
      return out.responseStatus === 'P' ? { ...out, patientPayCents: out.patientPayCents + 1 } : out;
    });
    expect(result.findings.some(f=>f.detail.includes('Expected patient'))).toBe(true);
    expect(result.summary.failures).toBeGreaterThan(0);
  });
  it('distinguishes expected adverse scenarios from discovered defects', () => {
    const result = simulateDay('2026-11-25', 32);
    expect(result.summary.rejected).toBeGreaterThan(0);
    expect(result.summary.failures).toBe(0);
    expect(result.openCases.some(x=>x.scenario==='prior_auth')).toBe(true);
  });
  it('nets reversals to zero and posts duplicates only once', () => {
    const {events,summary} = simulateDay('2026-11-25', 32);
    for (const receipt of events.filter(e=>e.data.scenario==='reversal' && e.kind==='claim_received')) {
      const rows = events.filter(e=>e.journey===receipt.journey && e.kind.startsWith('ledger_'));
      expect(rows.reduce((s,e)=>s+Number(e.data.pharmacyPayableCents),0)).toBe(0);
    }
    expect(summary.duplicatesSuppressed).toBe(2);
    for (const duplicate of events.filter(e=>e.kind==='duplicate_suppressed')) expect(events.filter(e=>e.journey===duplicate.journey && e.kind==='ledger_posted')).toHaveLength(1);
  });
  it('carries member state over many daily runs and resets annual accumulators', () => {
    const world = new Map<string,MemberState>();
    for (let day=0;day<40;day++) {
      const result = simulateDay(addDays('2026-12-01',day),120,[...world.values()]);
      expect(result.findings, result.summary.day).toEqual([]);
      for (const member of result.members) world.set(member.id,member);
    }
    expect([...world.values()].some(m=>m.planYear==='2027')).toBe(true);
    expect([...world.values()].some(m=>m.oop>0)).toBe(true);
  });
  it('independent verifier detects both rejected payments and invalid paid outcomes', () => {
    const out=adjudicate(syntheticContext('2026-11-25',{id:'test',oop:0}));
    expect(verifyOutcome(out,null,0)).toEqual([]);
    expect(verifyOutcome(out,'75',0).length).toBeGreaterThan(0);
  });
  it('rejects invalid dates and uncontrolled event volumes', () => {
    expect(()=>simulateDay('2026-02-30',32)).toThrow();
    expect(()=>simulateDay('2026-11-25',1001)).toThrow();
  });
});

describe('daily scheduling and accountable work', () => {
  it('only schedules completed New York dates, including daylight saving boundaries', () => {
    expect(dateInNewYork(new Date('2026-11-27T02:00:00Z'))).toBe('2026-11-26');
    expect(nextSimulationDay(null,new Date('2026-11-27T02:00:00Z'))).toBe('2026-11-25');
    expect(nextSimulationDay('2026-11-25',new Date('2026-11-27T02:00:00Z'))).toBeNull();
    expect(nextSimulationDay('2026-11-24',new Date('2026-11-27T02:00:00Z'))).toBe('2026-11-25');
    expect(nextSimulationDay('2026-03-07',new Date('2026-03-09T05:00:00Z'))).toBe('2026-03-08');
  });
  it('requires evidence, preserves question gates, and prevents skipping work states', () => {
    const update=(status:string, extra:object={})=>updateInput.parse({ id:'task',revision:0,status,message:'progress',...extra });
    expect(()=>validateTransition('queued',update('done'))).toThrow();
    expect(()=>validateTransition('in_progress',update('done'))).toThrow(/evidence/i);
    expect(()=>validateTransition('in_progress',update('needs_input'))).toThrow(/question/i);
    expect(()=>validateTransition('needs_input',update('queued'))).toThrow(/answer/i);
    expect(()=>validateTransition('needs_input',update('queued',{answer:'Use synthetic data only.'}))).not.toThrow();
    expect(()=>validateTransition('in_progress',update('review',{evidence:[{label:'Regression',detail:'Independent fixture passed.'}]}))).not.toThrow();
  });
});
