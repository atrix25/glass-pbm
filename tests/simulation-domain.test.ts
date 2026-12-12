import fixture from '../scenarios/simulation/v1.json';
import { describe, expect, it } from 'vitest';
import { adjudicate } from '@/lib/engine/adjudicate';
import { scenarios, claimContext, expectedClaim, verifyClaim, verifyJournal, hydrateContext, type Member, type Scenario } from '@/lib/simulation/domain';
import { validateAgentReply } from '@/lib/simulation/conversations';
const member:Member={number:1,name:'Fictional',employer:1,personCode:'01',oop:0,deductible:0,year:'2026',fills:[]};
const bankReceiptContracts:Partial<Record<Scenario,'routine'>>={
 late_employer_receipt:'routine',
 missing_employer_receipt:'routine',
 duplicate_employer_receipt:'routine',
};
describe('versioned simulation scenarios',()=>{
 for(const scenario of scenarios)it(`${scenario}: engine agrees with independent contract oracle`,()=>{
  const ctx=claimContext(new Date('2026-11-27T12:00:00Z'),member,scenario),expected=expectedClaim(ctx),out=adjudicate(ctx);
  expect(verifyClaim(out,expected)).toEqual([]);
  const fixtureId=bankReceiptContracts[scenario]??scenario;
  const label=fixture.cases.find(c=>c.id===fixtureId)?.expectation;
  expect(label,`Missing contract fixture for ${scenario}`).toBeDefined();
  expect({reject:expected.reject,allowedCents:expected.allowed,memberCents:expected.member,planCents:expected.plan}).toEqual(label);
  expect(Math.round((out.costShare?.appliedToDeductibleMicros??0)/10000)).toBe(expected.deductible);
 });
 it('detects a wrong price rather than repeating the engine result',()=>{const ctx=claimContext(new Date('2026-11-27T12:00:00Z'),member,'routine'),out=adjudicate(ctx);out.planPaidCents++;expect(verifyClaim(out,expectedClaim(ctx))).not.toEqual([]);});
 it('rehydrates persisted engine context and preserves its outcome',()=>{const ctx=claimContext(new Date('2026-11-27T12:00:00Z'),member,'early_refill');expect(adjudicate(hydrateContext(JSON.parse(JSON.stringify(ctx))))).toEqual(adjudicate(ctx));});
 it('resets annual accumulators at the plan boundary',()=>{const ctx=claimContext(new Date('2027-01-01T12:00:00Z'),{...member,oop:100000,deductible:100000},'routine');expect(expectedClaim(ctx).member).toBe(500);});
 it('rejects unbalanced journal entries',()=>{expect(verifyJournal({sourceId:'x',memo:'test',entries:[{account:'a',cents:100},{account:'b',cents:-99}]})).toBe(false);});
 it('withholds unsupported resolution, monetary amounts, dates and actions',()=>{const findings=validateAgentReply({message:'Your claim was paid on 2027-01-02 for $99.00.',factIds:['unknown'],action:'confirm'},[{id:'claim',text:'Claim rejected.'}],false,['explain']);expect(findings).toHaveLength(5);});
 it.each([
  'The claim rejection does not confirm whether the prescription was filled.',
  'I cannot confirm whether your claim was paid.',
  'We cannot confirm whether the medication is ready.',
 ])('allows explicit uncertainty: %s',message=>{
  expect(validateAgentReply({message,factIds:['claim'],action:'explain'},[{id:'claim',text:'Claim rejected.'}],false,['explain'])).toEqual([]);
 });
 it.each([
  'Your prescription was filled.',
  'The claim rejection does not confirm whether the prescription was filled. Your claim was paid.',
  'I cannot confirm whether the prescription was filled, but your claim was paid.',
  'I cannot confirm whether your claim was paid; your medication is ready.',
  'I cannot confirm whether your claim was paid\nYour prescription was filled.',
 ])('still withholds an unsupported assertion: %s',message=>{
  expect(validateAgentReply({message,factIds:['claim'],action:'explain'},[{id:'claim',text:'Claim rejected.'}],false,['explain'])).toContain('Unsupported access-resolution claim.');
 });
});
