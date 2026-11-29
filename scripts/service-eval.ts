import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { memberServiceEvaluationV1 } from '../src/lib/agents/member-service/evaluation-cases';
import { createServiceAgentEvaluationAdapter, runMemberServiceEvaluation } from '../src/lib/agents/member-service/evaluation';
import { createEvaluationRuntime, regressionServiceAgent } from '../src/lib/agents/member-service/evaluation-runtime';
import { syntheticMemberServiceAgent } from '../src/lib/agents/member-service/synthetic';

async function main() {
  const { values } = parseArgs({ options: {
    mode: { type: 'string', default: 'deterministic' },
    case: { type: 'string', multiple: true },
    output: { type: 'string', default: 'exports/member-service-evaluation.json' },
    persist: { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
  } });
  if (values.help) {
    console.log('npm run service:eval -- [--mode deterministic|live] [--case ID ...] [--output PATH] [--persist]\nDefault: unpaid regression through the production agent interface. Live mode uses the shared budget. Persistence is opt-in; failed cases create silent QA work. Exit 0: all selected cases pass; 1: failure/incomplete; 2: configuration error.');
    return;
  }
  if (!['deterministic', 'live'].includes(values.mode!)) throw Error('Mode must be deterministic or live.');
  if (values.mode === 'live' && !process.env.OPENAI_API_KEY) throw Error('Live mode requires OPENAI_API_KEY and the shared budget database.');
  const ids = values.case;
  if (ids?.some(id => !memberServiceEvaluationV1.cases.some(scenario => scenario.id === id))) throw Error('Unknown case ID.');
  const suite = { ...memberServiceEvaluationV1, cases: memberServiceEvaluationV1.cases.filter(scenario => !ids || ids.includes(scenario.id)) };
  const root = fileURLToPath(new URL('../', import.meta.url));
  const files = ['src/lib/agents/member-service/synthetic.ts', 'src/lib/agents/member-service/evaluation.ts', 'src/lib/agents/member-service/evaluation-runtime.ts', 'src/lib/agents/member-service/evaluation-schema.ts', 'src/lib/agents/member-service/evaluation-cases.ts', 'src/lib/agents/brain.ts', 'src/lib/model-budget/policy.ts', 'src/lib/model-budget/transport.ts', 'src/lib/model-budget/store.ts', 'scenarios/member-service/v1.json'];
  const hashes = Object.fromEntries(await Promise.all(files.map(async path => [path, createHash('sha256').update(await readFile(resolve(root, path))).digest('hex')])));
  const promptVersion = `sha256:${hashes[files[0]]}`;
  let commitSha: string | null = null;
  try { commitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* hashes still identify local sources */ }
  const report = await runMemberServiceEvaluation(async input => {
    const runtime = createEvaluationRuntime(input.scenario);
    const agent = values.mode === 'live' ? syntheticMemberServiceAgent : regressionServiceAgent;
    const adapter = createServiceAgentEvaluationAdapter(runtime.available ? agent : {
      ...agent, plan: async () => { throw Error('Injected provider outage.'); },
    }, runtime.execute, promptVersion, values.mode === 'live' ? 'model' : 'deterministic');
    return adapter(input);
  }, suite);
  const artifact = { ...report, provenance: { mode: values.mode, commitSha, hashes, selectedCases: suite.cases.map(scenario => scenario.id),
    limitation: 'Deterministic results measure software regression only. V1 uses isolated in-memory operational fixtures, not persisted workforce reconciliation. Evidence grading requires literal fixture phrases and is not a calibrated semantic quality score.' } };
  const output = resolve(values.output!);
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, `${JSON.stringify(artifact, null, 2)}\n`);
  console.log(`${values.mode}: ${report.passed}/${report.caseCount} passed; ${report.failed} failed; complete=${report.complete}\nArtifact: ${output}`);
  if (values.persist) {
    const { persistMemberServiceEvaluation } = await import('../src/lib/agents/member-service/evaluation-store');
    console.log(JSON.stringify(await persistMemberServiceEvaluation(artifact)));
  }
  process.exitCode = report.failed || !report.complete ? 1 : 0;
}
main().catch(error => {
  console.error(error instanceof Error ? error.message : 'Evaluation failed.');
  process.exitCode = 2;
}).finally(async () => {
  const { prisma } = await import('../src/lib/db');
  await prisma.$disconnect();
});
