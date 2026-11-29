import {describe,it,expect,vi,beforeEach} from 'vitest';
import type {Contact} from '@/lib/workforce/call-report';
const mocks=vi.hoisted(()=>({latest:vi.fn(),day:vi.fn(),report:vi.fn(),judge:vi.fn(),event:vi.fn(),prior:vi.fn(),journey:vi.fn()}));
vi.mock('@/lib/workforce/calls',()=>({latestContacts:mocks.latest,contactsForDay:mocks.day,callReportCommand:mocks.report}));
vi.mock('@/lib/agents/brain',()=>({judge:mocks.judge}));
vi.mock('@/lib/db',()=>({prisma:{slackEvent:{findUnique:mocks.event,findFirst:mocks.prior},workforceJourney:{findFirst:mocks.journey}}}));
import {answerCallQuestion,requestedCount} from '@/lib/workforce/call-conversation';
const contact=(id:string,text:string):Contact=>({id,day:'2026-11-25',source:'daily scenario',reason:'Eligibility',owner:'Scripted actor',outcome:'open',action:'Routed to case',evidence:['Stored check pending'],transcript:[`Member: ${text}`],retries:0,routed:true});
const rows=[contact('2026-11-25:100','My refill was rejected.'),contact('2026-11-25:20','Please check my coverage.')];
beforeEach(()=>{vi.clearAllMocks();mocks.latest.mockResolvedValue(rows);mocks.day.mockResolvedValue(rows);mocks.journey.mockResolvedValue(null);mocks.report.mockResolvedValue('Recorded scorecard');mocks.event.mockResolvedValue(null);mocks.judge.mockImplementation(async opts=>({brain:'deterministic',value:opts.fallback()}));});
describe('call conversations grounded in stored evidence',()=>{
 it('answers the actual last-two-transcripts wording exactly without a model call',async()=>{
  const r=await answerCallQuestion('scope','I want to see transcripts from the last two calls','U');
  expect(mocks.latest).toHaveBeenCalledWith('scope',2,undefined);expect(mocks.judge).not.toHaveBeenCalled();
  expect(r).toContain('Member: My refill was rejected.');expect(r).toContain('Member: Please check my coverage.');expect(r).toContain('No missing dialogue has been reconstructed');expect(r).toContain('2 recorded synthetic');
 });
 it('supports numeric/word counts, dates and bounded requests',async()=>{
  expect(requestedCount('Show the latest three conversations')).toBe(3);expect(requestedCount('last call transcript')).toBe(1);
  expect(await answerCallQuestion('s','last 40 transcripts','U')).toContain('1–10');
  expect(await answerCallQuestion('s','transcripts 2026-02-30','U')).toContain('valid date');
  await answerCallQuestion('s','last two transcripts on 2026-11-25','U');expect(mocks.latest).toHaveBeenCalledWith('s',2,'2026-11-25');
 });
 it('reports missing data rather than inventing dialogues',async()=>{
  mocks.latest.mockResolvedValue([]);expect(await answerCallQuestion('s','last two transcripts','U')).toContain('0 recorded synthetic');
  mocks.latest.mockResolvedValue([rows[0]]);expect(await answerCallQuestion('s','last two transcripts','U')).toContain('available (requested 2)');
 });
 it('uses the same user/channel/thread for ordinal follow-ups and refuses an unverified context',async()=>{
  const context={eventId:'incoming',channelId:'C',threadTs:'100'};
  mocks.event.mockResolvedValue({userId:'U',channelId:'C',threadTs:'100',createdAt:new Date('2026-11-27')});
  mocks.prior.mockResolvedValue({replyText:`Contact ID: ${rows[0].id}\nContact ID: ${rows[1].id}`});
  const reply=await answerCallQuestion('scope','What happened on the second call?','U',context);
  expect(reply).toContain(rows[1].id);expect(reply).not.toContain(rows[0].id);
  expect(mocks.prior.mock.calls[0][0].where).toMatchObject({userId:'U',channelId:'C',threadTs:'100',status:'sent'});
  expect(mocks.day).toHaveBeenCalledWith('scope','2026-11-25');
  mocks.event.mockResolvedValue({userId:'OTHER',channelId:'C',threadTs:'100'});
  expect(await answerCallQuestion('scope','What happened on the second call?','U',context)).toContain('won’t guess');
 });
 it('answers overview questions from the complete date cohort, not the recent-call sample',async()=>{
  expect(await answerCallQuestion('s','Why are members calling?','U')).toBe('Recorded scorecard');expect(mocks.report).toHaveBeenCalledWith('s','calls');expect(mocks.latest).not.toHaveBeenCalled();
 });
 it('uses a recent-contact denominator when the question explicitly selects the last two calls',async()=>{
  const reply=await answerCallQuestion('s','How many of the last two calls were resolved?','U');
  expect(reply).toContain('Selected recent contacts only');expect(reply).toContain('2 contacts');expect(mocks.report).not.toHaveBeenCalled();
 });
 it('keeps general agents and writes inaccessible and rejects model citations outside retrieved evidence',async()=>{
  expect(await answerCallQuestion('s','pbm: spend','U')).toContain('resolution evidence only');
  expect(await answerCallQuestion('s','workforce request Change benefits | Now','U')).toContain('resolution evidence only');expect(mocks.judge).not.toHaveBeenCalled();
  mocks.judge.mockResolvedValue({brain:'model',value:{inScope:true,answer:'Invented resolution',contactIds:['foreign-contact']}});
  const r=await answerCallQuestion('s','Explain the evidence behind this contact','U');expect(r).not.toContain('Invented resolution');expect(r).toContain('Stored check pending');
  mocks.judge.mockResolvedValue({brain:'model',value:{inScope:false,answer:'Unrelated',contactIds:[]}});
  expect(await answerCallQuestion('s','Tell me sports scores','U')).toContain('resolution evidence only');
 });
 it('labels model explanations and preserves source evidence; budget fallback remains useful',async()=>{
  mocks.judge.mockResolvedValueOnce({brain:'model',value:{inScope:true,answer:'The record shows a pending check.',contactIds:[rows[0].id]}});
  expect(await answerCallQuestion('s','Explain the evidence','U')).toContain('Model explanation from recorded contact evidence');
  expect(await answerCallQuestion('s','Explain the evidence','U')).toContain('A model explanation is unavailable');
 });
});
