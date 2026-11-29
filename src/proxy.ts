import { NextResponse, type NextRequest } from "next/server";
import { authMode } from "@/lib/config";
import {
  DEMO_SESSION_COOKIE,
  validBasicHeader,
  validDemoSession,
} from "@/lib/demo-auth";

// Production gate: session cookie or API key. Basic auth remains available for
// DEMO_FEATURES / AUTH_MODE=basic. /api/health and /api/health/live stay open.

const SESSION_COOKIE = "glass_session";

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function proxy(request: NextRequest) {
  // The product landing page and its role picker are public; destinations stay gated.
  if (request.nextUrl.pathname === "/") return NextResponse.next();

  const mode = authMode();
  if (mode === "open") return NextResponse.next();

  // Service API key for POS / switch adapters (Bearer or X-Api-Key).
  const apiKey =
    request.headers.get("x-api-key") ??
    (request.headers.get("authorization")?.startsWith("Bearer glass_")
      ? request.headers.get("authorization")!.slice(7)
      : null);
  if (apiKey && process.env.SERVICE_API_KEY) {
    if (constantTimeEqual(apiKey, process.env.SERVICE_API_KEY)) {
      return NextResponse.next();
    }
  }

  if (mode === "basic") {
    const expected = process.env.DEMO_PASSWORD;
    if (!expected) return NextResponse.next();
    if (
      validBasicHeader(request.headers.get("authorization")) ||
      validDemoSession(request.cookies.get(DEMO_SESSION_COOKIE)?.value)
    ) {
      return NextResponse.next();
    }
    if (request.nextUrl.pathname.startsWith("/api/")) {
      return NextResponse.json(
        { error: "Authentication required." },
        { status: 401 },
      );
    }
    const login = new URL("/login", request.url);
    login.searchParams.set(
      "next",
      request.nextUrl.pathname + request.nextUrl.search,
    );
    return NextResponse.redirect(login);
  }

  // session | oidc — cookie present is enough at the edge; route handlers
  // resolve the user against Postgres. Missing cookie → login.
  const token = request.cookies.get(SESSION_COOKIE)?.value;
  if (token) return NextResponse.next();

  if (request.nextUrl.pathname.startsWith("/api/")) {
    return NextResponse.json(
      { error: "Authentication required." },
      { status: 401 },
    );
  }

  const login = new URL("/login", request.url);
  login.searchParams.set("next", request.nextUrl.pathname + request.nextUrl.search);
  return NextResponse.redirect(login);
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|api/health|api/health/live|api/slack/events|login|api/auth).*)",
  ],
};
