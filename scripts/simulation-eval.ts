import { mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { adjudicate } from '../src/lib/engine/adjudicate';
import { claimContext, expectedClaim, verifyClaim, scenarios, type Scenario } from '../src/lib/simulation/domain';
import fixture from '../scenarios/simulation/v1.json';
import { parseArgs } from 'node:util';
import { dirname, resolve } from 'node:path';
async function main(){
 const { values } = parseArgs({ options: { output: { type: 'string', default: 'exports/simulation-evaluation.json' } } });
 const output = resolve(values.output!);
 const results=fixture.cases.map(test=>{
  if(!scenarios.includes(test.id as Scenario))throw Error(`Unknown fixture ${test.id}`);
  const input=claimContext(new Date(test.at),{number:test.memberNumber,name:'Fictional evaluation member',employer:1,personCode:'01',oop:0,deductible:0,year:'2026',fills:[]},test.id as Scenario);
  const expected=expectedClaim(input),actual=adjudicate(input),findings=verifyClaim(actual,expected);
  if(JSON.stringify({reject:expected.reject,allowedCents:expected.allowed,memberCents:expected.member,planCents:expected.plan})!==JSON.stringify(test.expectation))findings.push('Independent calculation differs from the immutable fixture label.');
  return {caseId:test.id,version:test.version,input,expectation:test.expectation,actual,findings,passed:findings.length===0};
 });
 const files=['src/lib/simulation/domain.ts','src/lib/simulation/business.ts','src/lib/simulation/claims.ts','src/lib/simulation/finance.ts','src/lib/simulation/conversations.ts','scenarios/simulation/v1.json'];
 const report={suite:fixture.suite,version:fixture.version,scope:'Contract adjudication fixtures; persisted workflows and AI handling have separate integration tests.',sourceHashes:Object.fromEntries(files.map(path=>[path,createHash('sha256').update(readFileSync(path)).digest('hex')])),caseCount:results.length,passed:results.filter(r=>r.passed).length,failed:results.filter(r=>!r.passed).length,results};
 await mkdir(dirname(output),{recursive:true});await writeFile(output,JSON.stringify(report,null,2)+'\n');
 console.log(`${report.passed}/${report.caseCount} contract scenarios passed. ${output}`);process.exitCode=report.failed?1:0;
}
main().catch(error=>{console.error(error instanceof Error?error.message:'Evaluation failed');process.exitCode=2;});
