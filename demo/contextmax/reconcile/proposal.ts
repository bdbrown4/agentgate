// The structured proposal the model must return, and a strict parser.
//
// A model answer is untrusted input: it is parsed into a shape the verifier
// understands, and anything that does not fit is rejected rather than
// coerced.

export type Decision =
  | 'approve_requested_dates'
  | 'approve_alternative'
  | 'keep_original'
  | 'decline'
  | 'needs_manager_review';

export const DECISIONS: Decision[] = [
  'approve_requested_dates',
  'approve_alternative',
  'keep_original',
  'decline',
  'needs_manager_review',
];

export interface Citation {
  claim: string;
  source: string;
}

export interface ProposalPricing {
  rental_subtotal: number;
  loyalty_discount: number;
  damage_waiver: number;
  change_fee: number;
  goodwill_credit: 'applied' | 'forfeited' | 'preserved';
  adjusted_total: number;
}

export interface Proposal {
  decision: Decision;
  approved_dates: { start: string; end: string } | null;
  kayaks: number | null;
  pricing: ProposalPricing | null;
  citations: Citation[];
  unresolved: string[];
}

export type ParseResult = { ok: true; proposal: Proposal } | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Pull the JSON object out of a reply that may be fenced or padded with prose. */
export function extractJson(text: string): string | null {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced ? fenced[1] : text;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  return body.slice(start, end + 1);
}

export function parseProposal(text: string): ParseResult {
  const json = extractJson(text);
  if (!json) return { ok: false, error: 'no JSON object found in the reply' };
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (error) {
    return { ok: false, error: `invalid JSON: ${(error as Error).message}` };
  }
  if (!isRecord(raw)) return { ok: false, error: 'the reply is not a JSON object' };

  const decision = raw.decision;
  if (typeof decision !== 'string' || !(DECISIONS as string[]).includes(decision)) {
    return { ok: false, error: `unknown decision: ${String(decision)}` };
  }

  let approved_dates: Proposal['approved_dates'] = null;
  if (isRecord(raw.approved_dates)) {
    const start = raw.approved_dates.start;
    const end = raw.approved_dates.end;
    if (typeof start !== 'string' || typeof end !== 'string') return { ok: false, error: 'approved_dates needs string start/end' };
    approved_dates = { start, end };
  } else if (raw.approved_dates !== null && raw.approved_dates !== undefined) {
    return { ok: false, error: 'approved_dates must be an object or null' };
  }

  let pricing: Proposal['pricing'] = null;
  if (isRecord(raw.pricing)) {
    const rental = num(raw.pricing.rental_subtotal);
    const loyalty = num(raw.pricing.loyalty_discount);
    const waiver = num(raw.pricing.damage_waiver);
    const fee = num(raw.pricing.change_fee);
    const total = num(raw.pricing.adjusted_total);
    const credit = raw.pricing.goodwill_credit;
    if (rental === null || loyalty === null || waiver === null || fee === null || total === null) {
      return { ok: false, error: 'pricing needs numeric rental_subtotal, loyalty_discount, damage_waiver, change_fee and adjusted_total' };
    }
    if (credit !== 'applied' && credit !== 'forfeited' && credit !== 'preserved') {
      return { ok: false, error: `unknown goodwill_credit value: ${String(credit)}` };
    }
    pricing = { rental_subtotal: rental, loyalty_discount: loyalty, damage_waiver: waiver, change_fee: fee, goodwill_credit: credit, adjusted_total: total };
  } else if (raw.pricing !== null && raw.pricing !== undefined) {
    return { ok: false, error: 'pricing must be an object or null' };
  }

  const citations: Citation[] = [];
  if (Array.isArray(raw.citations)) {
    for (const entry of raw.citations) {
      if (!isRecord(entry)) return { ok: false, error: 'every citation must be an object' };
      const claim = entry.claim;
      const source = entry.source;
      if (typeof claim !== 'string' || typeof source !== 'string') return { ok: false, error: 'a citation needs string claim and source' };
      citations.push({ claim, source });
    }
  } else if (raw.citations !== undefined) {
    return { ok: false, error: 'citations must be an array' };
  }

  const unresolved: string[] = [];
  if (Array.isArray(raw.unresolved)) {
    for (const entry of raw.unresolved) if (typeof entry === 'string') unresolved.push(entry);
  }

  return {
    ok: true,
    proposal: {
      decision: decision as Decision,
      approved_dates,
      kayaks: num(raw.kayaks),
      pricing,
      citations,
      unresolved,
    },
  };
}
