// ── Tool policy ──────────────────────────────────────────────────────
//
// One reusable decision layer for what a principal may do with a tool,
// expressed as ordered rules with presets for the common shapes:
// read-only, ask-every-time, allow-once, time-limited, bounded and denied.
//
// Precedence (documented once, enforced here):
//   1. A paused policy denies everything until it is resumed.
//   2. An explicit deny wins over every allow or ask.
//   3. Otherwise the most specific matching rule decides: an exact tool
//      name beats '*', and among equally specific rules the earlier one wins.
//   4. With no matching rule, the policy's default effect applies
//      ('ask' unless configured otherwise).
//
// A rule only matches while it is live: an expired rule (expiresAt, in
// absolute milliseconds) or an exhausted one (maxUses shared, or
// perPrincipal per principal) is skipped. Units: durations in ms, counts
// in whole calls.
import type { Principal } from './types.ts';

export type PolicyEffect = 'allow' | 'deny' | 'ask';

export interface PolicyRule {
  effect: PolicyEffect;
  /** Tool name an exact match, or '*' / omitted for every tool. */
  tool?: string;
  /** Only applies to principals holding every listed scope. */
  scopes?: string[];
  /** Absolute expiry, ms since epoch. */
  expiresAt?: number;
  /** Total uses before the rule stops matching (shared across principals). */
  maxUses?: number;
  /** Uses per principal before the rule stops matching for that principal. */
  perPrincipal?: number;
}

export interface PolicyDecision {
  effect: PolicyEffect;
  reason: 'paused' | 'denied' | 'allowed' | 'ask' | 'default';
  rule?: PolicyRule;
}

export interface PolicyOptions {
  now?: () => number;
  /** Effect when no rule matches. Default 'ask'. */
  defaultEffect?: PolicyEffect;
}

interface RuleState {
  rule: PolicyRule;
  uses: number;
  perPrincipal: Map<string, number>;
}

/** Ready-made rules for the usual shapes. Each returns a plain rule. */
export const policyPresets = {
  /** Public reads: allowed without asking. */
  readOnly: (tool?: string): PolicyRule => ({ effect: 'allow', tool }),
  /** Every call needs a human. */
  askEveryTime: (tool?: string): PolicyRule => ({ effect: 'ask', tool }),
  /** One call, then the rule is spent. */
  allowOnce: (tool?: string): PolicyRule => ({ effect: 'allow', tool, maxUses: 1 }),
  /** Allowed until a deadline (ms from now). */
  timeLimited: (ms: number, tool?: string): PolicyRule => ({ effect: 'allow', tool, expiresAt: Date.now() + ms }),
  /** Allowed for a fixed number of calls. */
  bounded: (uses: number, tool?: string): PolicyRule => ({ effect: 'allow', tool, maxUses: uses }),
  /** Never allowed. */
  denied: (tool?: string): PolicyRule => ({ effect: 'deny', tool }),
};

function specificity(rule: PolicyRule): number {
  return rule.tool && rule.tool !== '*' ? 2 : 1;
}

export class ToolPolicy {
  private readonly states: RuleState[] = [];
  private readonly now: () => number;
  private readonly defaultEffect: PolicyEffect;
  private pausedFlag = false;

  constructor(rules: PolicyRule[] = [], options: PolicyOptions = {}) {
    this.now = options.now ?? Date.now;
    this.defaultEffect = options.defaultEffect ?? 'ask';
    for (const rule of rules) this.states.push({ rule, uses: 0, perPrincipal: new Map() });
  }

  get paused(): boolean {
    return this.pausedFlag;
  }

  /** Immediate pause: every decision is a deny until resume(). */
  pause(): void {
    this.pausedFlag = true;
  }

  resume(): void {
    this.pausedFlag = false;
  }

  addRule(rule: PolicyRule): void {
    this.states.push({ rule, uses: 0, perPrincipal: new Map() });
  }

  /** Immediate revoke: drop every rule for a tool (or all rules). */
  revoke(tool?: string): number {
    const before = this.states.length;
    for (let index = this.states.length - 1; index >= 0; index -= 1) {
      const { rule } = this.states[index];
      if (!tool || rule.tool === tool || rule.tool === '*' || !rule.tool) this.states.splice(index, 1);
    }
    return before - this.states.length;
  }

  rules(): PolicyRule[] {
    return this.states.map((state) => state.rule);
  }

  private matches(state: RuleState, tool: string, principal: Principal): boolean {
    return this.inScope(state, tool, principal) && this.withinLimits(state, principal);
  }

  private inScope(state: RuleState, tool: string, principal: Principal): boolean {
    const { rule } = state;
    if (rule.tool && rule.tool !== '*' && rule.tool !== tool) return false;
    if (rule.scopes?.length) {
      const held = new Set(principal.scopes ?? []);
      if (!rule.scopes.every((scope) => held.has(scope))) return false;
    }
    return true;
  }

  private withinLimits(state: RuleState, principal: Principal): boolean {
    const { rule } = state;
    if (rule.expiresAt !== undefined && this.now() >= rule.expiresAt) return false;
    if (rule.maxUses !== undefined && state.uses >= rule.maxUses) return false;
    if (rule.perPrincipal !== undefined && (state.perPrincipal.get(principal.id) ?? 0) >= rule.perPrincipal) return false;
    return true;
  }

  /** The decision for one call. Does not consume a use - call consume() after it runs. */
  decide(tool: string, principal: Principal): PolicyDecision {
    if (this.pausedFlag) return { effect: 'deny', reason: 'paused' };

    const matching = this.states
      .map((state, index) => ({ state, index }))
      .filter(({ state }) => this.matches(state, tool, principal))
      .sort((a, b) => specificity(b.state.rule) - specificity(a.state.rule) || a.index - b.index)
      .map(({ state }) => state);

    const deny = matching.find((state) => state.rule.effect === 'deny');
    if (deny) return { effect: 'deny', reason: 'denied', rule: deny.rule };
    const first = matching[0];
    if (first) {
      return first.rule.effect === 'allow'
        ? { effect: 'allow', reason: 'allowed', rule: first.rule }
        : { effect: 'ask', reason: 'ask', rule: first.rule };
    }
    return { effect: this.defaultEffect, reason: 'default' };
  }

  /**
   * Record that a call happened, so bounded and per-principal rules tick down.
   * Re-checks the limits first and returns false (consuming nothing) when the
   * use would exceed one - so two concurrent calls can never both take the
   * last use of a once-only permission.
   */
  consume(tool: string, principal: Principal): boolean {
    const scoped = this.states.filter((state) => this.inScope(state, tool, principal));
    for (const state of scoped) if (!this.withinLimits(state, principal)) return false;
    for (const state of scoped) {
      state.uses += 1;
      state.perPrincipal.set(principal.id, (state.perPrincipal.get(principal.id) ?? 0) + 1);
    }
    return true;
  }
}
