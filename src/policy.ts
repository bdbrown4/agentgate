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
  /**
   * A read-only grant. It matches only tools the policy can positively
   * classify as reads (see PolicyOptions.isReadOnly) - without a reliable
   * classification it matches nothing, because an 'allow' that silently
   * covers a write is not read-only.
   */
  read?: boolean;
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

export interface PolicyGrant extends PolicyDecision {
  /** True when this grant recorded a use against the effective rule. */
  consumed: boolean;
}

export interface PolicyOptions {
  now?: () => number;
  /** Effect when no rule matches. Default 'ask'. */
  defaultEffect?: PolicyEffect;
  /**
   * The read-only classification read-marked rules depend on: given a tool
   * name, say whether calling it is a pure read. Omit it when no reliable
   * classification exists - read-marked rules then fail closed (match
   * nothing) instead of granting writes.
   */
  isReadOnly?: (tool: string) => boolean;
}

interface RuleState {
  rule: PolicyRule;
  uses: number;
  perPrincipal: Map<string, number>;
}

/** Ready-made rules for the usual shapes. Each returns a plain rule. */
export const policyPresets = {
  /**
   * Public reads: allowed without asking - for tools the policy can
   * classify as reads. Pair it with isReadOnly, or it grants nothing.
   */
  readOnly: (tool?: string): PolicyRule => ({ effect: 'allow', tool, read: true }),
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
  private readonly isReadOnly?: (tool: string) => boolean;
  private pausedFlag = false;

  constructor(rules: PolicyRule[] = [], options: PolicyOptions = {}) {
    this.now = options.now ?? Date.now;
    this.defaultEffect = options.defaultEffect ?? 'ask';
    this.isReadOnly = options.isReadOnly;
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

  /**
   * Immediate revoke. With no argument every rule goes; with a tool name only
   * that tool's exact rules go, so unrelated wildcard rules survive a
   * targeted revoke; revoke('*') clears the wildcard rules.
   */
  revoke(tool?: string): number {
    const before = this.states.length;
    for (let index = this.states.length - 1; index >= 0; index -= 1) {
      const { rule } = this.states[index];
      const wildcard = !rule.tool || rule.tool === '*';
      const drop = !tool || (tool === '*' ? wildcard : !wildcard && rule.tool === tool);
      if (drop) this.states.splice(index, 1);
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
    // A read-only grant needs a positive classification; no classifier means
    // the policy cannot tell a read from a write, so the rule matches nothing.
    if (rule.read && !this.isReadOnly?.(tool)) return false;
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

  /**
   * The decision for one call - a NON-CONSUMING preview. It is safe to call
   * as often as you like (to render a UI, to branch on 'ask' before asking a
   * human), but it grants nothing: permission comes from authorize().
   */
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
   * The single pre-effect gate for callers that act immediately: decide AND,
   * when the effective rule allows, consume its use in one synchronous step -
   * so nobody ever acts on a permission they have not paid for. 'ask' and
   * 'deny' consume nothing ('ask' waits for a human grant instead).
   *
   * Guarantees: one instance is safe across simultaneous calls in this
   * process because the check and the increment happen with no await between
   * them. A ToolPolicy is in-memory state - limits are enforced per process,
   * not across workers - so a fleet that must share a budget needs one
   * enforcing process (or a shared store) in front of the effect.
   */
  authorize(tool: string, principal: Principal): PolicyGrant {
    const decision = this.decide(tool, principal);
    if (decision.effect !== 'allow') return { ...decision, consumed: false };
    const state = decision.rule ? this.stateFor(decision.rule) : undefined;
    if (!state) return { ...decision, consumed: false };
    if (!this.withinLimits(state, principal)) {
      return { effect: 'deny', reason: 'denied', rule: decision.rule, consumed: false };
    }
    this.tick(state, principal);
    return { ...decision, consumed: true };
  }

  /**
   * Record that a call happened against ONE rule: by default the effective
   * rule of decide(), or the rule the caller was authorized by (pass it to
   * stop a simultaneous call from slipping past an exhausted once-only rule).
   * Refuses, consuming nothing, when that rule is paused, out of scope or at
   * its limit - so two concurrent calls can never both take the last use.
   */
  consume(tool: string, principal: Principal, rule?: PolicyRule): boolean {
    if (this.pausedFlag) return false;
    const target = rule ?? this.decide(tool, principal).rule;
    if (!target) return true;
    const state = this.stateFor(target);
    if (!state || !this.inScope(state, tool, principal) || !this.withinLimits(state, principal)) return false;
    this.tick(state, principal);
    return true;
  }

  private stateFor(rule: PolicyRule): RuleState | undefined {
    return this.states.find((state) => state.rule === rule);
  }

  private tick(state: RuleState, principal: Principal): void {
    state.uses += 1;
    state.perPrincipal.set(principal.id, (state.perPrincipal.get(principal.id) ?? 0) + 1);
  }
}
