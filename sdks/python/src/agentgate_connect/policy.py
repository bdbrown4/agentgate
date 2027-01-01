"""Mutable in-process tool policies. Gateway access scopes still apply."""

from __future__ import annotations

import time
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from threading import RLock
from typing import Literal

from .gateway import Principal

Effect = Literal["allow", "ask", "deny"]


@dataclass(frozen=True)
class PolicyRule:
    effect: Effect
    tool: str | None = None
    read: bool = False
    scopes: tuple[str, ...] = ()
    expires_at: int | None = None
    max_uses: int | None = None
    per_principal: int | None = None

    def __post_init__(self):
        if self.effect not in ("allow", "ask", "deny"):
            raise ValueError("Invalid policy effect")
        object.__setattr__(self, "scopes", tuple(self.scopes))

    @classmethod
    def read_only(cls, tool=None):
        return cls("allow", tool, read=True)

    @classmethod
    def ask_every_time(cls, tool=None):
        return cls("ask", tool)

    @classmethod
    def allow_once(cls, tool=None):
        return cls("allow", tool, max_uses=1)

    @classmethod
    def time_limited(cls, ms, tool=None):
        return cls("allow", tool, expires_at=time.time_ns() // 1_000_000 + ms)

    @classmethod
    def bounded(cls, uses, tool=None):
        return cls("allow", tool, max_uses=uses)

    @classmethod
    def denied(cls, tool=None):
        return cls("deny", tool)


@dataclass(frozen=True)
class PolicyDecision:
    effect: Effect
    reason: str
    rule: PolicyRule | None = None
    consumed: bool = False


@dataclass
class _State:
    rule: PolicyRule
    uses: int = 0
    counts: dict[str, int] = field(default_factory=dict)


class ToolPolicy:
    """Evaluate without spending using decide, or reserve one use atomically with authorize."""

    def __init__(
        self,
        rules: Iterable[PolicyRule] = (),
        *,
        default_effect: Effect = "ask",
        is_read_only: Callable[[str], bool] | None = None,
        now=lambda: time.time_ns() // 1_000_000,
    ):
        if default_effect not in ("ask", "allow", "deny"):
            raise ValueError("Invalid default policy")
        self._lock, self._paused = RLock(), False
        self._states = [_State(r) for r in rules]
        self._default, self._read, self._now = default_effect, is_read_only, now

    @property
    def paused(self) -> bool:
        with self._lock:
            return self._paused

    def pause(self) -> None:
        with self._lock:
            self._paused = True

    def resume(self) -> None:
        with self._lock:
            self._paused = False

    def add_rule(self, rule: PolicyRule) -> None:
        with self._lock:
            self._states.append(_State(rule))

    def rules(self) -> list[PolicyRule]:
        with self._lock:
            return [s.rule for s in self._states]

    def revoke(self, tool: str | None = None) -> int:
        with self._lock:
            before = len(self._states)
            self._states = [s for s in self._states if tool and (s.rule.tool or "*") != tool]
            return before - len(self._states)

    def _matches(self, state, tool, principal):
        r = state.rule
        return (
            (not r.tool or r.tool in ("*", tool))
            and (not r.read or (self._read and self._read(tool)))
            and all(s in principal.scopes for s in r.scopes)
            and (r.expires_at is None or self._now() < r.expires_at)
            and (r.max_uses is None or state.uses < r.max_uses)
            and (r.per_principal is None or state.counts.get(principal.id, 0) < r.per_principal)
        )

    def _choose(self, tool, principal):
        if self._paused:
            return PolicyDecision("deny", "paused"), None
        matches = [s for s in self._states if self._matches(s, tool, principal)]
        if not matches:
            return PolicyDecision(self._default, "default"), None
        state = min(matches, key=lambda s: (s.rule.effect != "deny", (s.rule.tool or "*") == "*"))
        effect = state.rule.effect
        return PolicyDecision(
            effect, {"allow": "allowed", "ask": "ask", "deny": "denied"}[effect], state.rule
        ), state

    def decide(self, tool: str, principal: Principal) -> PolicyDecision:
        with self._lock:
            return self._choose(tool, principal)[0]

    @staticmethod
    def _tick(s, who):
        s.uses += 1
        if s.rule.per_principal is not None:
            s.counts[who] = s.counts.get(who, 0) + 1

    def authorize(self, tool: str, principal: Principal) -> PolicyDecision:
        with self._lock:
            decision, state = self._choose(tool, principal)
            if state is None or decision.effect != "allow":
                return decision
            if not self._matches(state, tool, principal):
                return PolicyDecision("deny", "denied", state.rule)
            self._tick(state, principal.id)
            return PolicyDecision("allow", "allowed", state.rule, True)

    def consume(self, tool: str, principal: Principal, rule: PolicyRule | None = None) -> bool:
        with self._lock:
            if self._paused:
                return False
            if rule is None:
                rule = self._choose(tool, principal)[0].rule
            if rule is None:
                return True
            for state in self._states:
                if state.rule is rule and self._matches(state, tool, principal):
                    self._tick(state, principal.id)
                    return True
            return False
