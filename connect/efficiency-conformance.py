"""Differential byte accounting, advice, exit status, privacy and CLI bounds."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import sys
import tempfile

from cli_peer import Peer, LANGUAGES


def examples():
    product = {"id": "😀", "art": ["/menu.PNG?x=y", "/menu.PNG?x=y"], "price": 12.5}
    data = {"order": "do-not-log-this", "products": [product, dict(reversed(list(product.items())))]}
    mirror = dict(type="text", text=json.dumps(data, ensure_ascii=False))
    content = [dict(type="text", text="{not JSON"), mirror]
    payload = dict(structuredContent=data, content=content)
    for value in [
        None, False, {}, {"a": None, "b": True},
        [0, -0.0, 0.1, 1e-7, 1e-6, 1e20, 1e21, 1.337e17, "a<&>\n'm'é 😁", "a\u0001b"],
        [data, data, [data]],
        dict(jsonrpc="2.0", id=4, result=payload),
        dict(content=content, structuredContent=dict(data, order=True)),
        dict(content=content, structuredContent={}),
        dict(content=content[:1] * 8 + [mirror], structuredContent=data),
        dict(content=[dict(type="text", text='{"total":0.50}')], structuredContent={"total": .5}),
        dict(thumbnails=[{"url":"/img"},{"href":"/img"}], avatar="/img", images=["x.jpg","x.jpg"]),
        dict(imgSrc="/v", photos_urls=["/v"], thumbnails=["HTTPS://example.com/y"], image="HTTPS://example.com/y"),
        {"__proto__": [{}, {}], "constructor": [{}, {}]},
        [{"img":"/a","metadata":{"n":"4"}},{"img":"/a","metadata":{"n":4}}, {"img":"/a","metadata":{"n":"4"}}],
    ]:
        yield ("-", "--json"), json.dumps(value, ensure_ascii=False).encode(), 0
    for limit in [0, 8, 9, 10, 9007199254740991]:
        yield ("-", "--json", "--max-bytes", str(limit)), b'{"id":12}', int(limit < 9)
    yield ("report.json", "--max-bytes", "0"), b"", 1
    yield ("-", "--json"), b"\xef\xbb\xbf[1]", 0
    for n in [64, 65]:
        yield ("-", "--json"), b"[" * n + b"0" + b"]" * n, 0 if n == 64 else 2
    for size in [99999, 100000]:
        yield ("-", "--json"), b"[" + b"0," * (size - 1) + b"0]", 0 if size < 100000 else 2
    for size in [4194304, 4194305]:
        yield ("-", "--json"), b'"' + b"a" * (size-2) + b'"', 0 if size == 4194304 else 2
    for invalid in [b"", b"{'do-not-log-this':9}", b'"\xff"', b"NaN", b"1 2", b'{"name":"do-not-log-this"']:
        yield ("-", "--json"), invalid, 2
    for args in [("https://example.invalid/fixture",), ("//server/file",), ("missing.json",), ("-", "--json", "--json"),
                 ("-", "-"), ("-", "--max-bytes", "1.5"), ("-", "--max-bytes", "-1"),
                 ("-", "--max-bytes", "9007199254740992")]:
        yield args, b"0", 2


def run(language):
    with tempfile.TemporaryDirectory(prefix="fixture-") as directory:
        cli = Peer(language, directory)
        Path(directory, "report.json").write_text('{"private":"do-not-log-this","photos":["/v","/v"]}', encoding="utf-8")
        outputs = []
        for index, (args, raw, expected) in enumerate(examples()):
            p = cli.command_line("efficiency", *args, stdin=raw)
            assert p.returncode == expected, (language, index, args, p.returncode, p.stdout[:200], p.stderr[:200])
            if expected == 2:
                assert not p.stdout and p.stderr
            else:
                outputs.append(json.loads(p.stdout) if "--json" in args else p.stdout.decode().splitlines())
        print("PASS", language, cli.runs, "efficiency CLI cases", flush=True)
        return outputs


if __name__ == "__main__":
    targets = list(dict.fromkeys(["typescript", *(sys.argv[1:] or LANGUAGES)]))
    with ThreadPoolExecutor(max_workers=len(targets)) as pool:
        results = list(pool.map(run, targets))
    for language, items in zip(targets[1:], results[1:]):
        for i, (reference, actual) in enumerate(zip(results[0], items, strict=True)):
            assert actual == reference, (language, i, actual, reference)
    print("PASS", len(results), "commands agree on UTF-8 bytes, duplicate counts, estimates, budgets and suggestions")
