import { createHmac, timingSafeEqual } from "node:crypto";
import { prisma } from "@/lib/db";

export const runtime = "nodejs";
export const maxDuration = 10;

function validSlackSignature(request: Request, rawBody: string): boolean {
  const secret = process.env.SLACK_SIGNING_SECRET;
  const timestamp = request.headers.get("x-slack-request-timestamp");
  const signature = request.headers.get("x-slack-signature");
  if (!secret || !timestamp || !signature || !/^v0=[a-f0-9]{64}$/i.test(signature)) {
    return false;
  }
  const seconds = Number(timestamp);
  if (!Number.isFinite(seconds) || Math.abs(Date.now() / 1000 - seconds) > 60 * 5) {
    return false;
  }
  const expected = `v0=${createHmac("sha256", secret)
    .update(`v0:${timestamp}:${rawBody}`)
    .digest("hex")}`;
  const a = Buffer.from(signature, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function ack() {
  return new Response(null, { status: 200 });
}

export async function POST(request: Request) {
  const rawBody = await request.text();
  if (rawBody.length > 100_000) return new Response("Payload too large", { status: 413 });

  // Slack sends this challenge when first validating the Events API URL. The
  // signing secret is only available after the app is created, so this
  // side-effect-free handshake must work before SLACK_SIGNING_SECRET is set.
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }
  if (body.type === "url_verification" && typeof body.challenge === "string") {
    return new Response(body.challenge, {
      status: 200,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  if (!validSlackSignature(request, rawBody)) {
    return new Response("Invalid Slack signature", { status: 401 });
  }
  if (body.type !== "event_callback" || typeof body.event_id !== "string") return ack();

  const event = body.event as Record<string, unknown> | undefined;
  if (!event || (event.type !== "app_mention" && event.type !== "message")) return ack();
  if (event.type === "message" && event.channel_type !== "im") return ack();
  if (event.subtype || event.bot_id || typeof event.user !== "string") return ack();
  if (
    typeof event.channel !== "string" ||
    typeof event.ts !== "string" ||
    typeof event.text !== "string" ||
    !event.text.trim()
  ) return ack();

  const threadTs = typeof event.thread_ts === "string" ? event.thread_ts : event.ts;
  try {
    await prisma.$transaction(async (tx) => {
      await tx.slackEvent.create({
        data: {
          eventId: body.event_id as string,
          channelId: event.channel as string,
          channelType: typeof event.channel_type === "string" ? event.channel_type : "channel",
          userId: event.user as string,
          text: (event.text as string).slice(0, 8000),
          threadTs,
          messageTs: event.ts as string,
        },
      });
      await tx.job.create({
        data: {
          type: "slack_message",
          payload: JSON.stringify({ eventId: body.event_id }),
          maxAttempts: 3,
        },
      });
    });
  } catch (error) {
    // Slack retries event deliveries. A duplicate event ID has already been
    // queued, so acknowledge it; other database failures should trigger retry.
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "P2002"
    ) return ack();
    throw error;
  }
  return ack();
}
