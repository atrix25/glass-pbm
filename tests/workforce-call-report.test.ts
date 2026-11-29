import {describe,it,expect,vi,beforeEach} from 'vitest';
import {simulateDay} from '@/lib/workforce/simulation';
import {batchContacts,journeyContact,callScorecard,type JourneyReportSource} from '@/lib/workforce/call-report';
const db=vi.hoisted(()=>({workforceServiceSession:{findMany:vi.fn().mockResolvedValue([])},workforceDay:{findUnique:vi.fn(),findFirst:vi.fn()},workforceJourney:{findMany:vi.fn(),findFirst:vi.fn()}}));
vi.mock('@/lib/db',()=>({prisma:db}));
import {callReportCommand,latestContacts} from '@/lib/workforce/calls';
const day='2026-11-25';
function fixture():JourneyReportSource{return {itemId:'item1',day,stage:'verified',verification:'{"passed":true}',enrollment:{version:1,oopCents:500,effectiveDay:'2026-01-01'},serviceCase:{status:'resolved',transcript:'[{"actor":"Scripted member","text":"Help"}]',resolvedClaimId:'retry'},claims:[{id:'initial',attempt:0,outcome:JSON.stringify({responseStatus:'R',rejectCodes:['67']}),entries:[]},{id:'retry',attempt:1,outcome:JSON.stringify({responseStatus:'P',patientPayCents:500,planPaidCents:2000,totalAllowedCents:2500}),entries:[{account:'sponsor_receivable',amountCents:2000},{account:'pharmacy_payable',amountCents:-2000}]}]};}
describe('synthetic contact evidence scorecard',()=>{
 it('accounts for every recorded reason without counting claims or account questions as calls',()=>{
  const sim=simulateDay(day,32),rows=batchContacts(day,sim.events);
  expect(rows).toHaveLength(12);expect(new Set(rows.map(c=>c.reason)).size).toBe(6);
  expect(rows.filter(c=>c.outcome==='verified resolved')).toHaveLength(4);
  expect(rows.filter(c=>c.outcome==='open')).toHaveLength(8);
  expect(rows.reduce((n,c)=>n+c.retries,0)).toBe(4);
  const report=callScorecard(day,rows);expect(report).toContain('33.3% (4/12)');expect(report).toContain('not an LLM service-agent score');expect(report).toContain('first-contact resolution are not measured');
 });
 it('does not credit a paid response or scripted closure when independent checks fail or are missing',()=>{
  const sim=simulateDay(day,16);
  const paid=sim.events.find(e=>e.kind==='member_followup')!;
  const retry=sim.events.filter(e=>e.journey===paid.journey&&e.kind==='claim_adjudicated').at(-1)!;
  retry.data.checksPassed=false;
  expect(batchContacts(day,sim.events).find(c=>c.evidence[0].includes(paid.journey))?.outcome).toBe('unverified');
  delete retry.data.checksPassed;
  expect(batchContacts(day,sim.events).find(c=>c.evidence[0].includes(paid.journey))?.outcome).toBe('unverified');
 });
 it('requires corroborating persisted outcomes and does not count unstarted journeys as calls',()=>{
  expect(journeyContact(fixture())?.outcome).toBe('verified resolved');
  const j=fixture();j.claims[1].entries[0].amountCents=3000;
  expect(journeyContact(j)?.outcome).toBe('unverified');
  j.serviceCase=null;expect(journeyContact(j)).toBeNull();
  const v=fixture();v.verification=null;expect(journeyContact(v)?.outcome).toBe('unverified');
 });
 it('reports no denominator as unavailable rather than 100 percent',()=>{
  expect(callScorecard(day,[])).toContain('not available (no contacts)');
 });
});
describe('contact report scoped reads and complete pagination',()=>{
 beforeEach(()=>{vi.clearAllMocks();db.workforceDay.findUnique.mockResolvedValue({events:JSON.stringify(simulateDay(day,64).events)});db.workforceJourney.findMany.mockResolvedValue([]);db.workforceJourney.findFirst.mockResolvedValue(null);db.workforceDay.findFirst.mockResolvedValue({day});});
 it('paginates every contact with actionable IDs and keeps date and scope in all reads',async()=>{
  const p1=await callReportCommand('tenant-a','calls page 1');
  const p2=await callReportCommand('tenant-a',`calls ${day} page 2`);
  expect(p1).toContain('page 1/2 · 24 total');expect(p2).toContain('page 2/2 · 24 total');
  const ids=(s:string)=>s.split('\n').filter(l=>l.startsWith('workforce call '));
  expect(new Set([...ids(p1),...ids(p2)]).size).toBe(24);
  expect(db.workforceDay.findUnique).toHaveBeenCalledWith({where:{scope_day:{scope:'tenant-a',day}},select:{events:true}});
  expect(db.workforceJourney.findMany.mock.calls[0][0].where).toEqual({scope:'tenant-a',day});
 });
 it('selects newest contacts across dates and sorts event times instead of string IDs',async()=>{
  const newer=simulateDay('2026-11-26',16).events.filter(e=>e.kind==='member_call').slice(0,1);
  db.workforceDay.findFirst.mockImplementation(async ({where})=>({day:where.day?'2026-11-25':'2026-11-26'}));
  db.workforceDay.findUnique.mockImplementation(async ({where})=>({events:JSON.stringify(where.scope_day.day==='2026-11-26'?newer:simulateDay(day,32).events)}));
  const rows=await latestContacts('tenant-a',2);
  expect(rows.map(c=>c.day)).toEqual(['2026-11-26','2026-11-25']);
  const last=simulateDay(day,32).events.filter(e=>e.kind==='member_call').at(-1)!;
  expect(rows[1].id).toBe(last.id);
  expect(db.workforceDay.findFirst.mock.calls[1][0].where).toEqual({scope:'tenant-a',day:{lt:'2026-11-26'}});
 });
 it('cannot retrieve a foreign persistent contact and refuses malformed dates/pages',async()=>{
  expect(await callReportCommand('tenant-a','call foreign-id')).toContain('not found');
  expect(db.workforceJourney.findFirst.mock.calls[0][0].where).toEqual({scope:'tenant-a',itemId:'foreign-id'});
  expect(await callReportCommand('tenant-a','calls 2026-02-30')).toContain('valid date');
  expect(await callReportCommand('tenant-a','calls page 0')).toContain('Use workforce calls');
  expect(await callReportCommand('tenant-a','calls page 50')).toContain('There are 2 pages');
 });
 it('returns recorded evidence for a specific daily contact without exposing other records',async()=>{
  const rows=batchContacts(day,simulateDay(day,16).events),id=rows[0].id;
  const detail=await callReportCommand('tenant-a',`call ${id}`);
  expect(detail).toContain(`Synthetic contact ${id}`);expect(detail).toContain('Recorded transcript (scripted)');expect(detail).toContain('Original claim event');
 });
});
