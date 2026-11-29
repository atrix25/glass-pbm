import { redirect } from 'next/navigation';
import { AgentDashboardWorkspace } from '@/components/agent-dashboard-workspace';
export default async function AgentDashboardPage({searchParams}:{searchParams:Promise<{status?:string;item?:string}>}){
  const {status,item}=await searchParams;
  if(!item&&status&&['working','questions','review','overdue'].includes(status))redirect(`/workforce/tasks?status=${status}`);
  return <AgentDashboardWorkspace/>;
}
