import { parseArgs } from 'node:util';
import { prisma } from '../src/lib/db';
import { initializeSimulation, configureSimulation, retrySimulationTask } from '../src/lib/simulation/store';
import { seedSimulationDay, scheduleSimulation, runBusinessTask } from '../src/lib/simulation/runtime';
import { simulationSnapshot, simulationDetail } from '../src/lib/simulation/queries';
import { startSimulationLoops } from '../src/lib/simulation/worker';
import { runResilienceDrill } from '../src/lib/simulation/resilience';
async function main(){
 const {positionals,values}=parseArgs({allowPositionals:true,options:{claims:{type:'string'},contacts:{type:'string'}}});
 const [action,id]=positionals;
 switch(action){
  case 'init': console.log(JSON.stringify(await initializeSimulation()));break;
  case 'seed': await initializeSimulation();for(let i=0;i<90;i++){const result=await seedSimulationDay();if(result.complete)break;}console.log('Ninety representative historical days seeded; historical conversations are not fabricated.');break;
  case 'enable':case 'pause':console.log(JSON.stringify(await configureSimulation({enabled:action==='enable',...(values.claims?{claimsPerMinute:Number(values.claims)}:{}),...(values.contacts?{contactsPerMinute:Number(values.contacts)}:{})})));break;
  case 'status':console.log(JSON.stringify(await simulationSnapshot(),null,2));break;
  case 'resilience':console.log(JSON.stringify(await runResilienceDrill(),null,2));break;
  case 'detail':if(!id)throw Error('Record ID required.');console.log(JSON.stringify(await simulationDetail(id),null,2));break;
  case 'retry':if(!id)throw Error('Task ID required.');console.log(JSON.stringify(await retrySimulationTask(id)));break;
  case 'tick':console.log(JSON.stringify(await scheduleSimulation()));for(let i=0;i<100;i++)if(!await runBusinessTask())break;break;
  case 'worker':{const loops=startSimulationLoops();for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>loops.stop());await loops.done;break;}
  default:throw Error('Usage: npm run simulation -- init|seed|enable|pause|status|resilience|detail ID|retry ID|tick|worker [--claims 10 --contacts 1]');
 }
}
main().catch(error=>{console.error(error instanceof Error?error.message:'Simulation command failed');process.exitCode=1;}).finally(()=>prisma.$disconnect());
