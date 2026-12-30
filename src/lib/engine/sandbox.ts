import { DAY_MS, PLAN_YEAR_START } from "@/lib/clock";
import {
  EXHIBIT_C_RATES,
  WISCONSIN_BENEFIT_2026,
  WISCONSIN_CONTRACT,
  iycCostShareRules,
} from "@/lib/contracts/wisconsin";
import { adjudicate, type EngineContract } from "./adjudicate";
import type { AdjudicationOutcome } from "./types";

const plan = {
  ...WISCONSIN_BENEFIT_2026.iyc,
  dawPenaltyEnabled: true,
  specialtyChannelRestricted: true,
  costShareRules: iycCostShareRules(),
};

const contract: EngineContract = {
  ...WISCONSIN_CONTRACT,
  discountExclusions: [...WISCONSIN_CONTRACT.discountExclusions],
  rebateExclusions: [...WISCONSIN_CONTRACT.rebateExclusions],
  rates: EXHIBIT_C_RATES.filter(
    (r) => r.lineOfBusiness === plan.lineOfBusiness,
  ).map((rate) => ({
    ...rate,
    lesserOfArms: ["AWP_MINUS", "MAC", "UANDC", "SUBMITTED"],
    includeUandC: true,
  })),
};

export const products = {
  generic: {
    name: "Demo A · Generic",
    ndc11: "00000000001",
    nadacPerUnit: 0.65,
  },
  brand: { name: "Demo B · Brand", ndc11: "00000000002", nadacPerUnit: 8 },
  excluded: {
    name: "Demo C · Excluded",
    ndc11: "00000000003",
    nadacPerUnit: 1,
  },
};

export interface SandboxFill {
  product: keyof typeof products;
  active: boolean;
  inNetwork: boolean;
  authorized: boolean;
  date: string;
  quantity: number;
  days: number;
  cashCents: number;
  submittedCents: number;
}

export interface SandboxClaim {
  fill: SandboxFill;
  outcome: AdjudicationOutcome;
  reversed: boolean;
}

export function paidFills(history: SandboxClaim[]) {
  return history.filter((c) => !c.reversed && c.outcome.responseStatus === "P");
}

// One paid fill per simulated day keeps history strictly earlier than service.
export function nextDate(history: SandboxClaim[]) {
  const last = paidFills(history).at(-1);
  const date = last
    ? new Date(Date.parse(last.fill.date) + DAY_MS)
    : PLAN_YEAR_START;
  return date.toISOString().slice(0, 10);
}

// Only unwind the latest payment: no later paid claim can depend on it.
export function reverseLast(history: SandboxClaim[]) {
  const last = paidFills(history).at(-1);
  return history.map((claim) =>
    claim === last ? { ...claim, reversed: true } : claim,
  );
}

export function processFill(
  fill: SandboxFill,
  history: SandboxClaim[],
): SandboxClaim {
  const dateOfService = new Date(fill.date);
  if (
    !Number.isFinite(dateOfService.getTime()) ||
    dateOfService.toISOString().slice(0, 10) !== fill.date ||
    fill.date < nextDate(history) ||
    fill.date > "2026-12-31"
  ) {
    throw new Error("Choose a 2026 service date after the last paid fill.");
  }
  for (const [value, max] of [
    [fill.days, 90],
    [fill.quantity, 999],
    [fill.cashCents, 9999999],
    [fill.submittedCents, 9999999],
  ]) {
    if (!Number.isSafeInteger(value) || value < 1 || value > max) {
      throw new Error("Check quantity, days and prices.");
    }
  }

  const paid = paidFills(history);
  // Both simulated covered tiers credit the full patient share to both limits.
  const oop = paid.reduce((sum, c) => sum + c.outcome.patientPayCents, 0);
  const brand = fill.product === "brand";
  const product = products[fill.product];
  const npi = fill.inNetwork ? "0000000001" : "0000000002";
  const outcome = adjudicate({
    request: {
      dateOfService,
      cardholderId: "DEMO-01",
      personCode: "01",
      serviceProviderId: npi,
      productServiceId: product.ndc11,
      rxNumber: String(history.length + 1),
      fillNumber: 0,
      quantityDispensed: fill.quantity,
      daysSupply: fill.days,
      dawCode: "0",
      usualAndCustomaryCents: fill.cashCents,
      ingredientCostSubmittedCents: fill.submittedCents,
    },
    member: { id: "DEMO-01", diagnosisCodes: [] },
    eligibility: fill.active
      ? {
          id: "demo",
          effectiveDate: PLAN_YEAR_START,
          benefitPlanId: plan.id,
        }
      : null,
    plan,
    contract,
    pharmacy: {
      id: npi,
      npi,
      name: fill.inNetwork ? "Demo Retail" : "Outside Retail",
      pharmacyType: "Chain",
      isDesignatedSpecialty: false,
      is340B: false,
      inNetwork: fill.inNetwork,
    },
    drug: {
      ...product,
      id: fill.product,
      monyCode: brand ? "M" : "Y",
      isBrandLabel: brand,
      isSpecialty: false,
      unitOfMeasure: "EA",
    },
    formularyEntry: {
      level: brand ? "2" : "1",
      requiresPA: brand,
      requiresStep: false,
      hasQuantityLimit: true,
      qlQuantity: 90,
      qlUnit: "tablets",
      diagnosisRestricted: false,
      requiredDiagnosisCodes: [],
      mandatorySpecialty: false,
      notCovered: false,
      planExclusion: fill.product === "excluded",
    },
    approvedPAs:
      brand && fill.authorized
        ? [{ drugId: fill.product, effectiveDate: PLAN_YEAR_START }]
        : [],
    priorFills: paid.map(({ fill: prior }) => ({
      drugId: prior.product,
      dateOfService: new Date(prior.date),
      quantityDispensed: prior.quantity,
      daysSupply: prior.days,
    })),
    accumulators: {
      rxOopAccumulatedCents: oop,
      federalOopAccumulatedCents: oop,
      deductibleAccumulatedCents: 0,
    },
  });
  // Real contract rates apply, but the product catalog is entirely fictional.
  for (const step of outcome.trace) {
    if (step.ruleId === "pricing.benchmark.nadac") {
      step.question = "What acquisition cost does this example assume?";
      step.detail =
        "This simulated NADAC is a fictional input, not a CMS survey price.";
    } else if (step.ruleId === "coverage.plan-exclusion") {
      step.detail = "The sample plan excludes Demo C from pharmacy coverage.";
    } else if (step.sourceDocumentId !== "navitus-etf-formulary-2026") {
      continue;
    }
    delete step.sourceDocumentId;
    step.citation = "Fictional sandbox product catalog";
  }
  return { fill: { ...fill }, outcome, reversed: false };
}
