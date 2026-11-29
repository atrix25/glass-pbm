#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { checked, command } from './core.mjs';

export function classifyLint(reports, changed, configurationChanged = false) {
  const changedSet = new Set(changed), blocking = [], baseline = [];
  for (const report of reports) {
    for (const message of report.messages) {
      if (message.severity !== 2) continue;
      const finding = { file: report.file, rule: message.ruleId, line: message.line, message: message.message };
      // Parse failures cannot safely be classified as historic lint debt.
      (configurationChanged || changedSet.has(report.file) || message.fatal ? blocking : baseline).push(finding);
    }
  }
  return { passed: !blocking.length, blocking, baseline,
    warnings: reports.reduce((sum, report) => sum + report.messages.filter(m => m.severity === 1).length, 0) };
}

export function lintRegression(root, base, output) {
  const baseSha = checked(root, 'git', ['rev-parse', '--verify', base + '^{commit}']);
  checked(root, 'git', ['merge-base', '--is-ancestor', baseSha, 'HEAD']);
  if (checked(root, 'git', ['status', '--porcelain'])) throw Error('Lint regression requires clean, committed source.');
  const tracked = checked(root, 'git', ['ls-files', '-z']).split('\0').filter(file => /\.(?:[cm]?[jt]s|[jt]sx)$/.test(file));
  const changed = checked(root, 'git', ['diff', '--name-only', '-z', baseSha, 'HEAD']).split('\0').filter(Boolean);
  const configurationChanged = changed.some(file => /(^|\/)(eslint\.config\.[^/]+|\.eslintrc[^/]*|\.eslintignore|tsconfig[^/]*\.json|package(?:-lock)?\.json)$/.test(file));
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const rawFile = output + '.raw.json';
  const result = command(root, process.execPath, ['node_modules/eslint/bin/eslint.js', '--format', 'json', '--output-file', rawFile, '--', ...tracked]);
  if (![0, 1].includes(result.code) || result.error || result.signal) throw Error('ESLint execution failed: ' + (result.error ?? result.stderr));
  const raw = JSON.parse(fs.readFileSync(rawFile, 'utf8'));
  if (!Array.isArray(raw) || !raw.length) throw Error('ESLint returned no source results.');
  const reports = raw.map(report => ({ file: path.relative(root, report.filePath), messages: report.messages }));
  if (reports.some(report => !tracked.includes(report.file))) throw Error('ESLint returned a file outside the tracked source set.');
  const classified = classifyLint(reports, changed, configurationChanged);
  if (result.code === 1 && !classified.blocking.length && !classified.baseline.length) throw Error('ESLint failed without a classified error.');
  const artifact = { baseSha, headSha: checked(root, 'git', ['rev-parse', 'HEAD']), checkedFiles: tracked.length,
    changed, configurationChanged, ...classified,
    scope: 'All tracked source linted. Errors in changed files, configuration changes and fatal parse errors block. Existing errors in unchanged source are retained, not called clean.' };
  fs.writeFileSync(output, JSON.stringify(artifact, null, 2) + '\n');
  return artifact;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const { values } = parseArgs({ options: { base: { type: 'string' }, output: { type: 'string' } } });
    if (!values.base || !values.output) throw Error('Use --base COMMIT --output FILE.');
    const result = lintRegression(process.cwd(), values.base, path.resolve(values.output));
    console.log(JSON.stringify({ passed: result.passed, blocking: result.blocking.length, baseline: result.baseline.length,
      warnings: result.warnings, checkedFiles: result.checkedFiles, artifact: path.resolve(values.output) }));
    process.exitCode = result.passed ? 0 : 1;
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
