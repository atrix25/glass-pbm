import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { command, checked, parseQueueOutput, selectTask, fingerprint, validatePublication, verificationPlan } from './core.mjs';
import { classifyLint } from './lint.mjs';
import { auditBudget } from './budget-audit.mjs';

test('lint debt is retained only for unchanged files; modified/config/fatal findings block', () => {
  const report = [{ file: 'old.ts', messages: [{ severity: 2, ruleId: 'prefer-const', line: 3, message: 'Use const.' }] }];
  assert.equal(classifyLint(report, []).passed, true);
  assert.equal(classifyLint(report, []).baseline.length, 1);
  assert.equal(classifyLint(report, ['old.ts']).passed, false);
  assert.equal(classifyLint(report, [], true).passed, false);
  assert.equal(classifyLint([{ file: 'old.ts', messages: [{ severity: 2, fatal: true }] }], []).passed, false);
});

function budgetFixture() {
  return { capturedAt: '2026-11-27T05:01:00Z',
    reservations: [{ id: 'r1', day: '2026-11-27', agentId: 'account-operations', model: 'gpt-6.2-sol',
      priceVersion: 'openai-sol-standard-conservative-2026-11-26', reservedMicros: 91985, accountedMicros: 2950,
      inputTokens: 320, outputTokens: 135, status: 'settled', createdAt: '2026-11-27T05:00:05Z', settledAt: '2026-11-27T05:00:09Z' }],
    days: [{ day: '2026-11-27', accountedMicros: 2950 }],
    briefs: [{ id: 'brief', title: 'Account brief', status: 'review', evidence: [{ detail: JSON.stringify({
      brain: 'model', model: 'gpt-6.2-sol', reservationId: 'r1', usage: { inputTokens: 320, outputTokens: 135, costMillicents: 295 } }) }] }] };
}

test('budget audit links actual execution to settled tokens and keeps uncertain holds', () => {
  const snapshot = budgetFixture();
  snapshot.reservations.push({ id: 'held', status: 'uncertain', reservedMicros: 50000 });
  const report = auditBudget(snapshot);
  assert.equal(report.passed, true);
  assert.equal(report.firstMeteredBrief.reservationId, 'r1');
  assert.equal(report.heldMicros, 50000);
  assert.equal(report.agents['2026-11-27']['account-operations'], 2950);
});

test('budget audit catches misaccounting, missing days, bad prices and unrelated evidence', () => {
  for (const mutate of [
    s => { s.days[0].accountedMicros++; },
    s => { s.reservations[0].inputTokens++; },
    s => { s.days = []; },
    s => { s.reservations[0].priceVersion = 'unknown'; },
    s => { s.reservations[0].agentId = 'another-agent'; },
    s => { s.reservations[0].reservedMicros = 1; },
    s => { s.reservations.push({ ...s.reservations[0] }); },
  ]) { const snapshot = budgetFixture(); mutate(snapshot); assert.equal(auditBudget(snapshot).passed, false); }
});

test('budget audit charges a cross-midnight completion to both days exactly once', () => {
  const snapshot = budgetFixture();
  snapshot.reservations.push({ ...snapshot.reservations[0], id: 'overnight', day: '2026-11-26',
    createdAt: '2026-11-27T04:59:59Z', settledAt: '2026-11-27T05:00:01Z' });
  snapshot.days = [{ day: '2026-11-26', accountedMicros: 2950 }, { day: '2026-11-27', accountedMicros: 5900 }];
  const report = auditBudget(snapshot);
  assert.equal(report.passed, true);
  assert.equal(report.daily['2026-11-26'], 2950);
  assert.equal(report.daily['2026-11-27'], 5900);
});

const source = path.dirname(fileURLToPath(import.meta.url));

test('queue parsing tolerates Fly banners but rejects incomplete output', () => {
  assert.deepEqual(parseQueueOutput('Connecting...\n[\n{"id":"one"}\n]\n'), [{ id: 'one' }]);
  assert.equal(parseQueueOutput('Connecting...\nnull'), null);
  assert.throws(() => parseQueueOutput('Connecting...\n{"id":'));
});

test('priority selection excludes business cases and already-owned work', () => {
  const row = { createdAt: '2026-11-28', priority: 1, status: 'queued', kind: 'bug' };
  assert.equal(selectTask([{ ...row, id: 'case', priority: 0, kind: 'case' },
    { ...row, id: 'busy', priority: 0, status: 'in_progress' }, { ...row, id: 'b' }, { ...row, id: 'a' }]).id, 'a');
  assert.equal(selectTask([]), null);
});

test('publication rejects stale verification and absent review', () => {
  assert.throws(() => validatePublication({}, 'new'), /Passing verification/);
  assert.throws(() => validatePublication({ verification: { passed: true, fingerprint: 'old' } }, 'new'), /Source changed/);
  assert.throws(() => validatePublication({ verification: { passed: true, fingerprint: 'new' } }, 'new'), /review receipt/);
  assert.throws(() => verificationPlan('unbounded'));
  assert.ok(verificationPlan('standard', '/tmp/evidence').find(r => r.name === 'simulation-eval').args.includes('/tmp/evidence/simulation-evaluation.json'));
});

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-runner-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, 'repo'), bin = path.join(tmp, 'bin'), db = path.join(tmp, 'queue.json');
  fs.mkdirSync(root); fs.mkdirSync(bin);
  const put = (name, content) => { const target = path.join(root, name); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, content); };
  put('.gitignore', 'node_modules/\n');
  fs.mkdirSync(path.join(root, 'node_modules'));
  fs.symlinkSync(path.resolve(source, '../../node_modules/tsx'), path.join(root, 'node_modules/tsx'));
  put('source.txt', 'baseline\n');
  put('scripts/compound/run.mjs', fs.readFileSync(path.join(source, 'run.mjs')));
  put('scripts/compound/core.mjs', fs.readFileSync(path.join(source, 'core.mjs')));
  put('scripts/compound/lint.mjs', fs.readFileSync(path.join(source, 'lint.mjs')));
  for (const name of ['scripts/workforce-remote.mjs', 'scripts/service-eval.ts', 'scripts/simulation-eval.ts', '.github/workflows/service-evaluation.yml']) put(name, '// fixture\n');
  put('scripts/workforce.ts', `import fs from 'node:fs';
const file=process.env.FIXTURE_QUEUE; const item=JSON.parse(fs.readFileSync(file,'utf8')); const action=process.argv[2];
let output;
if(action==='list') output=[item];
else if(action==='claim') {item.status='in_progress';item.revision++;output=item;}
else {const p=JSON.parse(fs.readFileSync(0,'utf8'));if(p.revision!==item.revision)throw Error('revision conflict');item.revision++;if(p.status)item.status=p.status;if(p.pullRequestUrl)item.pullRequestUrl=p.pullRequestUrl;output=item;}
if(action!=='list')fs.writeFileSync(file,JSON.stringify(item));console.log(JSON.stringify(output));
`);
  for (const [name, script] of Object.entries({
    codex: 'console.log("Logged in using ChatGPT")',
    npm: 'if(process.env.FIXTURE_FAIL)process.exit(1);console.log("fixture check passed")',
    gh: `const a=process.argv.slice(2);if(a[0]==='auth')process.exit(0);if(a[1]==='list')console.log('[]');else if(a[1]==='create')console.log('https://github.com/example/glass/pull/1');else if(a[1]==='view'){const {execFileSync}=await import('node:child_process');console.log(JSON.stringify({url:'https://github.com/example/glass/pull/1',headRefOid:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),statusCheckRollup:[],isDraft:true,state:'OPEN'}));}`,
  })) { fs.writeFileSync(path.join(bin, name), `#!${process.execPath}\n${script}\n`, { mode: 0o755 }); }
  fs.writeFileSync(db, JSON.stringify({ id: 'task-1', title: 'Fix fixture', description: 'A synthetic runner test.', kind: 'bug', priority: 0, status: 'queued', revision: 0, createdAt: '2026-11-28' }));
  const git = (...args) => checked(root, 'git', args);
  git('init', '-b', 'main'); git('config', 'user.email', 'fixture@example.com'); git('config', 'user.name', 'Fixture');
  git('add', '.'); git('commit', '-m', 'fixture baseline');
  checked(tmp, 'git', ['init', '--bare', path.join(tmp, 'origin.git')]);
  git('remote', 'add', 'origin', path.join(tmp, 'origin.git')); git('push', '-u', 'origin', 'main');
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FIXTURE_QUEUE: db };
  const run = (action, args = [], extraEnv = {}) => command(root, process.execPath, ['scripts/compound/run.mjs', action, '--queue', 'local', ...args], { env: { ...env, ...extraEnv } });
  return { tmp, root, db, put, git, run, env };
}

function installLintFixture(worktree) {
  fs.mkdirSync(path.join(worktree, 'node_modules/eslint/bin'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'node_modules/eslint/bin/eslint.js'),
    "const fs=require('node:fs');const path=require('node:path');fs.writeFileSync(process.argv[process.argv.indexOf('--output-file')+1],JSON.stringify([{filePath:path.join(process.cwd(),'scripts/compound/core.mjs'),messages:[]}]));");
}

test('dirty preflight never claims work; parallel starts cannot acquire another item', t => {
  const f = fixture(t);
  f.put('source.txt', 'uncommitted user work');
  const report = JSON.parse(f.run('report').stdout);
  assert.equal(report.ready, false);
  assert.equal(f.run('start').code, 1);
  assert.equal(JSON.parse(fs.readFileSync(f.db)).revision, 0);
  assert.equal(fs.readFileSync(path.join(f.root, 'source.txt'), 'utf8'), 'uncommitted user work');
  f.git('add', 'source.txt'); f.git('commit', '-m', 'save user baseline');
  f.git('push', 'origin', 'main');
  const started = f.run('start'); assert.equal(started.code, 0, started.stderr);
  assert.equal(f.run('start').code, 1);
  assert.equal(JSON.parse(fs.readFileSync(f.db)).revision, 1);
  const stopped = f.run('stop', ['--message', 'Stop fixture run; keep worktree evidence.']);
  assert.equal(stopped.code, 0, stopped.stderr);
  assert.equal(JSON.parse(fs.readFileSync(f.db)).status, 'queued');
});

test('supervised lifecycle creates isolated diff, verifies, reviews and publishes only to review', t => {
  const f = fixture(t);
  const started = f.run('start'); assert.equal(started.code, 0, started.stderr);
  const state = JSON.parse(started.stdout), worktree = state.worktree;
  installLintFixture(worktree);
  fs.mkdirSync(path.join(worktree, 'node_modules/vitest'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'node_modules/vitest/vitest.mjs'), 'console.log("fixture tests passed");');
  fs.writeFileSync(path.join(worktree, 'source.txt'), 'implemented change\n');
  checked(worktree, 'git', ['add', 'source.txt']); checked(worktree, 'git', ['commit', '-m', 'Implement fixture task']);
  const verified = f.run('verify'); assert.equal(verified.code, 0, verified.stderr + verified.stdout);
  assert.equal(JSON.parse(verified.stdout).passed, true);
  assert.equal(f.run('publish').code, 1, 'must require review');
  const receipt = path.join(f.tmp, 'review.json');
  fs.writeFileSync(receipt, JSON.stringify({ commit: checked(worktree, 'git', ['rev-parse', 'HEAD']), summary: 'Fix fixture', tests: 'Fixture command adapters only.', findings: 'Reviewed fixture diff.', limitations: 'No external GitHub or production validation.' }));
  const reviewed = f.run('review', ['--receipt', receipt]); assert.equal(reviewed.code, 0, reviewed.stderr);
  assert.equal(f.run('finish-verification').code, 1, 'features/bugs require a PR');
  const published = f.run('publish'); assert.equal(published.code, 0, published.stderr);
  assert.equal(JSON.parse(published.stdout).status, 'review');
  assert.equal(JSON.parse(fs.readFileSync(f.db)).status, 'review');
  assert.equal(JSON.parse(fs.readFileSync(f.db)).pullRequestUrl, 'https://github.com/example/glass/pull/1');
  assert.equal(fs.readFileSync(path.join(f.root, 'source.txt'), 'utf8'), 'baseline\n');
  assert.equal(f.run('heartbeat', ['--run', state.id]).code, 1, 'historical run cannot renew');
});

test('failed checks and edits after verification cannot publish', t => {
  const f = fixture(t), started = f.run('start'); assert.equal(started.code, 0, started.stderr);
  const { worktree } = JSON.parse(started.stdout);
  installLintFixture(worktree);
  fs.mkdirSync(path.join(worktree, 'node_modules/vitest'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'node_modules/vitest/vitest.mjs'), '');
  assert.equal(f.run('verify', [], { FIXTURE_FAIL: '1' }).code, 1);
  assert.equal(f.run('publish').code, 1);
  assert.equal(f.run('verify').code, 0);
  const before = fingerprint(worktree);
  fs.writeFileSync(path.join(worktree, 'source.txt'), 'edited after verification');
  assert.notEqual(fingerprint(worktree), before);
  assert.equal(f.run('publish').code, 1);
  assert.equal(JSON.parse(fs.readFileSync(f.db)).status, 'in_progress');
});

test('remote progress forwards JSON without placing user text in shell syntax', t => {
  const f = fixture(t), payload = path.join(f.tmp, 'progress.json');
  const input = { id: 'test', revision: 2, message: 'Literal $(touch /tmp/never-run) and `commands`', stage: 'pr' };
  fs.writeFileSync(payload, JSON.stringify(input));
  const bin = path.join(f.tmp, 'bin');
  fs.writeFileSync(path.join(bin, 'fly'), `#!${process.execPath}\nconsole.log(JSON.stringify(process.argv.slice(2)));\n`, { mode: 0o755 });
  const result = command(f.root, process.execPath, [path.resolve(source, '../workforce-remote.mjs'), 'progress', payload], { env: f.env });
  assert.equal(result.code, 0, result.stderr);
  const remote = JSON.parse(result.stdout).at(-1);
  assert.ok(remote.includes(' progress --base64 '));
  assert.deepEqual(JSON.parse(Buffer.from(remote.split(' --base64 ')[1], 'base64').toString()), input);
  assert.ok(!remote.includes('$(touch'));
});

test('verification-only work attaches evidence for review without publishing an empty PR', t => {
  const f = fixture(t), item = JSON.parse(fs.readFileSync(f.db));
  item.kind = 'verification'; fs.writeFileSync(f.db, JSON.stringify(item));
  const started = f.run('start'); assert.equal(started.code, 0, started.stderr);
  const { worktree } = JSON.parse(started.stdout);
  installLintFixture(worktree);
  fs.mkdirSync(path.join(worktree, 'node_modules/vitest'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'node_modules/vitest/vitest.mjs'), '');
  assert.equal(f.run('verify').code, 0);
  const receipt = path.join(f.tmp, 'verification-review.json');
  fs.writeFileSync(receipt, JSON.stringify({ commit: checked(worktree, 'git', ['rev-parse', 'HEAD']), summary: 'Verify fixture', tests: 'Fixture checks passed', findings: 'No source changes', limitations: 'Fixture adapters only' }));
  assert.equal(f.run('review', ['--receipt', receipt]).code, 0);
  const finished = f.run('finish-verification'); assert.equal(finished.code, 0, finished.stderr);
  assert.equal(JSON.parse(finished.stdout).status, 'review');
  assert.equal(JSON.parse(finished.stdout).pullRequestUrl, undefined);
  assert.equal(JSON.parse(fs.readFileSync(f.db)).status, 'review');
});
