import { prisma } from '@/lib/db';
import { workforceScope } from './scope';
import { progressInput } from './stages';
import { recordWorkforceEvent } from './activity';

/** Stage updates describe work; they cannot claim, approve or complete a task. */
export async function recordWorkProgress(value: unknown, actor: string) {
  const input = progressInput.parse(value), scope = workforceScope();
  return prisma.$transaction(async tx => {
    const item = await tx.workforceItem.findFirst({where:{id:input.id,scope}});
    if (!item) throw Error('Work item not found.');
    if (item.revision !== input.revision) throw Error('This item changed. Refresh before updating it.');
    if (item.status === 'done') throw Error('Reopen completed work before changing its stage.');
    const pr = input.pullRequestUrl === undefined ? item.pullRequestUrl : input.pullRequestUrl;
    if (input.stage === 'pr' && !pr) throw Error('Attach a pull request URL before recording the PR stage.');
    const changed = await tx.workforceItem.updateMany({where:{id:item.id,scope,revision:input.revision},data:{
      stage:input.stage,nextStep:input.nextStep,pullRequestUrl:pr,revision:{increment:1},
      evidence:JSON.stringify([...JSON.parse(item.evidence),...input.evidence].slice(-100)),
    }});
    if (!changed.count) throw Error('This item changed. Refresh before updating it.');
    await recordWorkforceEvent(tx,item.id,actor,`Stage: ${input.stage}. ${input.message}\nNext: ${input.nextStep}${pr?`\nPR: ${pr}`:''}`);
    return {id:item.id,revision:item.revision+1};
  });
}
