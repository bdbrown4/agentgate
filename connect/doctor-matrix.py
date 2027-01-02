"""Run the same websites and stdio peers through each separately installed Doctor."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import argparse
import json
import os
import runpy
import sys
import tempfile
from cli_peer import LANGUAGES, Peer

HERE = Path(__file__).resolve().parent
SITE = runpy.run_path(str(HERE / "doctor-conformance.py"))
LOCAL = HERE / "doctor-peer.py"
FRONT = ["--front-door"]
ROOT = ["--domain-root"]
STORE = ["--storefront"]
REQUIRED = ["--expect-tools", "lookup"]
AUTH = ["--header", "Authorization: Bearer private-bearer-marker"]
ORIGIN = ["--origin", "https://reader.example"]
INSPECT = [*FRONT, *ROOT, *STORE, *REQUIRED]


def http_scenarios():
    for name in ("modern", "server-info", "server-meta", "legacy", "sse", "legacy-stream", "catalog", "other-media", "two-cards",
                 "multi-remote", "numeric-card", "sets"):
        yield name, name, INSPECT
    for name in ("static", "bad-form", "bad-offer", "scoped", "header-alt", "bad-alt"):
        yield name, name, [*STORE, *ROOT, *AUTH]
    for name in ("no-pointer", "prefix", "link-only", "hidden", "comment", "visible-link", "bad-head",
                 "bad-tokens", "empty-comment"):
        yield name, name, FRONT
    for name in ("mixed-card", "scalar-card", "wrong-guide", "mixed-success", "null-entries",
                 "tuple", "literal", "enum-array", "nested-bad", "drift", "denied", "redirect",
                 "foreign", "no-tools"):
        yield name, name, []
    for name in ("cors-denied", "duplicate-origin", "modern"):
        yield "origin-" + name, name, [*ORIGIN, *AUTH]
    for name in ("checkout-early", "checkout-late", "missing-alt", "multiple-alt", "partial-get",
                 "partial-head", "wrong-type", "link-service", "wrong-vary-html", "wrong-vary-md",
                 "wild-vary", "bad-estimate", "no-estimate", "html-as-md"):
        yield name, name, [*FRONT, *STORE]
    for name in ("conventional-200", "conventional-405", "conventional-404",
                 "conventional-other", "conventional-no-allow"):
        yield name, name, []
    yield "nested-fallback", "conventional-nested-405", REQUIRED
    yield "nested-stop", "conventional-nested-denied", REQUIRED
    yield "required-absent", "conventional-404", REQUIRED
    yield "required-no-post", "conventional-other", REQUIRED
    yield "required-offsite", "foreign", REQUIRED
    yield "redirect-root", "redirect", ROOT
    yield "redirect-loop", "redirect-loop", []
    yield "html-404", "html-404", []
    yield "raw-home", "raw-home", []
    yield "disabled-root", "modern", [*ROOT, "--disable", "mcp"]
    yield "required", "no-tools", REQUIRED
    yield "expected", "modern", ["--expect-tools", "lookup,private_missing"]
    yield "missing-entry", "wrong-root", [*ROOT, *AUTH]
    for disable in ("mcp", "a2a", "llmsTxt", "guides", "aiCatalog", "ucp", "mcp,a2a,llmsTxt,guides,aiCatalog,ucp"):
        yield "disable-" + disable, "modern", ["--disable", disable]


def stdio_scenarios():
    for name in ("modern", "legacy", "legacy-version", "conversation", "conflict", "compact",
                 "duplicate", "loop", "bad-hint", "bad-schema", "modern-request", "long-request",
                 "bad-params", "unsupported", "mixed-revisions", "invalid-revisions", "mixed-success",
                 "notice", "notice-array", "notice-null", "notice-result", "notice-error", "notice-empty",
                 "notice-typed", "wrong-id", "string-id", "no-id", "decimal-id", "bad-legacy-error",
                 "other-legacy-error", "blank-revision", "space-revision",
                 "null-info", "fractional-length", "integral-values", "unknown-name", "bad-title",
                 "compact-unrelated-word", "compact-named", "compact-both", "compact-implicit",
                 "compact-ambiguous", "compact-unrelated", "compact-any", "compact-not-string", "compact-no-choice"):
        yield "stdio-" + name, name, []
    yield "stdio-forced", "legacy", ["--legacy"]
    yield "stdio-expected", "modern", ["--expect-tools", "lookup,missing"]


def capture(language, options):
    results = {}
    with tempfile.TemporaryDirectory() as temp:
        folder = Path(temp)
        runner = Peer(language, folder)
        if language == "typescript" and os.environ.get("AGENTGATE_TEST_INSTALL"):
            runner.command[1] = str(Path(os.environ["AGENTGATE_TEST_INSTALL"]) / "node_modules/@bdbrown4/agentgate/bin/agentgate.js")

        def run(label, *args, calls=0):
            invocation = ["doctor"] if language=="typescript" else []
            p = runner.command_line(*invocation, *args, private=b"private-")
            assert p.returncode in (0, 1, 2) and p.stdout, (language, label, p.returncode, p.stderr[-200:])
            doc = json.loads(p.stdout)
            assert doc.get("toolCalls") == calls and p.returncode == (2 if doc.get("incomplete") else 0 if doc["ok"] else 1), (language, label)
            assert doc["schemaVersion"] == 1 and isinstance(doc["durationMs"], int)
            if args[0] == "--stdio":
                assert "url" not in doc and "origin" not in doc
            else:
                assert doc["url"] == args[0].rstrip("/") + "/" and doc["origin"] == peer.base, (language, label)
            if language != "typescript":
                assert all(c["title"] != "Doctor finding" for c in doc["checks"]), (language, label)
            results[label] = doc
        with SITE["serve"]() as peer, SITE["serve"]() as other:
            peer.foreign = other.base
            for label, mode, flags in http_scenarios():
                if options.only and label not in options.only:
                    continue
                peer.mode, peer.events, peer.requests = mode, [], []
                url = peer.base + "/shop/" if mode.startswith("conventional-nested-") else peer.base
                run(label, url, "--json", *flags)
                assert not other.events and ("POST", "tools/call") not in peer.events
                if label in ("required-absent", "required-no-post", "required-offsite", "nested-stop"):
                    report = results[label]
                    assert not report["ok"] and not report["incomplete"], (language, label)
                    assert any(c["id"] == "mcp.expected-tools" and c["status"] == "fail"
                               for c in report["checks"]), (language, label)
                    assert not any(verb == "POST" for verb, _ in peer.events), (language, label)
                if mode.startswith("conventional-"):
                    reachable = mode in ("conventional-200", "conventional-405", "conventional-no-allow",
                                         "conventional-nested-405")
                    methods = [method for verb, method in peer.events if verb == "POST"]
                    assert methods == (["server/discover", "tools/list"] if reachable else []), (language, mode, methods)
                    assessments = results[label]["assessments"]
                    assert assessments["machineReadable"]["signals"] == []
                    assert assessments["connection"]["outcome"] == ("ready" if reachable else "no-endpoint")
            if not options.only:
                peer.mode = "modern"
                invocation = ["doctor"] if language == "typescript" else []
                p = runner.command_line(*invocation, peer.base, *INSPECT, private=b"private-")
                assert p.returncode == 0, (language, p.returncode, p.stderr[-100:])
                for field in [b"Machine-readable discovery", b"Text-only discoverability", b"Connection readiness",
                              b"Clients decide", b"home.status", b"mcp.tools-list"]:
                    assert field in p.stdout, (language, field)
                assert ("POST", "tools/call") not in peer.events
        trace = folder / "trace"
        if not options.only:
            trace.write_bytes(b"")
            p = runner.command_line(*invocation, "--stdio", "--timeout", "12000", "--", sys.executable, str(LOCAL),
                                    "modern", str(trace), private=b"private-")
            assert p.returncode == 0 and "tools/call" not in trace.read_text().splitlines(), language
            for field in [b"local MCP over stdio", b"lookup, second", b"PASS", b"0 business tool calls"]:
                assert field in p.stdout, (language, field)
        for label, mode, flags in stdio_scenarios():
            if options.only and label not in options.only:
                continue
            trace.write_bytes(b"")
            run(label, "--stdio", "--timeout", "12000", "--json", *flags, "--", sys.executable, str(LOCAL), mode, str(trace))
            assert "tools/call" not in trace.read_text().splitlines()
            if mode in ("blank-revision", "space-revision", "bad-legacy-error"):
                assert trace.read_text().splitlines() == ["server/discover"] and not results[label]["ok"]
            if mode in ("notice", "decimal-id", "other-legacy-error"):
                assert results[label]["ok"], (language, label, results[label]["checks"])
            if mode.startswith("notice-") or mode in ("wrong-id", "string-id", "no-id"):
                assert not results[label]["ok"] and not results[label].get("incomplete"), (language, label)
        plan=folder/"cases.json"
        example={"tool":"lookup", "arguments":{"id":"private-case-marker"},
                 "expect":{"textIncludes":"private-result-marker", "structuredContent":{"ok":True,"rows":[1,2]}}}
        for mode,calls in [("modern",2),("bad-hint",0),("bad-schema",0),("malformed-text",1),("mixed",2),
                           ("invalid-input",0),("mismatch",1),("malformed-resource",1),
                           ("schema-pattern", 2),
                           ("schema-pattern-reject", 0),
                           ("schema-reference", 2),
                           ("schema-bad-reference", 0),
                           ("schema-choice", 2),
                           ("schema-ambiguous-choice", 0),
                           ("schema-extension", 2),
                           ("schema-date-time", 0),
                           ("schema-annotated-format", 2),
                           ("schema-unsupported", 0),
                           ("schema-unsupported-pattern", 0),
                           ("schema-combine", 2),
                           ("schema-reference-reject", 0),
                           ("schema-reference-cycle", 0),
                           ("schema-object-union", 2),
                           ("schema-last-invalid", 0),
                          ]:
            label="case-"+mode
            if options.only and label not in options.only:
                continue
            trace.write_bytes(b"")
            first = dict(example, expect={"textIncludes":"wrong"}) if mode=="mismatch" else example
            last = dict(example, arguments={"id":False}) if mode=="invalid-input" else example
            if mode == "schema-last-invalid":
                last = dict(example, arguments={"id": "missing-dashes"})
            plan.write_text(json.dumps({"cases":[first,last]}),encoding="utf-8")
            run(label, "--stdio", "--timeout", "12000", "--json", "--cases",str(plan),"--allow-tools","lookup",
                "--",sys.executable,str(LOCAL),mode,str(trace), calls=calls)
            assert trace.read_text().splitlines().count("tools/call")==calls
    if options.output:
        options.output.mkdir(exist_ok=True, parents=True)
        (options.output / (language+".json")).write_text(json.dumps(results), encoding="utf-8")
    print("Captured", language, len(results), flush=True)
    return results


def project(doc):
    handshake = doc.get("handshake") or {}
    return {
        "ok": doc["ok"], "incomplete":doc.get("incomplete", False), "summary":doc["summary"],
        "tools":doc["tools"], "assessments":doc.get("assessments"),
        "handshake":{k:handshake[k] for k in ["method","protocolVersion","session","serverName"] if k in handshake},
        "checks":sorted((c["id"], c["status"], c.get("discoverySource") or "") for c in doc["checks"]),
    }


if __name__=="__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("languages", nargs="*")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--only", action="append")
    args = parser.parse_args()
    names = args.languages or LANGUAGES
    assert set(names) <= set(LANGUAGES)
    with ThreadPoolExecutor(max_workers=5) as pool:
        observed = dict(zip(names,pool.map(lambda lang:capture(lang,args),names)))
    for case, reference in observed.get("typescript", {}).items():
        for name, actual in observed.items():
            if name!="typescript":
                expected, current = project(reference), project(actual[case])
                if expected != current:
                    details = {k: (v, current[k]) for k, v in expected.items()
                               if v != current[k] and k != "checks"}
                    details["missing"] = sorted(set(expected["checks"]) - set(current["checks"]))
                    details["extra"] = sorted(set(current["checks"]) - set(expected["checks"]))
                    raise AssertionError((name, case, details))
    if "typescript" in observed:
        print(f"Matched {len(observed['typescript'])} scenarios across {len(names)} engines.")
