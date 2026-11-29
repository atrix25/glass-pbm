import type { Conversation } from './domain';
export type ReviewedConversation = Conversation & { responseReview?: {verdict:'accurate'|'inaccurate';messageCount:number;note:string;actor:string;at:string} };
/** Reviews cover the exact transcript prefix, never later generated replies. */
export function reviewState(data:ReviewedConversation){
 if(!data.messages.some(m=>m.role==='agent'&&!m.withheld))return 'not_ready' as const;
 if(!data.responseReview)return 'unreviewed' as const;
 if(data.responseReview.messageCount!==data.messages.length)return 'stale' as const;
 return data.responseReview.verdict;
}
export function reviewSignals(data:ReviewedConversation){
 return {state:reviewState(data),withheld:data.messages.filter(m=>m.withheld).length,guardrails:data.evaluations.flatMap(e=>e.guardrails),costMillicents:data.runs.reduce((sum,r)=>sum+r.costMillicents,0),delivered:data.messages.filter(m=>m.role==='agent'&&!m.withheld).length};
}
