import { callsChannelReply } from './channels';
import "server-only";

import { z } from "zod";
import { answerDataQuestion } from "@/lib/agents/data-agent/agent";
import { answerMember } from "@/lib/agents/member-service/agent";
import { runIntake } from "@/lib/agents/pa-intake/agent";
import { runAppealDraft } from "@/lib/agents/appeals/agent";
import { runResolver } from "@/lib/agents/eligibility/agent";
import { runTriage } from "@/lib/agents/integrity/agent";
import { runPlanDesign } from "@/lib/agents/plan-design/agent";
import { judge } from "@/lib/agents/brain";
import { resolveClock } from "@/lib/clock";
import { prisma } from "@/lib/db";
import { startRun } from "@/lib/agents/runtime";
import { formatCents } from "@/lib/money";
import { workforceSlackCommand } from '@/lib/workforce/slack';

type TeamRole = "coordinator" | "chief" | "project" | "research";
type PbmRole = "data" | "pa" | "appeal" | "eligibility" | "integrity" | "plan" | "member";
const PBM_ROLES: PbmRole[] = ["data", "pa", "appeal", "eligibility", "integrity", "plan", "member"];

function isPbmRole(role: TeamRole | PbmRole): role is PbmRole {
  return PBM_ROLES.includes(role as PbmRole);
}

const TEAM_ROLES: Record<TeamRole, { id: string; name: string; system: string }> = {
  coordinator: {
    id: "team-coordinator",
    name: "Glass Coordinator",
    system:
      "You are Glass Coordinator, a team assistant for the Glass PBM project. Help the user make progress and identify the next concrete step. If PBM information is not present in the supplied conversation, say to send the request again starting with `pbm:` so the PBM data agent can answer from Glass's ledger. Do not claim to have changed files, assigned people, sent messages, or completed work. Use only conversation context and general knowledge; clearly ask for missing project facts.",
  },
  chief: {
    id: "team-chief-of-staff",
    name: "Chief of Staff",
    system:
      "You are the Glass Chief of Staff assistant. Turn user-supplied notes and decisions into concise briefs, decisions, risks, and action items. Do not invent attendees, decisions, owners, due dates, or claim access to calendars or meetings. Mark missing owners and dates as unassigned.",
  },
  project: {
    id: "team-project-coordinator",
    name: "Project Coordinator",
    system:
      "You are the Glass Project Coordinator. Break requests into deliverables, dependencies, risks, and a concise status update. Do not claim to update a project system, assign people, or know current status unless the user supplied it. Ask for the smallest missing fact needed to make the plan actionable.",
  },
  research: {
    id: "team-research-briefing",
    name: "Research and Briefing",
    system:
      "You are Glass Research and Briefing. Synthesize information the user supplies and distinguish sourced facts from inference. You cannot browse the web or open links in this Slack runtime. If a request depends on a link or current fact, ask the user to paste the relevant source or use a connected research workflow.",
  },
};

const RESPONSE_SCHEMA = z.object({ text: z.string().min(1).max(8000) });

function routeMessage(input: string): { role: TeamRole | PbmRole; prompt: string } {
  const cleaned = input.replace(/<@[A-Z0-9]+>/g, " ").trim();
  const match = cleaned.match(/^(pbm|data|chief|project|research|team|pa|appeal|eligibility|integrity|plan|member)\s*[:,-]?\s*/i);
  if (!match) {
    const looksLikePbmQuestion = /\b(claims?|rebates?|formulary|prior auth|eligibility|MAC appeal|pharmacy benefit|plan paid|settlement|contract guarantee)\b/i.test(cleaned);
    return { role: looksLikePbmQuestion ? "data" : "coordinator", prompt: cleaned };
  }
  const tag = match[1].toLowerCase();
  const role: TeamRole | PbmRole =
    tag === "pbm" || tag === "data"
      ? "data"
      : tag === "pa" || tag === "appeal" || tag === "eligibility" || tag === "integrity" || tag === "plan" || tag === "member"
        ? tag
      : tag === "chief"
        ? "chief"
        : tag === "project"
          ? "project"
          : tag === "research"
            ? "research"
            : "coordinator";
  const prompt = cleaned.slice(match[0].length).trim();
  return { role, prompt: role === "plan" && !prompt ? "Analyze current plan trend." : prompt };
}

function splitIdAndText(prompt: string): { id: string; rest: string } | null {
  const match = prompt.trim().match(/^([A-Za-z0-9_-]+)(?:\s+|\s*\|\s*)([\s\S]*)$/);
  return match ? { id: match[1], rest: match[2].trim() } : null;
}

async function answerPbmSpecialist(role: Exclude<PbmRole, "data">, prompt: string): Promise<string> {
  if (role === "plan") {
    const clock = resolveClock(null);
    const run = await runPlanDesign({ clock, persist: true });
    if (!run) return "The plan design agent does not have enough completed plan-year history to compare trend periods yet.";
    const recommendation = run.result.recommendation;
    return [
      `Plan design analysis: ${run.result.driver.label}`,
      recommendation
        ? `Candidate: ${recommendation.name}. Net system saving: ${formatCents(recommendation.netSystemSavingCents)}; members paying more: ${recommendation.membersPayingMore}; fills that would reject: ${recommendation.fillsThatWouldReject}.`
        : "No candidate passed the agent's disruption and savings screens.",
      run.result.caution ?? "This is a proposal for review; it does not change a benefit.",
      "Open the plan-design run in Glass before making a decision.",
    ].join("\n\n");
  }

  if (role === "member") {
    const args = splitIdAndText(prompt);
    if (!args || !args.rest) return "Use `member: <member-id> | <question>` to ask the member-service agent.";
    const result = await answerMember({ question: args.rest, memberId: args.id });
    return [
      ...result.paragraphs,
      result.handoff ? `Needs a person: ${result.handoff}` : "",
    ].filter(Boolean).join("\n\n").slice(0, 8000);
  }

  const args = splitIdAndText(prompt);
  if (!args) {
    const usage: Record<Exclude<PbmRole, "data" | "plan" | "member">, string> = {
      pa: "Use `pa: <request-id>` to run prior-authorization intake.",
      appeal: "Use `appeal: <appeal-id>` to draft a MAC appeal response.",
      eligibility: "Use `eligibility: <transaction-id>` to resolve an eligibility reject.",
      integrity: "Use `integrity: <signal-id>` to triage an integrity signal.",
    };
    return usage[role];
  }

  if (role === "pa") {
    const { result } = await runIntake({ paId: args.id });
    const fields = result.extracted.map((field) =>
      `• ${field.key}: ${field.value ?? "not supported by the note"}${field.quote ? ` — “${field.quote}”` : ""}`,
    );
    return [
      "PA intake package prepared for review.",
      result.escalationReason ?? "Answers were prepared from the submitted note and history.",
      ...fields,
      "This agent fills the answer set; it does not approve or deny the request. Review the request and criteria path in Glass.",
    ].join("\n\n").slice(0, 8000);
  }
  if (role === "appeal") {
    const { result } = await runAppealDraft({ appealId: args.id });
    return [`MAC appeal draft: ${result.recommendation}`, result.letter, "A pharmacist must review and sign it; nothing was sent."].join("\n\n").slice(0, 8000);
  }
  if (role === "eligibility") {
    const { result } = await runResolver({ transactionId: args.id });
    return [
      result.diagnosis,
      result.correction ? `Proposed correction: ${result.correction}` : "No correction could be supported.",
      `Action: ${result.action}${result.heldForPerson ? " (held for a person)" : ""}`,
      `Field changes: ${JSON.stringify(result.patch)}`,
    ].join("\n\n").slice(0, 8000);
  }
  const { result } = await runTriage({ signalId: args.id });
  return [
    result.narrative,
    `Alternative explanation: ${result.alternative}`,
    `Recommendation: ${result.recommendation}`,
    `Suggested action: ${result.action} (a person reviews consequential action)`,
    ...result.timeline.slice(0, 8).map((item) => `• ${item.date} — ${item.label}: ${item.detail}`),
  ].join("\n\n").slice(0, 8000);
}

export async function answerSlackMessage(input: {
  eventId: string;
  channelId: string;
  threadTs: string;
  userId: string;
  text: string;
}): Promise<string> {
  const generalAllowlist = new Set(
    (process.env.SLACK_ALLOWED_USER_IDS ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  );
  if (!generalAllowlist.has(input.userId)) {
    return "This Glass agent is not enabled for your Slack account yet. Ask a workspace administrator to grant access.";
  }

  const callsReply = await callsChannelReply(input.channelId, input.userId, input.text, {eventId:input.eventId,channelId:input.channelId,threadTs:input.threadTs});
  if (callsReply !== null) return callsReply;

  const workforceReply = await workforceSlackCommand(input.text, input.userId, {eventId:input.eventId,channelId:input.channelId,threadTs:input.threadTs});
  if (workforceReply !== null) return workforceReply;
  const routed = routeMessage(input.text);
  if (!routed.prompt) {
    return "Tell me what you need. Try `pbm:` for analytics, `pa: <id>`, `appeal: <id>`, `eligibility: <id>`, `integrity: <id>`, or `plan:` for PBM work; `chief:`, `project:`, or `research:` for team assistants.";
  }

  if (isPbmRole(routed.role)) {
    const pbmAllowlist = new Set(
      (process.env.SLACK_PBM_ALLOWED_USER_IDS ?? "")
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean),
    );
    if (!pbmAllowlist.has(input.userId)) {
      return "Your Slack account can use team assistants, but it is not enabled for PBM data. Ask an administrator to grant the appropriate Glass role.";
    }
    if (routed.role !== "data") return answerPbmSpecialist(routed.role, routed.prompt);
    const clock = resolveClock(null);
    const result = await answerDataQuestion({
      question: routed.prompt,
      clock,
      at: clock.now,
    });
    const citations = result.citations
      .slice(0, 5)
      .map((citation) => `• ${citation.title}${citation.locator ? ` — ${citation.locator}` : ""}`);
    return [
      ...result.paragraphs,
      result.handoff ? `\nNeeds a person: ${result.handoff}` : "",
      citations.length ? `\nSources:\n${citations.join("\n")}` : "",
    ]
      .filter(Boolean)
      .join("\n\n")
      .slice(0, 8000);
  }

  const role = TEAM_ROLES[routed.role];
  const run = await startRun({
    agentId: role.id,
    goal: routed.prompt,
    subject: { type: "SlackThread", id: `${input.channelId}:${input.threadTs}` },
  });
  if (!process.env.OPENAI_API_KEY) {
    const message = `${role.name} is configured, but an OpenAI API key is not set for this Glass deployment yet.`;
    run.refuse(message, "General team assistants require the configured language model.");
    await run.finish("Refused", message);
    return message;
  }

  const history = await prisma.slackEvent.findMany({
    where: {
      channelId: input.channelId,
      threadTs: input.threadTs,
      status: "sent",
      eventId: { not: input.eventId },
    },
    orderBy: { createdAt: "desc" },
    take: 8,
    select: { userId: true, text: true, replyText: true },
  });
  const context = history
    .reverse()
    .flatMap((message) => [
      `Team member: ${message.text}`,
      ...(message.replyText ? [`Glass: ${message.replyText}`] : []),
    ])
    .join("\n")
    .slice(-10000);

  const thought = await judge({
    agentId: role.id,
    system: role.system,
    timeoutMs: 45_000,
    prompt: `Recent thread context:\n${context || "(none)"}\n\nNew request:\n${routed.prompt}`,
    schema: RESPONSE_SCHEMA,
    fallback: () => ({
      text: `${role.name} could not reach its language model. Please try again shortly.`,
    }),
  });
  run.absorb(
    thought,
    "Respond to the Slack request using only supplied thread context and the agent's written scope.",
    `${role.name} answered in Slack`,
    { message: thought.value.text, threadTs: input.threadTs },
  );
  await run.finish(thought.brain === "model" ? "Completed" : "Escalated", thought.fallbackReason ?? `${role.name} replied in Slack.`);
  return (thought.fallbackReason ? `${role.name}: ${thought.fallbackReason}` : thought.value.text).slice(0, 8000);
}
