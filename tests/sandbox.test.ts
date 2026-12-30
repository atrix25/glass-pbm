import { describe, expect, it } from "vitest";
import {
  nextDate,
  paidFills,
  processFill,
  reverseLast,
  type SandboxFill,
  type SandboxClaim,
} from "@/lib/engine/sandbox";

const fill: SandboxFill = {
  product: "generic",
  active: true,
  inNetwork: true,
  authorized: false,
  date: "2026-01-01",
  quantity: 30,
  days: 30,
  cashCents: 3500,
  submittedCents: 2500,
};

describe("fictional pharmacy session", () => {
  it("balances the price split and caps member cost at the cash price", () => {
    const { outcome } = processFill(fill, []);
    expect(outcome.responseStatus).toBe("P");
    expect(outcome.patientPayCents).toBe(500);
    expect(outcome.patientPayCents + outcome.planPaidCents).toBe(
      outcome.totalAllowedCents,
    );
    expect(outcome.trace.some((s) => s.stage === "pricing")).toBe(true);
    const cheap = processFill({ ...fill, cashCents: 300 }, []).outcome;
    expect(cheap.pricing?.winningArm).toBe("UANDC");
    expect(cheap.patientPayCents).toBe(300);
    expect(cheap.planPaidCents).toBe(0);
  });

  it("distinguishes sample product data from published rates", () => {
    const { trace } = processFill(fill, []).outcome;
    for (const id of ["pricing.benchmark.nadac", "coverage.formulary.level"]) {
      const step = trace.find((s) => s.ruleId === id);
      expect(step?.citation).toContain("Fictional");
      expect(step?.sourceDocumentId).toBeUndefined();
    }
    expect(
      trace.find((s) => s.ruleId === "pricing.lesser-of")?.sourceDocumentId,
    ).toBe("etg0013-amd1-exhibit-c");
  });

  it("reports the actual fee when the cash price is below the contracted fee", () => {
    const { outcome } = processFill({ ...fill, cashCents: 50 }, []);
    expect(outcome.allowedDispensingFeeCents).toBe(50);
    const step = outcome.trace.find((s) => s.ruleId === "pricing.lesser-of");
    expect(step?.detail).toContain("$0.50 dispensing fee");
  });

  it.each<[Partial<SandboxFill>, string]>([
    [{ active: false }, "65"],
    [{ inNetwork: false }, "40"],
    [{ product: "excluded" }, "70"],
    [{ quantity: 91 }, "76"],
    [{ product: "brand" }, "75"],
  ])("rejects %o without charging or advancing history", (change, code) => {
    const rejected = processFill({ ...fill, ...change }, []);
    expect(rejected.outcome.rejectCodes).toEqual([code]);
    expect(rejected.outcome.totalAllowedCents).toBe(0);
    expect(nextDate([rejected])).toBe(fill.date);
    expect(paidFills([rejected])).toEqual([]);
  });

  it("accepts a corrected prior authorization on the same day", () => {
    const brand = { ...fill, product: "brand" as const };
    const corrected = processFill({ ...brand, authorized: true }, [
      processFill(brand, []),
    ]);
    expect(corrected.outcome.responseStatus).toBe("P");
  });

  it("rejects early refills until day 23 and removes reversed fills", () => {
    const first = processFill(fill, []);
    const early = processFill({ ...fill, date: nextDate([first]) }, [first]);
    expect(early.outcome.rejectCodes).toEqual(["79"]);
    expect(early.outcome.trace.at(-1)?.detail).toContain("2026-01-24");
    const history = [first, early];
    const refill = processFill({ ...fill, date: "2026-01-24" }, history);
    expect(refill.outcome.responseStatus).toBe("P");
    expect(paidFills(reverseLast([...history, refill]))).toEqual([first]);
    const reversed = reverseLast(history);
    expect(first.reversed).toBe(false);
    expect(reversed[0].reversed).toBe(true);
    expect(reversed[1].reversed).toBe(false);
    expect(processFill(fill, reversed).outcome).toEqual(first.outcome);
  });

  it("credits paid fills up to the out-of-pocket limit and restores it on reversal", () => {
    const brand = {
      ...fill,
      product: "brand" as const,
      authorized: true,
      days: 1,
      quantity: 90,
      cashCents: 100000,
      submittedCents: 90000,
    };
    const history: SandboxClaim[] = [];
    for (let i = 0; i < 12; i++) {
      const result = processFill(
        { ...brand, date: nextDate(history) },
        history,
      );
      expect(result.outcome.patientPayCents).toBe(5000);
      history.push(result);
    }
    const next = { ...brand, date: nextDate(history) };
    expect(processFill(next, history).outcome.patientPayCents).toBe(0);
    expect(
      processFill(next, reverseLast(history)).outcome.patientPayCents,
    ).toBe(5000);
  });

  it("rejects invalid amounts, quantities and out-of-order service dates", () => {
    for (const change of [
      { cashCents: NaN },
      { quantity: 0 },
      { days: 1.5 },
      { submittedCents: -1 },
      { date: "2026-02-30" },
      { date: "2027-01-01" },
    ]) {
      expect(() => processFill({ ...fill, ...change }, [])).toThrow();
    }
    expect(() => processFill(fill, [processFill(fill, [])])).toThrow();
  });
});
