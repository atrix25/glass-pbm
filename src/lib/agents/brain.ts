/**
 * The reasoning layer, and the seam that keeps it honest.
 *
 * Every agent in this system asks a brain to make a judgement: which facts a
 * chart note contains, which of three benefit changes to recommend, whether a
 * pattern of fills reads as shopping or as a family filling at one pharmacy.
 * Those are judgements, and a language model is good at them.
 *
 * None of them is a calculation. No brain in this file is ever asked what a
 * claim costs, what a rebate is worth, or whether a criterion is met. Those
 * come back from tools that read the book, and the invariant suite checks that
 * the numbers an agent reports match the numbers the tools returned.
 *
 * The brain is pluggable for a practical reason. When a key or budget is unavailable, an agent surface that goes blank is not a
 * demonstration of anything. So each agent supplies a scripted planner that
 * produces the same shape as the model would, and every step records which one
 * actually ran. Nothing in the UI pretends a scripted step was a model step.
 */

import { z } from "zod";
import { MODEL, MAX_OUTPUT_TOKENS } from "@/lib/model-budget/policy";
import { budgetedTransport } from "@/lib/model-budget/transport";

export type BrainKind = "model" | "deterministic";

export interface BrainUsage {
  inputTokens: number;
  outputTokens: number;
  costMillicents: number;
}

export interface Thought<T> {
  value: T;
  brain: BrainKind;
  model: string | null;
  usage: BrainUsage;
  elapsedMs: number;
  fallbackReason?: string;
  budgetBlocked?: boolean;
  reservationId?: string;
}

const NO_USAGE: BrainUsage = {
  inputTokens: 0,
  outputTokens: 0,
  costMillicents: 0,
};

export function modelAvailable(): boolean {
  return Boolean(process.env.OPENAI_API_KEY);
}

export function brainLabel(): string {
  return modelAvailable() ? MODEL : "scripted planner";
}

/**
 * Ask for a structured judgement.
 *
 * `fallback` is not an error path. It is the same judgement, reached by rules
 * the agent's author wrote down, and for several of these agents it is what
 * runs in production anyway: extraction from a templated fax does not need a
 * model, and saying otherwise would be the kind of AI-washing this whole
 * project exists to argue against.
 */
export async function judge<T>(opts: {
  system: string;
  agentId: string;
  timeoutMs?: number;
  prompt: string;
  schema: z.ZodType<T>;
  fallback: () => T | Promise<T>;
}): Promise<Thought<T>> {
  const started = Date.now();

  if (!modelAvailable()) {
    const value = await opts.fallback();
    return {
      value,
      brain: "deterministic",
      model: null,
      usage: NO_USAGE,
      elapsedMs: Date.now() - started,
    };
  }

  const budget = budgetedTransport(opts.agentId);
  try {
    // Load the provider only when a model judgement is requested.
    const { generateObject } = await import("ai");
    const { createOpenAI } = await import("@ai-sdk/openai");
    const openai = createOpenAI({ fetch: budget.fetch });
    const res = await generateObject({
      model: openai(MODEL),
      system: opts.system,
      prompt: opts.prompt,
      schema: opts.schema as z.ZodType<T> & z.ZodTypeAny,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      maxRetries: 0,
      abortSignal: AbortSignal.timeout(Math.min(opts.timeoutMs ?? 45000, 60000)),
    });
    const inputTokens = res.usage?.inputTokens ?? 0;
    const outputTokens = res.usage?.outputTokens ?? 0;
    return {
      value: res.object as T,
      brain: "model",
      reservationId: budget.report.reservationId,
      model: MODEL,
      usage: {
        inputTokens,
        outputTokens,
        costMillicents: Math.ceil((budget.report.accountedMicros ?? 0) / 10),
      },
      elapsedMs: Date.now() - started,
    };
  } catch {
    // A model that is unreachable or returns something off-schema does not get
    // to stop the work. The scripted planner answers and the step says so.
    const value = await opts.fallback();
    return {
      value,
      brain: "deterministic",
      model: null,
      usage: { inputTokens: budget.report.inputTokens ?? 0, outputTokens: budget.report.outputTokens ?? 0, costMillicents: Math.ceil((budget.report.accountedMicros ?? 0) / 10) },
      budgetBlocked: budget.report.blocked,
      fallbackReason: budget.report.reason ?? "Model response unavailable or failed schema validation.",
      reservationId: budget.report.reservationId,
      elapsedMs: Date.now() - started,
    };
  }
}
