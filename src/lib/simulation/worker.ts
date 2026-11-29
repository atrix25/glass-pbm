import { tickCustomerTest } from './customer-lab';
import { prisma } from '@/lib/db';
import { environmentId } from './store';
import { runBusinessTask, scheduleSimulation, seedSimulationDay } from './runtime';
import { runConversation } from './conversations';
const sleep=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
/** Independent loops: provider latency never serializes claim scheduling. */
export function startSimulationLoops(){
 let stopped=false;
 const guarded=async(name:string,work:()=>Promise<unknown>,delay:number)=>{while(!stopped){try{await work();}catch(error){console.error(`[simulation:${name}]`,error instanceof Error?error.message:'failed');}await sleep(delay);}};
 const business=guarded('business',async()=>{await scheduleSimulation();for(let i=0;i<20;i++)if(!await runBusinessTask())break;},2000);
 const seed=guarded('seed',async()=>{const env=await prisma.simulationEnvironment.findUnique({where:{id:environmentId()}});if(env&&env.seedThrough<90)await seedSimulationDay();},5000);
 const customerTests=guarded('customer-tests',()=>tickCustomerTest(),1000);
 const conversations=guarded('conversations',()=>runConversation(),1000);
 return {stop:()=>{stopped=true;},done:Promise.all([business,seed,conversations,customerTests])};
}
