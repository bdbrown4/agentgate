// Deterministic verification of a proposal.
//
// The model's answer is never trusted: every number is recomputed from the
// same scenario facts the corpus was rendered from, every citation must
// resolve to a real document, and the required sources are counted. The
// answer key is NOT used here - this module checks the answer against the
// facts themselves, so it works on any reply, including the retrieval
// baseline's.
import { priceMovedReservation } from './scenario.ts';
import type { Proposal } from './proposal.ts';

export interface Check {
  id: string;
  pass: boolean;
  detail: string;
}

export interface Verification {
  checks: Check[];
  factsPassed: number;
  factsTotal: number;
  /** Correct citations / all citations, rounded to 3 decimals. */
  citationAccuracy: number;
  /** Required sources cited / required sources, rounded to 3 decimals. */
  citationRecall: number;
  /** Assertions that are present but wrong (dates, kayaks, money, credit). */
  incorrectInclusions: number;
}

const REQUIRED_SOURCES = [
  'policies/reservation-changes.md',
  'policies/rates.md',
  'policies/damage-waiver.md',
  'policies/goodwill-credits.md',
  'schedule/july-availability.md',
  'schedule/august-availability.md',
  'memos/2027-06-28-hull-repairs-update.md',
];

const MONEY_TOLERANCE = 0.011;

function money(actual: number | undefined, expected: number): boolean {
  return typeof actual === 'number' && Math.abs(actual - expected) <= MONEY_TOLERANCE;
}

export function verifyProposal(proposal: Proposal, docPaths: Set<string>): Verification {
  const expected = priceMovedReservation();
  const checks: Check[] = [];
  const add = (id: string, pass: boolean, detail: string) => checks.push({ id, pass, detail });

  const dates = proposal.approved_dates;
  add(
    'dates',
    dates?.start === '2027-08-01' && dates?.end === '2027-08-03',
    dates ? `approved ${dates.start}..${dates.end}; expected 2027-08-01..2027-08-03 (July 25-27 has 1 tandem available)` : 'no approved_dates given',
  );
  add('kayaks', proposal.kayaks === 2, `kayaks=${String(proposal.kayaks)}; expected 2`);
  const pricing = proposal.pricing;
  add('rental_subtotal', money(pricing?.rental_subtotal, expected.rental_subtotal), `rental_subtotal=${String(pricing?.rental_subtotal)}; expected ${expected.rental_subtotal}`);
  add('loyalty_discount', money(pricing?.loyalty_discount, expected.loyalty_discount), `loyalty_discount=${String(pricing?.loyalty_discount)}; expected ${expected.loyalty_discount}`);
  add('damage_waiver', money(pricing?.damage_waiver, expected.damage_waiver), `damage_waiver=${String(pricing?.damage_waiver)}; expected ${expected.damage_waiver}`);
  add('change_fee', money(pricing?.change_fee, expected.change_fee), `change_fee=${String(pricing?.change_fee)}; expected ${expected.change_fee}`);
  add('goodwill_credit', pricing?.goodwill_credit === 'forfeited', `goodwill_credit=${String(pricing?.goodwill_credit)}; expected forfeited (P-CREDIT-07)`);
  add('adjusted_total', money(pricing?.adjusted_total, expected.adjusted_total), `adjusted_total=${String(pricing?.adjusted_total)}; expected ${expected.adjusted_total}`);

  const citations = proposal.citations;
  const valid = citations.filter((citation) => docPaths.has(citation.source)).length;
  const cited = new Set(citations.map((citation) => citation.source));
  const required = REQUIRED_SOURCES.filter((source) => cited.has(source)).length;

  const facts = checks;
  return {
    checks,
    factsPassed: facts.filter((check) => check.pass).length,
    factsTotal: facts.length,
    citationAccuracy: citations.length ? Math.round((valid / citations.length) * 1000) / 1000 : 0,
    citationRecall: Math.round((required / REQUIRED_SOURCES.length) * 1000) / 1000,
    incorrectInclusions: facts.filter((check) => !check.pass).length,
  };
}

export { REQUIRED_SOURCES };
