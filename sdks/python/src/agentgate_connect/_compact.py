"""Compact-mode advice belongs in the instructions an agent can see."""

import re

_MENTION = re.compile(
    r"""\b(?:responseMode\b[\s"'\x60:=]*(?:to\s+)?["'\x60]?\bcompact\b|compact\b["'\x60]?\s+(?:mode|responses?|results?|output|format|repl(?:y|ies))\b|(?:prefer|use|choose)\s+["'\x60]?compact\b["'\x60]?(?:\s+(?:for|when|unless|to|if)\b|[.,;!]|$))""",
    re.IGNORECASE | re.ASCII,
)
_CLAUSE = re.compile(r"[;\r\n]|[.!?](?:\s|$)|,\s*(?:then|and|but)\b", re.IGNORECASE | re.ASCII)
_NAME = re.compile(r"[A-Za-z_0-9.-]+")


def _eligible(tool: dict) -> bool:
    schema = tool.get("inputSchema")
    props = schema.get("properties") if isinstance(schema, dict) else None
    mode = props.get("responseMode") if isinstance(props, dict) else None
    if not isinstance(mode, dict):
        return False
    kind = mode.get("type", "string")
    if kind != "string" and not (isinstance(kind, list) and "string" in kind):
        return False
    if isinstance(mode.get("enum"), list):
        return "full" in mode["enum"] and "compact" in mode["enum"]
    for key in ("oneOf", "anyOf"):
        if isinstance(mode.get(key), list):
            choices = [p.get("const") for p in mode[key] if isinstance(p, dict)]
            if "full" in choices and "compact" in choices:
                return True
    return False


def compact_guidance(tools: dict, instructions: str) -> bool | None:
    eligible = [n for n, tool in tools.items() if _eligible(tool)]
    if not eligible:
        return None
    missing = {
        n
        for n in eligible
        if not isinstance(tools[n].get("description"), str)
        or not _MENTION.search(tools[n]["description"])
    }
    if missing:
        for clause in _CLAUSE.split(instructions):
            if not _MENTION.search(clause):
                continue
            names = [n for n in _NAME.findall(clause) if n in tools]
            if not names and len(eligible) == 1:
                return True
            missing.difference_update(names)
            if not missing:
                break
    return not missing
