"""Exercise the public tool boundary through installed SDKs and an in-memory HTTP client.

The application in each runtime parses a wire quantity into a domain count.
The fixture records what each stage saw. No handler has external effects.
"""
from copy import deepcopy
import json
import sys

from consumer import COMMANDS, sessions

MARK = "x-agentgate-compact"
OMIT = {MARK: "omit", "type": "string"}
INPUT = dict(type="object", properties={"qty": dict(type="string")}, required=["qty"], additionalProperties=False)
ROW = dict(type="object", properties={"price": dict(type="integer"), "photo": OMIT},
           required=["price", "photo"], additionalProperties=False)
OUTPUT = dict(type="object", properties={
    "lines": dict(type="array", items=ROW, uniqueItems=True, examples=[[]]),
    "meta": dict(type=["object", "null"], properties={"details": OMIT, "sku": dict(type="string")}),
    "source": OMIT,
}, required=["lines", "source"])
RESULT = {"source": "photo-index", "lines": [{"price": 1001, "photo": "a"}, {"price": 1001, "photo": "b"}],
          "meta": {"details": "full", "sku": "bread", "kept": 12}, "currency": "USD"}
SMALL = {"lines": [{"price": 1001}, {"price": 1001}], "meta": {"sku": "bread", "kept": 12}, "currency": "USD"}
REPLY = dict(structuredContent=RESULT, content=[dict(type="text", text="original"), dict(type="image", data="AA==", mimeType="image/png")])
ISSUE = dict(isError=True, content=[dict(type="text", text="declined")], structuredContent={"code": "BAKERY"},
             _meta={"public": "ok"})
GUIDANCE = 'Use responseMode: "compact" for a smaller result. Omit it for the full result.'


def request(args, listing=False, member=True, streaming=False):
    payload = dict(jsonrpc="2.0", method="tools/list" if listing else "tools/call", id="life")
    if not listing:
        payload["params"] = dict(name="fold", arguments=args, _meta={"mark": "private-context", "progressToken": 5})
    headers = {"Accept": "text/event-stream" if streaming else "application/json", "Content-Type": "application/json"}
    if member:
        headers["Authorization"] = "Bearer trusted"
    return dict(method="POST", path="/mcp", body=json.dumps(payload), headers=headers)


def example(args=None, *, listing=False, member=True, streaming=False, **options):
    row = dict(request=request(args, listing, member, streaming), input=INPUT, schema=OUTPUT, reply=REPLY,
               parser=False, action="ok", hidden=False)
    return {**row, **options}


def unpack(result):
    if not result["declared"]:
        return {"rejected": True}
    response = result["response"]
    assert response["status"] == 200, response["status"]
    text = response["body"]
    assert "private diagnostic" not in text
    if text.startswith(("event:", "data:")):
        text, = [line[5:].strip() for line in text.splitlines() if line.startswith("data:")]
    body = json.loads(text)
    assert body["jsonrpc"] == "2.0" and body["id"] == "life", body
    if (message := body.get("error", {}).get("message", "")).startswith("Invalid arguments for fold: $"):
        body["error"]["message"] = "invalid schema input"
    data = body.get("result", {})
    for item in data.get("content", []):
        if item.get("type") == "text" and item["text"].startswith("{"):
            item["text"] = json.loads(item["text"])
    return dict(body=body, trace=result["trace"])


def tool_cases():
    for label, meta in [("text", "invalid"), ("array", [1]), ("null", None), ("object", {"public": "ok"})]:
        yield "error metadata " + label, example({"qty": "02"}, reply=dict(ISSUE, _meta=meta))
    for parser in (True, False):
        for hidden in (False, True):
            for member in (False, True):
                for listing in (False, True):
                    yield f"{parser=} {hidden=} {member=} {listing=}", example(
                        {"qty": "02", "responseMode": "compact"}, parser=parser, hidden=hidden, member=member, listing=listing)
        for mode in ["omit", "compact", "full", "bad", 0, None, [], {}]:
            args = {"qty": "02"}
            if mode != "omit":
                args["responseMode"] = mode
            for custom in (False, "check", "reject"):
                yield f"{parser=} {mode=} {custom=}", example(args, parser=parser, custom=custom)
        for streaming in (False, True):
            for action in ["early", "replace", "remove", "block", "error", "fail"] + (["retire", "reject", "fault"] if parser else []):
                yield f"{parser=} {action=} {streaming=}", example(
                    {"qty": "02", "responseMode": "compact"}, parser=parser, action=action,
                    streaming=streaming, replacement=dict(REPLY, structuredContent=SMALL))
        for index, reply in enumerate([
            ISSUE, dict(ISSUE, structuredContent=None), dict(error=dict(code=-32002, message="closed", data={"status": 2})),
            dict(REPLY, structuredContent=None), dict(REPLY, structuredContent=[]),
            dict(REPLY, structuredContent=SMALL), dict(REPLY, structuredContent=dict(RESULT, source=99)),
            dict(REPLY, structuredContent=dict(RESULT, meta=None)), dict(content=[]),
        ]):
            yield f"{parser=} {index=}", example({"qty": "02", "responseMode": "compact"}, parser=parser, reply=reply)
    for args in ({"qty": 2}, {"qty": "2", "other": 2}, None, {}, [], 0):
        yield f"invalid {args!r}", example(args)
    for k in ["$ref", "$dynamicRef", "$recursiveRef", "allOf", "anyOf", "oneOf", "not", "if", "const", "enum",
              "minProperties", "maxProperties", "patternProperties", "dependentSchemas", "dependentRequired",
              "dependencies", "propertyNames"]:
        yield "complex input " + k, example(listing=True, input={**INPUT, k: [] if k.endswith("Of") else {}})
    for k in ["$ref", "$recursiveRef", "$dynamicRef", "$id", "$anchor", "$dynamicAnchor", "$recursiveAnchor",
              "dependencies", "dependentRequired", "allOf", "anyOf", "oneOf", "prefixItems", "not", "if", "then",
              "else", "const", "enum", "patternProperties", "minProperties", "maxProperties", "propertyNames",
              "unevaluatedProperties", "contains", "minContains", "maxContains", "additionalItems", "unevaluatedItems"]:
        yield "complex output " + k, example(listing=True, schema={**OUTPUT, k: [] if k.endswith("Of") else {}})
    for k in ["allOf", "oneOf", "anyOf", "items", "prefixItems", "if", "then", "else", "additionalProperties",
              "$defs", "definitions", "not", "patternProperties", "contentSchema", "dependentSchemas", "dependencies",
              "propertyNames", "contains", "unevaluatedProperties", "additionalItems", "unevaluatedItems"]:
        def at(child):
            if k in {"allOf", "oneOf", "anyOf", "prefixItems"}:
                return [child]
            if k in {"$defs", "definitions", "dependentSchemas", "dependencies", "patternProperties"}:
                return {"tag": child}
            return child
        for i, child in enumerate([ROW, {"const": OMIT}, {"examples": [OMIT]}, {"default": OMIT}]):
            yield f"schema position {k} {i}", example(listing=True, schema={"type": "object", k: at(child)})
    for limit, pattern, values in [
        ("match", "a" * 500, ["a" * 4000] * 2),
        ("size", "a", ["a" * 4097]),
        ("width", "a" * 513, ["a" * 513]),
        ("large valid", "^a$", ["a"] * 8500),
    ]:
        spec = dict(type="object", properties={"data": dict(type="array", items=dict(type="string", pattern=pattern))})
        yield "budget " + limit, example({"qty": "2"}, schema=spec,
                                        reply=dict(REPLY, structuredContent={"data": values}))
    for index, schema in enumerate([
        {"type": "object", "examples": [OMIT]}, {"type": "array"}, {MARK: "omit", "type": "object"},
        {"type": "object", "properties": {"invalid": {MARK: "drop"}}}, dict(OUTPUT, properties={"__proto__": OMIT}),
        dict(OUTPUT, properties={"payload": {**ROW, MARK: "omit"}}), dict(ROW, properties={"x": dict(type="object", properties={"extra": OMIT})}),
        dict(OUTPUT, properties={"items": {"type": ["array", "null"], "items": ROW}}),
        dict(OUTPUT, properties={"conflict": {"type": ["object", "array"], "items": ROW}}),
        {"type": "object", "properties": {"label": {"type": "string", "enum": [MARK]}}},
    ]):
        yield f"special output {index}", example(listing=True, schema=schema)


def check_oracle(data):
    # Handler metadata is optional. Invalid metadata cannot discard the
    # request ID or move an error payload into the success schema.
    for label in ("text", "array", "null", "object"):
        result = data["error metadata " + label]["body"]["result"]
        expected = {"io.github.bdbrown4.agentgate/errorData": ISSUE["structuredContent"]}
        if label == "object":
            expected["public"] = "ok"
        assert result == {"isError": True, "content": ISSUE["content"], "_meta": expected}, result
    small = data["parser=True mode='compact' custom=False"]
    assert [name for name, _ in small["trace"]] == ["parse", "before", "run", "after"]
    assert small["trace"][0][1] == {"qty": "02"} and small["trace"][2][1] == {"args": {"count": 2}, "mark": "private-context"}
    assert small["body"]["result"] == {"structuredContent": SMALL, "content": [{"type": "text", "text": SMALL}]}
    hidden = data["parser=True hidden=True member=False listing=False"]
    assert not hidden["trace"] and hidden["body"]["error"] == {"code": -32602, "message": "Unknown tool: fold"}
    listed = data["parser=True hidden=True member=True listing=True"]["body"]["result"]["tools"][0]
    assert GUIDANCE in listed["description"] and "responseMode" in listed["inputSchema"]["properties"]
    assert "work limit" in data["budget match"]["body"]["result"]["content"][0]["text"]
    assert "structuredContent" in data["budget large valid"]["body"]["result"]
    for label in ("remove", "retire", "reject", "fault"):
        case = data[f"parser=True action='{label}' streaming=False"]
        assert all(stage != "run" for stage, _ in case["trace"]), case


if __name__ == "__main__":
    cases = dict(tool_cases())
    langs = list(dict.fromkeys(["typescript", *(sys.argv[1:] or COMMANDS)]))
    bad = []
    with sessions(langs) as peers:
        for peer in peers:
            peer("open", store="memory", namespace="lifecycle")
            outputs = {}
            for key, case in cases.items():
                try:
                    outputs[key] = unpack(peer("lifecycle", **deepcopy(case)))
                except Exception as exc:
                    print(peer.name, key, str(exc)[:300], flush=True)
                    raise
            if peer.name == "typescript":
                check_oracle(outputs)
                oracle = outputs
            errors = [key for key in cases if outputs[key] != oracle[key]]
            for key in errors[:5]:
                print(peer.name, key, "got", str(outputs[key])[:450], "expected", str(oracle[key])[:450])
            print(peer.name, len(cases), "tool lifecycle checks,", len(errors), "differences", flush=True)
            if errors:
                bad.append((peer.name, errors))
    assert not bad, bad
