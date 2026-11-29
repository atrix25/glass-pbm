#!/usr/bin/env node
/** Operate the live queue without copying database or Slack credentials locally. */
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const command = process.argv[2] ?? 'status';
const allowed = new Set(['status', 'list', 'questions', 'init', 'enable', 'pause', 'schedule', 'claim', 'create', 'update', 'progress']);
if (!allowed.has(command)) throw Error('Unsupported workforce command.');
let remote = `node --conditions=react-server --import tsx /app/scripts/workforce.ts ${command}`;
if (command === 'create' || command === 'update' || command === 'progress') {
  const contents = fs.readFileSync(process.argv[3] ?? 0, 'utf8');
  JSON.parse(contents); // Validate before invoking the remote process.
  if (Buffer.byteLength(contents) > 60000) throw Error('Queue payload too large.');
  // Base64 has no shell metacharacters. No caller-supplied text enters shell syntax.
  remote += ` --base64 ${Buffer.from(contents).toString('base64')}`;
}
const result = spawnSync('fly', ['ssh', 'console', '-a', 'glass-pbm-demo', '-g', 'worker', '-C', remote], { stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
