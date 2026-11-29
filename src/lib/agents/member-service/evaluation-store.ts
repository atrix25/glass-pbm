import { createHash } from 'node:crypto';
import { prisma } from '@/lib/db';
import { insertItem } from '@/lib/workforce/mutations';
import { workforceScope } from '@/lib/workforce/scope';

type EvaluationReport = Awaited<ReturnType<typeof import('./evaluation').runMemberServiceEvaluation>> & {
  provenance?: { mode: string; commitSha: string | null; hashes: Record<string, string>; selectedCases: string[]; limitation: string };
};

/** Persist one immutable scorecard and create reviewable QA work for failures. */
export async function persistMemberServiceEvaluation(report: EvaluationReport, actor = 'Member service evaluation harness') {
  const scope = workforceScope();
  const payload = JSON.stringify({ scope, kind: 'member-service-evaluation', ...report });
  const id = `service-eval-${createHash('sha256').update(payload).digest('hex')}`;
  return prisma.$transaction(async (tx) => {
    // Serialize identical publications, including the QA side effects.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${id}))`;
    const run = await tx.harnessResult.upsert({
      where: { id }, update: {},
      create: {
        id, payload,
        commitSha: report.provenance?.commitSha ?? process.env.GITHUB_SHA?.slice(0, 40) ?? null,
      },
    });
    const qaItems = [];
    for (const result of report.results.filter((item) => !item.passed && !item.observation.budgetBlocked)) {
      const failedDimensions = Object.entries(result.dimensions)
        .filter(([, value]) => !value.passed)
        .map(([name, value]) => `${name}: ${value.findings.join(' ')}`);
      const mode = report.provenance?.mode === 'live' ? 'live' : 'deterministic';
      const reproduce = `npm run service:eval -- --mode ${mode} --case ${result.caseId}`;
      const item = await insertItem(tx, scope, {
        dedupeKey: `member-service-eval:${run.id}:${result.caseId}:v${result.caseVersion}`,
        kind: 'bug',
        capability: 'Service quality and evaluation',
        title: `Member service evaluation failed: ${result.caseId}`,
        description: `Evaluation run ${run.id}, suite ${report.suite} v${report.suiteVersion}.\n\nObserved failures:\n${failedDimensions.join('\n')}\n\nReproduce from the recorded source hashes/commit: ${reproduce}. Compare the stored observation; live provider output may vary.`,
        owner: 'Member service QA',
        priority: 1,
        status: 'queued',
        nextStep: 'Review the failed observation against the versioned scenario labels and reproduce with the same adapter.',
        evidence: [
          { label: 'Evaluation run', detail: run.id },
          { label: 'Reproduction command', detail: reproduce },
          { label: 'Source provenance', detail: JSON.stringify(report.provenance ?? { unavailable: true }) },
          { label: 'Scenario and versions', detail: `${result.caseId} v${result.caseVersion}; prompt ${result.promptVersion}; model ${result.modelVersion}` },
          { label: 'Scenario inputs and expectations', detail: JSON.stringify(result.scenario) },
          { label: 'Observed result', detail: JSON.stringify(result.observation) },
          { label: 'Failed dimensions', detail: failedDimensions.join('\n') },
        ],
      }, actor, false);
      qaItems.push(item.id);
    }
    return { runId: run.id, qaItemIds: qaItems };
  });
}
