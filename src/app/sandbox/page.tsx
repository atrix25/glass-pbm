"use client";

import { useState, type FormEvent } from "react";
import { ArrowRight, FlaskConical, RotateCcw } from "lucide-react";
import { Card } from "@/components/ui";
import { TraceViewer } from "@/components/trace-viewer";
import {
  nextDate,
  paidFills,
  processFill,
  products,
  reverseLast,
  type SandboxClaim,
  type SandboxFill,
} from "@/lib/engine/sandbox";
import {
  PRICING_ARM_LABEL,
  REJECT_MEMBER_EXPLANATION,
} from "@/lib/engine/types";
import { formatCents } from "@/lib/money";
import { SOURCES } from "@/lib/sources";

const sources = Object.fromEntries(SOURCES.map((s) => [s.id, s]));
const field =
  "mt-1 block w-full min-w-0 rounded-lg border bg-white p-2.5 text-sm font-normal text-ink-900 focus:outline-glass-600";

function status(claim: SandboxClaim) {
  if (claim.reversed) return "Reversed";
  return claim.outcome.responseStatus === "P" ? "Paid" : "Rejected";
}

function Decision({ claim }: { claim: SandboxClaim }) {
  const { fill, outcome, reversed } = claim;
  const code = outcome.rejectCodes[0];
  const total = outcome.totalAllowedCents;
  return (
    <Card className="p-5 sm:p-6">
      <div role="status">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2
            className={
              code
                ? "text-xl font-semibold text-negative"
                : "text-xl font-semibold text-glass-800"
            }
          >
            {status(claim)}
            {code && " · " + code}
          </h2>
          <span className="text-sm text-ink-600">{fill.date}</span>
        </div>
        <p className="mt-1 text-sm">
          {products[fill.product].name} · {fill.quantity} tablets · {fill.days}{" "}
          days
        </p>
        {code ? (
          <div className="mt-5 rounded-lg bg-red-50 p-4 text-sm text-red-900">
            <strong>{outcome.rejectMessage}</strong>
            <p className="mt-1">
              {code === "79"
                ? outcome.trace.at(-1)?.detail
                : REJECT_MEMBER_EXPLANATION[code]}
            </p>
          </div>
        ) : (
          <>
            {reversed && (
              <p className="mt-4 text-sm">
                Original amounts below no longer count toward the member’s
                history.
              </p>
            )}
            <div className="mt-5 rounded-xl bg-glass-950 p-5 text-white">
              <div className="text-sm text-glass-100">Total allowed</div>
              <div className="mt-1 text-3xl font-semibold">
                {formatCents(total)}
              </div>
              <div className="my-4 h-2 overflow-hidden rounded-full bg-glass-600">
                <div
                  className="h-full bg-glass-200"
                  style={{
                    width:
                      (total ? (100 * outcome.patientPayCents) / total : 0) +
                      "%",
                  }}
                />
              </div>
              <div className="flex flex-wrap justify-between gap-2 text-sm">
                <span>
                  Member <b>{formatCents(outcome.patientPayCents)}</b>
                </span>
                <span>
                  Plan <b>{formatCents(outcome.planPaidCents)}</b>
                </span>
              </div>
            </div>
            <dl className="mt-5 space-y-2 text-sm">
              <div className="flex justify-between">
                <dt>Ingredient cost</dt>
                <dd>{formatCents(outcome.allowedIngredientCostCents)}</dd>
              </div>
              <div className="flex justify-between">
                <dt>Dispensing fee</dt>
                <dd>{formatCents(outcome.allowedDispensingFeeCents)}</dd>
              </div>
              <div className="flex flex-wrap justify-between gap-2 border-t pt-3">
                <dt>Price set by</dt>
                <dd className="font-semibold">
                  {outcome.pricing &&
                    PRICING_ARM_LABEL[outcome.pricing.winningArm]}
                </dd>
              </div>
            </dl>
          </>
        )}
      </div>
      <details className="mt-5 border-t pt-4">
        <summary className="cursor-pointer text-sm font-semibold text-glass-800">
          How Glass decided · {outcome.trace.length} steps
        </summary>
        <div className="mt-4">
          <TraceViewer steps={outcome.trace} sources={sources} />
        </div>
      </details>
    </Card>
  );
}

export default function SandboxPage() {
  const [session, setSession] = useState(0);
  return (
    <main className="tnum mx-auto w-full max-w-5xl px-4 py-7 sm:px-8 sm:py-10">
      <header className="mb-6">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-semibold text-glass-800">
            <FlaskConical size={18} /> Glass / Sandbox
          </div>
          <button
            onClick={() => setSession(session + 1)}
            className="flex cursor-pointer items-center gap-2 text-sm text-ink-700"
          >
            <RotateCcw size={15} /> Reset session
          </button>
        </div>
        <h1 className="mt-5 text-3xl font-semibold tracking-tight">
          Pharmacy claims
        </h1>
        <p className="mt-2 text-sm text-ink-600">
          Fictional fills only. Nothing leaves this tab, no payments are sent,
          and refreshing clears the session.
        </p>
      </header>
      <Terminal key={session} />
    </main>
  );
}

function Terminal() {
  const [history, setHistory] = useState<SandboxClaim[]>([]);
  const [selected, setSelected] = useState(0);
  const [product, setProduct] = useState<SandboxFill["product"]>("generic");
  const [error, setError] = useState("");
  const paid = paidFills(history);
  const earliest = nextDate(history);
  const finished = earliest > "2026-12-31";
  const claim = history[selected];

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const number = (name: string) => Number(data.get(name));
    try {
      const result = processFill(
        {
          product,
          date: String(data.get("date")),
          active: data.get("member") === "active",
          inNetwork: data.get("pharmacy") === "network",
          authorized: data.has("authorized"),
          days: number("days"),
          quantity: number("quantity"),
          cashCents: Math.round(number("cash") * 100),
          submittedCents: Math.round(number("submitted") * 100),
        },
        history,
      );
      setHistory([...history, result]);
      setSelected(history.length);
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not process fill.");
    }
  }

  return (
    <div className="grid items-start gap-5 md:grid-cols-[2fr_3fr]">
      <Card className="p-5">
        <h2 className="text-lg font-semibold">New fill</h2>
        <p className="mb-5 text-sm text-ink-600">
          DEMO-01 · IYC Health Plan · 2026
        </p>
        <form
          onSubmit={submit}
          className="space-y-4 text-sm font-medium text-ink-700"
        >
          <div className="grid grid-cols-2 gap-3">
            <label>
              Coverage
              <select name="member" className={field}>
                <option value="active">Active</option>
                <option value="inactive">Inactive</option>
              </select>
            </label>
            <label>
              Pharmacy
              <select name="pharmacy" className={field}>
                <option value="network">In network</option>
                <option value="outside">Out of network</option>
              </select>
            </label>
          </div>
          <label className="block">
            Product
            <select
              className={field}
              value={product}
              onChange={(e) =>
                setProduct(e.target.value as SandboxFill["product"])
              }
            >
              {Object.entries(products).map(([id, item]) => (
                <option key={id} value={id}>
                  {item.name}
                </option>
              ))}
            </select>
          </label>
          {product === "brand" && (
            <label className="flex items-center gap-2">
              <input type="checkbox" name="authorized" /> Prior authorization
              approved
            </label>
          )}
          <label className="block">
            Service date
            <input
              key={earliest}
              className={field}
              type="date"
              required
              name="date"
              min={earliest}
              max="2026-12-31"
              defaultValue={earliest}
              disabled={finished}
            />
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label>
              Tablets
              <input
                className={field}
                name="quantity"
                type="number"
                required
                min="1"
                max="999"
                defaultValue="30"
              />
            </label>
            <label>
              Days’ supply
              <input
                className={field}
                name="days"
                type="number"
                required
                min="1"
                max="90"
                defaultValue="30"
              />
            </label>
          </div>
          <div key={product} className="grid grid-cols-2 gap-3">
            <label>
              Ingredient ($)
              <input
                className={field}
                name="submitted"
                type="number"
                required
                min="0.01"
                step="0.01"
                max="99999.99"
                defaultValue={product === "brand" ? "280.00" : "25.00"}
              />
            </label>
            <label>
              Cash price ($)
              <input
                className={field}
                name="cash"
                type="number"
                required
                min="0.01"
                step="0.01"
                max="99999.99"
                defaultValue={product === "brand" ? "320.00" : "35.00"}
              />
            </label>
          </div>
          <p className="text-xs font-normal text-ink-600">
            {finished
              ? "Plan year ended. Reset or reverse the last payment."
              : "One paid fill per day. The date advances after payment."}
          </p>
          {error && (
            <p role="alert" className="text-negative">
              {error}
            </p>
          )}
          <button
            disabled={finished}
            className="flex w-full cursor-pointer items-center justify-center gap-2 rounded-lg bg-glass-800 p-3 font-semibold text-white hover:bg-glass-900 disabled:opacity-50"
          >
            Process claim <ArrowRight size={16} />
          </button>
        </form>
      </Card>
      <section className="min-w-0 space-y-5">
        {claim ? (
          <Decision claim={claim} key={selected} />
        ) : (
          <Card className="border-glass-200 bg-glass-50 p-6">
            <h2 className="text-lg font-semibold text-glass-950">
              Try a 30-day fill
            </h2>
            <p className="mt-2 text-sm leading-relaxed text-glass-900">
              Process the sample claim to see the member and plan costs. Submit
              again on the next day to see when the refill becomes eligible.
            </p>
            <h3 className="mt-6 border-t border-glass-200 pt-4 font-semibold">
              Other scenarios
            </h3>
            <ul className="mt-3 list-disc space-y-2 pl-4 text-sm text-glass-900">
              <li>Choose Demo B with and without prior authorization.</li>
              <li>Enter 91 tablets to exceed the per-fill limit.</li>
              <li>Lower the cash price to $3 to cap the total.</li>
            </ul>
          </Card>
        )}
        <Card className="overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 p-5">
            <h2 className="font-semibold">
              Session history · {history.length}
            </h2>
            {paid.length > 0 && (
              <button
                className="cursor-pointer text-sm font-medium text-glass-800"
                onClick={() => {
                  setSelected(history.indexOf(paid[paid.length - 1]));
                  setHistory(reverseLast(history));
                }}
              >
                Reverse last paid fill
              </button>
            )}
          </div>
          <p className="px-5 pb-4 text-sm text-ink-600">
            Member out-of-pocket:{" "}
            {formatCents(
              paid.reduce((sum, c) => sum + c.outcome.patientPayCents, 0),
            )}{" "}
            of $600
          </p>
          <div className="max-h-64 overflow-y-auto">
            {history
              .map((item, i) => (
                <button
                  key={i}
                  aria-pressed={i === selected}
                  onClick={() => setSelected(i)}
                  className="flex w-full cursor-pointer flex-wrap justify-between gap-2 border-t px-5 py-3 text-left text-sm hover:bg-ink-50 aria-pressed:bg-glass-50"
                >
                  <span>
                    #{i + 1} · {item.fill.date} ·{" "}
                    {products[item.fill.product].name}
                  </span>
                  <strong>
                    {status(item)} {item.outcome.rejectCodes[0]}
                  </strong>
                </button>
              ))
              .reverse()}
          </div>
        </Card>
      </section>
    </div>
  );
}
