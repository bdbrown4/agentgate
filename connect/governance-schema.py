"""Generate the wire schema for the private v1 policy artifact. No SDK code generation."""
import argparse
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TARGETS = (
    "sdks/dotnet/AgentGate.Connect",
    "sdks/python/src/agentgate_connect",
    "sdks/go/gateway",
    "sdks/rust/src/gateway",
)


def record(**fields):
    # The required array fixes the comparison order independently of JSON object key order.
    return dict(type="object", properties=fields, required=list(fields), additionalProperties=False)


def enum(*choices):
    return dict(type="string", enum=choices)


def optional(value):
    return dict(anyOf=[value, dict(type="null")])


def array(value):
    return dict(type="array", items=value, maxItems=10000)


def ref(name):
    return {"$ref": "#/$defs/" + name}


boolean = dict(type="boolean")
integer = dict(type="integer", minimum=0, maximum=9007199254740991)
date = dict(type="string", minLength=24, maxLength=24, format="date-time",
            pattern=r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$")
label = dict(type="string", pattern=r"^[a-zA-Z0-9_.+-]{1,128}$")
digest = dict(type="string", pattern="^#[0-9a-f]{64}$")
identifier = dict(type="string", pattern=r"^([a-zA-Z0-9_.:*-]{1,200}|#[0-9a-f]{64})$")
scopes = dict(**array(identifier), uniqueItems=True)
registered = dict(owner=identifier, scopes=scopes, consistent=boolean)
defs = dict(
    transport=record(mcp=boolean, a2a=boolean, a2aScopes=scopes, explicitToolPolicy=boolean),
    authentication=record(required=boolean, staticKeys=boolean, oauth=boolean, verify=boolean,
                          authenticators=integer, oauthWildcardScope=boolean),
    browser=record(corsWildcard=boolean, allowPrivateNetwork=boolean, originSet=digest, additionalMcpHosts=digest),
    approvals=record(require=enum("none", "listed", "all", "dynamic"), authenticateApprover=boolean,
                     allowAnonymousDecisions=boolean, separateRequester=boolean, ttlMs=integer),
    quota=record(max=integer, windowMs=integer, trustProxy=boolean, storeConfigured=boolean),
    hooks=record(audit=boolean, beforeToolCall=boolean, afterToolCall=boolean),
    tools=record(name=identifier, titleDigest=optional(digest), **registered, access=enum("public", "scoped", "legacy"),
                 requiresApproval=boolean, approval=enum("required", "conditional", "none"), readOnlyHint=optional(boolean)),
    resources=record(id=digest, **registered),
    prompts=record(name=identifier, **registered),
    skills=record(id=identifier, owner=identifier),
    declarations=record(tool=identifier, effect=enum("read", "write", "delete", "send", "execute"),
                        consent=enum("none", "application", "external", "unknown"), testRef=label),
    activity=record(source=enum("onEvent", "host"), coverage=enum("single-worker", "partial", "fleet"),
                    startedAt=date, endedAt=date,
                    counts=record(request=integer, tool_call=integer, a2a_message=integer, approval=integer),
                    saturated=boolean),
)
schema = {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "title": "AgentGate governance report v1",
    "$comment": "Also check unique identities, policy consistency, declaration references and chronological order.",
    "$defs": defs,
    **record(schemaVersion=dict(type="integer", const=1), kind=enum("agentgate-governance"), source=enum("gateway"),
             agentgate=label, deployment=label, release=label, capturedAt=date, policy=record(
                 transport=ref("transport"), authentication=ref("authentication"), browser=ref("browser"),
                 approvals=optional(ref("approvals")), quota=optional(ref("quota")), hooks=ref("hooks"),
                 tools=array(ref("tools")), resources=array(ref("resources")), prompts=array(ref("prompts")),
                 skills=array(ref("skills"))),
             declarations=array(ref("declarations")), activity=optional(ref("activity")),
             limitations=record(dynamicRules=enum("unevaluated"), events=enum("best-effort"),
                                businessEffects=enum("unverified")))
}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    data = json.dumps(schema, indent=2) + "\n"
    for target in TARGETS:
        path = ROOT / target / "governance.schema.json"
        if args.check:
            if data != path.read_text(encoding="utf-8"):
                raise SystemExit(f"Stale {path.relative_to(ROOT)}. Run python connect/governance-schema.py")
        else:
            path.write_text(data, encoding="utf-8", newline="\n")
    print("PASS governance schema across all native SDKs")
