import { describe, expect, it } from 'vitest';
import { reviewSignals, reviewState, type ReviewedConversation } from '@/lib/simulation/review';
const conversation=():ReviewedConversation=>({claimId:'claim',caseId:'case',callerType:'member',persona:'fictional',messages:[{role:'agent',text:'Review requested.',at:'2026-11-27',model:'test'}],phase:'caller',exchanges:1,receipts:[],runs:[],evaluations:[]});
describe('transcript review coverage',()=>{
 it('never treats a withheld-only reply as ready for human accuracy scoring',()=>{const d=conversation();d.messages[0].withheld=true;expect(reviewState(d)).toBe('not_ready');});
 it('invalidates accuracy coverage after another conversation turn',()=>{const d=conversation();d.responseReview={verdict:'accurate',messageCount:1,note:'Checked evidence',actor:'reviewer',at:'2026-11-27'};expect(reviewState(d)).toBe('accurate');d.messages.push({...d.messages[0],role:'caller'});expect(reviewState(d)).toBe('stale');});
 it('reports cost and guardrails independently of a human verdict',()=>{const d=conversation();d.runs=[{phase:'agent',model:'test',inputTokens:1,outputTokens:1,costMillicents:200,at:'2026-11-27'}];d.evaluations=[{at:'2026-11-27',guardrails:['Unsupported amount'],action:'explain',businessResolved:false,semanticReview:'required'}];expect(reviewSignals(d)).toMatchObject({state:'unreviewed',costMillicents:200,guardrails:['Unsupported amount']});});
});
