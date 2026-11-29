import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

export function command(cwd, executable, args, options = {}) {
  const result = spawnSync(executable, args, { cwd, encoding: 'utf8', timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024, ...options });
  if (result.error?.code === 'ETIMEDOUT' && options.detached && result.pid) {
    try { process.kill(-result.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  return { code: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '',
    error: result.error?.message ?? null, signal: result.signal ?? null };
}

export function checked(cwd, executable, args, options) {
  const result = command(cwd, executable, args, options);
  if (result.code !== 0) throw Error(`${executable} ${args[0]} failed (${result.code}): ${result.error ?? result.stderr.slice(-2000)}`);
  return result.stdout.trim();
}

// Fly prints a connection banner before the CLI's JSON. Only accept a complete
// trailing JSON document; never evaluate or execute strings from queue data.
export function parseQueueOutput(text) {
  const lines = text.trim().split('\n');
  for (let i = 0; i < lines.length; i++) {
    try { return JSON.parse(lines.slice(i).join('\n')); } catch { /* next line */ }
  }
  throw Error('The queue did not return a complete JSON document.');
}

export function selectTask(items) {
  if (!Array.isArray(items)) throw Error('Expected a queue array.');
  return items.filter(item => item.status === 'queued' && ['bug', 'feature', 'verification'].includes(item.kind))
    .sort((a, b) => a.priority - b.priority || String(a.createdAt).localeCompare(String(b.createdAt)) || a.id.localeCompare(b.id))[0] ?? null;
}

export function branchName(id, date) {
  return `codex/nightly-${String(id).replace(/[^a-zA-Z0-9-]/g, '-').slice(0, 60)}-${date.replace(/[^0-9]/g, '')}`;
}

export function fingerprint(cwd) {
  const files = checked(cwd, 'git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0').filter(Boolean).sort();
  const hash = createHash('sha256');
  for (const path of new Set(files)) {
    hash.update(path).update('\0');
    try { hash.update(readFileSync(`${cwd}/${path}`)); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      hash.update('<deleted>');
    }
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function verificationPlan(profile = 'standard', artifactDir, baseSha) {
  if (!['standard', 'integration'].includes(profile)) throw Error('Profile must be standard or integration.');
  const checks = [
    ['typecheck', 'npm', ['run', 'typecheck']],
    artifactDir && baseSha
      ? ['lint-regression', 'node', ['scripts/compound/lint.mjs', '--base', baseSha, '--output', `${artifactDir}/lint-regression.json`]]
      : ['lint', 'npm', ['run', 'lint']],
    ['service-tests', 'node', ['node_modules/vitest/vitest.mjs', 'run', 'tests/member-service-evaluation.test.ts', 'tests/workforce-service-agent.test.ts', 'tests/simulation-domain.test.ts', '--reporter=default']],
    ['service-eval', 'npm', ['run', 'service:eval', ...(artifactDir ? ['--', '--output', `${artifactDir}/service-evaluation.json`] : [])]],
    ['simulation-eval', 'npm', ['run', 'simulation:eval', ...(artifactDir ? ['--', '--output', `${artifactDir}/simulation-evaluation.json`] : [])]],
    ['build', 'npm', ['run', 'build']],
  ];
  if (profile === 'integration') checks.splice(5, 0, ['integration', 'npm', ['run', 'simulation:test']]);
  return checks.map(([name, executable, args]) => ({ name, executable, args }));
}

export function validatePublication(state, currentFingerprint) {
  if (!state.verification?.passed) throw Error('Passing verification is required before publishing.');
  if (state.verification.fingerprint !== currentFingerprint) throw Error('Source changed after verification. Run verify again.');
  if (!state.review || state.review.fingerprint !== currentFingerprint) throw Error('A review receipt for this exact source is required.');
  if (!state.commit) throw Error('Commit the reviewed changes before publishing.');
}

export function prBody(state) {
  return `## Change\n\n${state.review.summary}\n\nWorkforce item: ${state.item.id}\nRun: ${state.id}\n\n## Verification\n\n${state.verification.results.map(result => `- ${result.name}: exit ${result.code}`).join('\n')}\n\n${state.review.tests}\n\n## Review and limits\n\n${state.review.findings}\n\n${state.review.limitations}\n\nVerified commit: ${state.commit}\nLocal run evidence: ${state.runDir}\n\nDraft for human review. No deployment or merge performed.\n`;
}
