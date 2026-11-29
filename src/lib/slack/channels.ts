import { answerCallQuestion, type CallContext } from '@/lib/workforce/call-conversation';
import { callReportCommand } from '@/lib/workforce/calls';
import { workforceReader } from '@/lib/workforce/notifications';
import { workforceScope } from '@/lib/workforce/scope';
const ids=(value:string|undefined)=>new Set((value??'').split(',').map(x=>x.trim()).filter(Boolean));
export const isCallsChannel=(channelId:string)=>ids(process.env.SLACK_CALLS_CHANNEL_IDS).has(channelId);
export const isAllowedChannel=(channelId:string)=>isCallsChannel(channelId)||ids(process.env.SLACK_ALLOWED_CHANNEL_IDS).has(channelId);

/** Restrict calls channels before general workforce/agent routing can mutate work or read other topics. */
export async function callsChannelReply(channelId:string,userId:string,text:string,context?:CallContext):Promise<string|null>{
 if(!isCallsChannel(channelId))return null;
 if(!ids(process.env.SLACK_ALLOWED_USER_IDS).has(userId)||!workforceReader(userId))return 'Your Slack account is not enabled for Glass contact reports.';
 const command=text.replace(/<@[A-Z0-9]+>/g,' ').trim().replace(/^workforce\s*:?\s*/i,'');
 if(/^(?:calls(?:\s+\d{4}-\d{2}-\d{2})?(?:\s+page\s+\d+)?|call\s+\S+)$/i.test(command))return callReportCommand(workforceScope(),command);
 return answerCallQuestion(workforceScope(),text.replace(/<@[A-Z0-9]+>/g,' ').trim(),userId,context);
}
