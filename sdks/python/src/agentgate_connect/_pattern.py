"""Bounded Unicode schema patterns. The parser never evaluates a host regex.

A step maps possible input offsets to reachable ends. A repeated character
costs one pass even if many repetitions overlap. Only single atoms repeat.
"""

from __future__ import annotations

import json
from bisect import bisect_right
from collections.abc import Callable
from functools import lru_cache
from importlib.resources import files

_MAX = (1 << 53) - 1
_CONTROL = {"n": 10, "r": 13, "t": 9, "f": 12, "v": 11, "0": 0}
_SYNTAX = "^$\\.*+?()[]{}|/"
_WHITESPACE = frozenset(
    (
        9,
        10,
        11,
        12,
        13,
        32,
        160,
        0x1680,
        *range(0x2000, 0x200B),
        0x2028,
        0x2029,
        0x202F,
        0x205F,
        0x3000,
        0xFEFF,
    )
)


def units(text: str) -> int:
    return len(text.encode("utf-16-le", "surrogatepass")) // 2


@lru_cache(maxsize=1)
def _unicode():
    return json.loads(files(__package__).joinpath("unicode-17.json").read_text("utf-8"))


def _word(c):
    return 48 <= c <= 57 or 65 <= c <= 90 or 97 <= c <= 122 or c == 95


# Each step maps reachable start offsets to reachable end offsets.
_Step = Callable[[list[int], bytearray], bytearray]


def _assertion(symbol: str) -> _Step:
    def run(chars, starts):
        ends = bytearray(len(starts))
        if symbol == "^":
            ends[0] = starts[0]
        elif symbol == "$":
            ends[-1] = starts[-1]
        else:
            previous = False
            for i, start in enumerate(starts):
                current = i < len(chars) and _word(chars[i])
                if (current != previous) == (symbol == "b"):
                    ends[i] = start
                previous = current
        return ends

    return run


def _repeat(atom: Callable[[int], bool], low: int, high: int) -> _Step:
    def run(chars, starts):
        ends = bytearray(len(starts))
        if low >= len(starts):
            return ends
        begin, latest = 0, -1
        # Reachable starts in the current matching run and within the count bounds.
        for i in range(len(starts)):
            if i and not atom(chars[i - 1]):
                begin = i
            if i >= low and starts[i - low]:
                latest = i - low
            if latest >= begin and latest >= i - high:
                ends[i] = 1
        return ends

    return run


def _branch(choices: list[list[_Step]]) -> _Step:
    def run(chars, starts):
        ends = bytearray(len(starts))
        for sequence in choices:
            current = starts
            for step in sequence:
                current = step(chars, current)
                if not any(current):
                    break
            for i, state in enumerate(current):
                ends[i] |= state
        return ends

    return run


def _literal(c):
    return lambda value: value == c


def _range(lo, hi):
    return lambda value: lo <= value <= hi


def _invalid():
    raise ValueError("invalid or unsupported pattern")


class _Parser:
    def __init__(self, source):
        self.source = source
        self.pos = 0

    def peek(self):
        return self.source[self.pos : self.pos + 1]

    def take(self):
        token = self.peek()
        if not token:
            _invalid()
        self.pos += 1
        return token

    def eat(self, token):
        if self.source.startswith(token, self.pos):
            self.pos += len(token)
            return True
        return False

    def number(self, base=10, width=None):
        start = self.pos
        digits = "0123456789" if base == 10 else "0123456789abcdefABCDEF"
        while self.peek() and self.peek() in digits:
            self.pos += 1
            if self.pos - start == width:
                break
        if start == self.pos or (width and self.pos - start != width):
            _invalid()
        value = int(self.source[start : self.pos], base)
        if value > _MAX:
            _invalid()
        return value

    def character(self, bracket):
        c = self.take()
        if c != "\\":
            if not bracket and c in "*+?{}]":
                _invalid()
            return ord(c)
        c = self.take()
        if c in _SYNTAX or (bracket and c == "-"):
            return ord(c)
        if c in _CONTROL:
            return _CONTROL[c]
        if c == "b" and bracket:
            return 8
        if c == "c":
            letter = self.take()
            if not letter.isascii() or not letter.isalpha():
                _invalid()
            return ord(letter) % 32
        if c == "x":
            return self.number(16, 2)
        if c == "u":
            if self.eat("{"):
                code = self.number(16)
                if code > 0x10FFFF or not self.eat("}"):
                    _invalid()
                return code
            code = self.number(16, 4)
            checkpoint = self.pos
            if 0xD800 <= code <= 0xDBFF and self.eat("\\u") and self.peek() != "{":
                tail = self.number(16, 4)
                if 0xDC00 <= tail <= 0xDFFF:
                    return 0x10000 + ((code - 0xD800) << 10) + tail - 0xDC00
            self.pos = checkpoint
            return code
        if c in "pP" and self.eat("{"):
            close = self.source.find("}", self.pos)
            if close < 0:
                _invalid()
            name, self.pos = self.source[self.pos : close], close + 1
            table = _unicode()
            if name not in table["aliases"]:
                _invalid()
            edges = table["ranges"][table["aliases"][name]]
            return lambda v: (bisect_right(edges, v) % 2 != 0) == (c == "p")
        if c in "dDwWsS":
            predicate = {"w": _word, "d": _range(48, 57), "s": _WHITESPACE.__contains__}[c.lower()]
            return predicate if c.islower() else lambda v: not predicate(v)
        _invalid()

    def atom(self):
        if self.eat("."):
            return lambda v: v not in (10, 13, 0x2028, 0x2029)
        if not self.eat("["):
            value = self.character(False)
            return _literal(value) if isinstance(value, int) else value
        negate = self.eat("^")
        alternatives = []
        while not self.eat("]"):
            lo = self.character(True)
            if not self.source.startswith("-]", self.pos) and self.eat("-"):
                hi = self.character(True)
                if not isinstance(lo, int) or not isinstance(hi, int) or hi < lo:
                    _invalid()
                alternatives.append(_range(lo, hi))
            else:
                alternatives.append(_literal(lo) if isinstance(lo, int) else lo)
        return lambda v: negate != any(test(v) for test in alternatives)

    def repeated(self):
        test = self.atom()
        low = high = 1
        if self.eat("{"):
            low = self.number()
            high = low
            if self.eat(","):
                high = _MAX if self.peek() == "}" else self.number()
            if high < low or not self.eat("}"):
                _invalid()
            self.eat("?")
        elif self.peek() in ("?", "+", "*"):
            op = self.take()
            low, high = (1 if op == "+" else 0), (1 if op == "?" else _MAX)
            self.eat("?")
        return _repeat(test, low, high)

    def parse(self, depth: int = 0) -> _Step:
        if depth > 64:
            _invalid()
        choices: list[list[_Step]] = [[]]
        while self.peek() and self.peek() != ")":
            if self.eat("|"):
                choices.append([])
            elif self.eat("("):
                if self.eat("?") and not self.eat(":"):
                    _invalid()
                choices[-1].append(self.parse(depth + 1))
            elif self.peek() in ("^", "$"):
                choices[-1].append(_assertion(self.take()))
            elif self.eat("\\b"):
                choices[-1].append(_assertion("b"))
            elif self.eat("\\B"):
                choices[-1].append(_assertion("B"))
            else:
                choices[-1].append(self.repeated())
        if depth:
            if not self.eat(")") or self.peek() in ("+", "*", "{"):
                _invalid()
            if self.eat("?"):
                choices.append([])
                self.eat("?")
        elif self.peek():
            _invalid()
        return _branch(choices)


def compile_pattern(source: str):
    if units(source) > 512:
        _invalid()
    run = _Parser(source).parse()

    def matches(text):
        return any(run(list(map(ord, text)), bytearray([1]) * (len(text) + 1)))

    return matches
