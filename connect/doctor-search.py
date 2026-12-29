"""Independent search-quality oracle for the installed CLIs. Every peer runs in a fresh local directory."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import runpy
import subprocess
import sys
from tempfile import TemporaryDirectory

common = runpy.run_path(str(Path(__file__).with_name("doctor-advanced.py")))
ROOT = common["ROOT"]
PEER = Path(__file__).with_name("search-peer.py").resolve()


def ids(values):
    return ["private-id-" + key for key in values]


# Expected IDs, observed order, options, fixed findings, overlap, extras, duplicates, first rank.
CASES = [
    ("a", "", {}, ["empty"], 0, 0, 0, 0),
    ("ab", "a", {}, ["missing"], 1, 0, 0, 1),
    ("a", "x", {}, ["missing", "unexpected"], 0, 1, 0, 0),
    ("a", "xaa", {"maxFirstRank": 1, "allowExtra": True}, ["duplicate", "rank"], 1, 1, 1, 2),
    ("", "z", {}, ["negativeHit"], 0, 1, 0, 0),
    ("", "", {}, [], 0, 0, 0, 0),
    ("ab", "ab", {}, [], 2, 0, 0, 1),
    ("b", "xb", {"maxFirstRank": 2, "allowExtra": True}, [], 1, 1, 0, 2),
]
CAPTURE = {"cases": [
    {"query": f"private-query-{i}", "expectedIds": ids(e), "resultIds": ids(got), **opt}
    for i, (e, got, opt, *_) in enumerate(CASES)]}
LOCAL = [{"tool": "lookup", "arguments": {"query": c["query"]},
          "expect": {"search": {"itemsPath": ["page", "items"], "idField": "sku",
                                **{k: v for k, v in c.items() if k not in ("query", "resultIds")}}}}
         for c in CAPTURE["cases"]]
EXPECTED = {"planned": 8, "scored": 8, "passed": 3, "failed": 5, "positiveCases": 6, "negativeCases": 2,
            "counts": {"empty": 1, "missing": 2, "unexpected": 1, "negativeHit": 1, "duplicate": 1, "rank": 1},
            "cases": [{"index": i, "expected": len(e), "returned": len(got), "matched": matched,
                       "unexpected": extra, "duplicates": duplicates, "firstRank": first, "issues": issues}
                      for i, (e, got, _, issues, matched, extra, duplicates, first) in enumerate(CASES, 1)]}


def exercise(language):
    with TemporaryDirectory() as temp:
        folder = Path(temp)
        runner = common["Runner"](language, folder)
        trace, file = folder / "trace", folder / "private-plan.json"

        def execute(options, status, body=None, text=False):
            trace.unlink(missing_ok=True)
            if body is not None:
                file.write_bytes(body if isinstance(body, bytes) else json.dumps(body).encode())
            p = subprocess.run([*runner.command, "doctor", *options], capture_output=True, cwd=folder,
                               env=runner.env, timeout=25)
            runner.runs += 1
            assert b"private-" not in p.stdout + p.stderr, (language, runner.runs, "unredacted data")
            assert p.returncode == status, (language, runner.runs, p.returncode, p.stderr[-300:], p.stdout[-350:])
            if text:
                assert b"Search quality" in p.stdout and b"Case 4" in p.stdout and b"rank" in p.stdout
            elif status != 2:
                report = json.loads(p.stdout)
                assert report["ok"] == (status == 0)
                return report

        capture = ["--search-quality", str(file), "--json"]
        r = execute(capture, 1, CAPTURE)
        assert r["transport"] == "offline" and r["toolCalls"] == 0 and r["assessments"]["searchQuality"] == EXPECTED, language
        execute(capture[:-1], 1, CAPTURE, text=True)
        sample = ROOT / "examples/search-quality/menu.json"
        assert execute(["--search-quality", str(sample), "--json"], 0)["assessments"]["searchQuality"]["passed"] == 3
        example = execute(["--stdio", "--cases", str(sample.with_name("stdio.json")), "--allow-tools", "find",
                           "--json", "--", sys.executable, str(sample.with_name("stdio.py"))], 0)
        assert example["toolCalls"] == 3 and example["assessments"]["searchQuality"]["passed"] == 3
        valid = CAPTURE["cases"][6]
        for invalid in [
            {"cases": []}, {"cases": [valid] * 501}, {"cases": [valid], "redirect": "private-url"},
            b'{"cases":[],"cases":[]}', b'{"cases":[{"query":"a","query":"b","resultIds":[],"expectedIds":[]}]}',
            b'{"cases":[{"query":"\xff","expectedIds":[],"resultIds":[]}]}',
            b" " * 1048577, {"cases": LOCAL},
            *({"cases": [valid, dict(valid, **change)]} for change in [
                {"unknown": 1}, {"expectedIds": ["a", "a"]}, {"allowExtra": "yes"}, {"expectedIds": [], "allowExtra": True},
                {"resultIds": [1]}, {"resultIds": [None]}, {"query": ""}, {"query": "ø" * 257}, {"resultIds": ["s" * 257]},
                {"maxFirstRank": True}, {"maxFirstRank": 0}, {"maxFirstRank": 1.5}, {"maxFirstRank": 1001},
                {"resultIds": ["a"] * 1001}])]:
            execute(capture, 2, invalid)
        execute(capture + ["--stdio"], 2, CAPTURE)
        execute(["--search-quality", "https://private-url.invalid"], 2)
        clean = execute(capture, 0, {"cases": [valid] * 500})
        assert clean["assessments"]["searchQuality"]["passed"] == 500

        def local(cases, mode, code, allow="lookup", extra=(), text=False):
            args = ["--stdio", *extra, "--cases", str(file), "--allow-tools", allow]
            if not text:
                args.append("--json")
            args += ["--", sys.executable, str(PEER), mode, str(trace)]
            answer = execute(args, code, {"cases": cases}, text)
            events = trace.read_text().splitlines() if trace.exists() else []
            if code == 2:
                assert not events, (language, "started before validation")
            elif answer:
                assert events and len(events) == answer["toolCalls"] + 1, (language, mode, events)
            return answer

        for flags in [[], ["--legacy"]]:
            report = local(LOCAL, "regular", 1, extra=flags)
            assert report["toolCalls"] == 8 and report["assessments"]["searchQuality"] == EXPECTED, language
        local(LOCAL, "regular", 1, text=True)
        assert local(LOCAL[5:], "regular", 0)["toolCalls"] == 3
        for mode in ("bad-path", "bad-id", "error", "partial"):
            bad = local(LOCAL[5:], mode, 1)
            assert bad["toolCalls"] == 1 and bad["assessments"]["searchQuality"]["scored"] == 0
        for mode in ("conflict", "unmarked"):
            blocked = local([LOCAL[0], dict(LOCAL[1], tool="other")], mode, 1, "lookup,other")
            assert blocked["toolCalls"] == 0
        assert local([LOCAL[0], dict(LOCAL[1], arguments={})], "regular", 1)["toolCalls"] == 0
        local(LOCAL, "regular", 2, "other")
        local([LOCAL[0], dict(LOCAL[1], expect={"textIncludes": "private-text"})], "regular", 2)
        for change in ({"itemsPath": ["__proto__"]}, {"itemsPath": "products"}, {"itemsPath": ["a"] * 9},
                       {"idField": ""}, {"idField": "constructor"}, {"expectedIds": ["x", "x"]}):
            invalid = dict(LOCAL[1], expect={"search": dict(LOCAL[1]["expect"]["search"], **change)})
            local([LOCAL[0], invalid], "regular", 2)
        print(f"PASS {language} search quality, {runner.runs} CLI checks covering outcomes, offline inputs, redaction and stdio")


if __name__ == "__main__":
    with ThreadPoolExecutor(max_workers=3) as pool:
        list(pool.map(exercise, sys.argv[1:] or common["LANGUAGES"]))
