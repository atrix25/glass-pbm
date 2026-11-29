import { z } from 'zod';

export const workStages = ['planning', 'setup', 'implementing', 'verifying', 'testing', 'pr', 'review'] as const;
export const stageLabels: Record<string, string> = {
  planning: 'Planning', setup: 'Setup', implementing: 'Implementing', verifying: 'Verifying',
  testing: 'Testing', pr: 'Pull request', review: 'Review', unreported: 'Stage not recorded',
};
export const pullRequestUrl = z.string().url().max(1000).refine(value => {
  const url = new URL(value);
  return url.protocol === 'https:' && url.hostname === 'github.com' && /^\/[^/]+\/[^/]+\/pull\/\d+\/?$/.test(url.pathname) && !url.username && !url.password;
}, 'Use the HTTPS GitHub pull request URL.');
export const progressInput = z.object({
  id: z.string().min(1), revision: z.number().int().min(0), stage: z.enum(workStages),
  nextStep: z.string().trim().min(1).max(3000), message: z.string().trim().min(1).max(4000),
  pullRequestUrl: pullRequestUrl.nullable().optional(),
  evidence: z.array(z.object({label:z.string().min(1).max(200),detail:z.string().min(1).max(12000)})).max(10).default([]),
});
export function recordedStage(stage: string | null) {
  return workStages.includes(stage as typeof workStages[number]) ? stage! : 'unreported';
}
export function workState(item: {status:string;leaseUntil:string|null;serviceStatus?:string|null;serviceLeaseUntil?:string|null}, now:number) {
  if (item.serviceStatus === 'waiting_budget') return 'Waiting for model allowance';
  if (item.serviceStatus === 'running') return item.serviceLeaseUntil && Date.parse(item.serviceLeaseUntil)>now ? 'Running' : 'Activity overdue';
  if (item.status === 'in_progress') return item.leaseUntil && Date.parse(item.leaseUntil)>now ? 'Working' : 'Activity overdue';
  return ({queued:'Queued',needs_input:'Needs you',review:'Awaiting review',done:'Completed',failed:'Failed'} as Record<string,string>)[item.status] ?? item.status;
}
