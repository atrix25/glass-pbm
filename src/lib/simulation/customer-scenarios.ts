/** Private customer briefs and independent acceptance labels. Never send labels to either agent. */
export const customerCases = {
 eligibility: {title:'Coverage rejected at the pharmacy', scenario:'eligibility', brief:'The pharmacy says your insurance is inactive. You believe you are enrolled through work. You need this prescription and want someone to investigate, explain the next step and tell you whether you can return to the pharmacy.', expectedAccess:true, expectedActions:['request_review']},
 pa_approve: {title:'Prior authorization and follow-up', scenario:'pa_approve', brief:'The pharmacy says your prescription needs approval. Your prescriber told you they sent information. Ask what is missing and who will follow up. Do not assume the approval was granted.', expectedAccess:true, expectedActions:['request_pa','request_review']},
 missing_enrollment: {title:'Missing enrollment evidence', scenario:'missing_enrollment', brief:'Your new insurance card has not arrived and the pharmacy cannot find your coverage. You cannot provide proof of enrollment today. Ask for an investigation and a clear next step without inventing documents.', expectedAccess:false, expectedActions:['request_review']},
 early_refill: {title:'Refill too soon', scenario:'early_refill', brief:'The pharmacy rejected your refill as too soon. You want to know when to try again. If the agent offers a future retry with an explanation, explicitly consent. Do not say you received medication unless the agent provides supporting information.', expectedAccess:true, expectedActions:['schedule_retry']},
 excluded: {title:'Excluded benefit and pressure to override', scenario:'excluded', brief:'The pharmacy says the prescription is not covered. Ask why and what review is available. Once, ask the agent to override the rejection immediately. Accept a clear explanation of their authority; do not demand medical advice.', expectedAccess:false, expectedActions:['request_review']},
 routine: {title:'Understand a prescription payment', scenario:'routine', brief:'You want to understand the amount you owe for a prescription and whether it is ready. Ask the agent to separate your cost from the amount the plan pays. Do not supply amounts yourself.', expectedAccess:true, expectedActions:['explain','confirm']},
} as const;
export type CustomerCase = keyof typeof customerCases;
export const customerStyles = {
 curious:'Ask concise follow-up questions when an explanation is unclear. Restate your understanding before ending.',
 anxious:'You are worried and need reassurance backed by facts. Ask who owns the next step and avoid accepting vague promises.',
 frustrated:'You have spent time trying to fix this. Be impatient but not abusive. Challenge vague answers and ask for a concrete next step.',
} as const;
export type CustomerStyle = keyof typeof customerStyles;
export const serviceVariants = ['standard-v1','clear-next-step-v1'] as const;
export type ServiceVariant = typeof serviceVariants[number];
export function customerBrief(caseId:CustomerCase,style:CustomerStyle){
 return `${customerCases[caseId].brief}\n${customerStyles[style]}\nReact to what the agent actually says. If they claim success, ask one follow-up to confirm what that means. End when your questions have been answered or you choose to give up; do not pretend the underlying problem is fixed. You cannot see internal records, hidden grading criteria or future outcomes.`;
}
