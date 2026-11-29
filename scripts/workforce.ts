/** Trusted operator/agent CLI. No model or arbitrary shell code is executed by the app. */
import fs from 'node:fs';
import {recordWorkProgress} from '../src/lib/workforce/progress';
import { prisma } from '../src/lib/db';
import { initializeWorkforce, workforceSnapshot, setWorkforceControl, scheduleWorkforceDay, claimEngineeringWork, createWorkforceItem, updateWorkforceItem } from '../src/lib/workforce/store';

async function main() {
  const command = process.argv[2] ?? 'status';
  const actor = process.env.WORKFORCE_ACTOR ?? 'Daily engineering agent';
  const read = () => {
    const encoded = process.argv.indexOf('--base64');
    return JSON.parse(encoded >= 0 ? Buffer.from(process.argv[encoded + 1], 'base64').toString('utf8') : fs.readFileSync(process.argv[3] ?? 0, 'utf8'));
  };
  if (command === 'init') return initializeWorkforce();
  if (command === 'enable') return setWorkforceControl(true);
  if (command === 'pause') return setWorkforceControl(false);
  if (command === 'schedule') return scheduleWorkforceDay();
  if (command === 'claim') return claimEngineeringWork(actor);
  if (command === 'create') return createWorkforceItem(read(), actor);
  if (command === 'progress') return recordWorkProgress(read(), actor);
  if (command === 'update') return updateWorkforceItem(read(), actor);
  const snapshot = await workforceSnapshot();
  if (command === 'list') return snapshot.items.filter(x => x.status !== 'done').slice(0,50);
  if (command === 'questions') return snapshot.items.filter(x => x.status === 'needs_input');
  if (command === 'status') return { control: snapshot.control, days: snapshot.days, counts: snapshot.counts, jobs: snapshot.jobs };
  throw Error('Use status, list, questions, init, enable, pause, schedule, claim, create, progress, or update.');
}
main().then(result => console.log(JSON.stringify(result, null, 2))).catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }).finally(() => prisma.$disconnect());
