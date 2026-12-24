"""Feed the same contracts and values to each installed library, including strict formats."""
from consumer import COMMANDS, sessions
import random
import sys


def samples():
    values = [None, False, True, 0, 1, 1.0, -1, .5, {}, [], ["é"], {"a": 1}, "", "1", "é", "🍞"]
    for kind in ("object", "array", "integer", "number", "boolean", "string", "null", ["string", "null"]):
        for v in values:
            yield {"type": kind}, v, False
    for i, v in enumerate(values):
        for other in values:
            yield {"const": v}, other, False
            yield {"enum": [v, values[(i+1) % len(values)]]}, other, False
    for schema in [
        {"oneOf": [{"type": "number"}, {"type": "integer"}]},
        {"oneOf": [{"type": "number"}, {"type": "string", "not": {}}]},
        {"anyOf": [{"type": "number", "multipleOf": 10}, {"type": "string"}]},
        {"allOf": [{"type": "integer"}, {"minimum": 0}, {"exclusiveMaximum": 2}]},
        {"type": ["array", "null"], "items": {"type": "string"}, "uniqueItems": True},
        {"type": "object", "required": ["constructor"], "additionalProperties": {"type": "number"}},
        {"properties": {"size": {"type": "string"}}, "additionalProperties": False},
        {"properties": {"a": False}, "additionalProperties": True},
        {"items": {"oneOf": [{"type": "string"}, False]}},
        {"anyOf": [True, {"format": "custom"}]},
        {"oneOf": [{"type": "object"}, {"type": "array", "contains": {}}]},
        {"oneOf": [{"type": "string"}, {"exclusiveMinimum": True}]},
        {"minLength": 1, "maxLength": 1},
        {"minItems": 1, "maxItems": 3, "uniqueItems": True},
        {"minLength": 2, "maxLength": 12},
        {"maxLength": 5, "minLength": 5},
        {"allOf": [{"type": "boolean"}], "enum": [False, None]},
    ]:
        for v in values + [[1.0, 1], [{"x": 1, "y": 2}, {"y": 2, "x": 1}], {"constructor": 4},
                           ["🍞", "a"], "a🍞", "e\u0301", {"size": 1}, [1, 2, 3, 4], ["x", "x"]]:
            yield schema, v, True
    for pointer in ("#/$defs/loaf", "#/$defs/a~1b", "#/$defs/a~0b", "#/$defs/sp%20ace", "#/%24defs/loaf",
                    "#/$defs/invalid~k", "#/$defs/invalid%kk", "#/$defs/items/0", "#/$defs/items/00",
                    "#/$defs/items/+0", "#/$defs/1", "#/$defs/missing", "#", "#wrong", "https://example.invalid/schema"):
        rule = {"type": "string", "maxLength": 3}
        defs = {"loaf": rule, "a/b": rule, "a~b": rule, "sp ace": rule, "items": [rule], "1": True,
                "invalid~k": rule, "invalid%kk": rule}
        for v in ["rye", None, "einkorn"]:
            yield {"$defs": defs, "$ref": pointer}, v, False
    for required in ("__proto__", "constructor", "toString", "name"):
        for v in [{}, {required: False}]:
            yield {"required": [required]}, v, False
    for f, tests in {
        "date": ["0000-02-29", "1900-02-29", "2000-02-29", "2026-02-29", "2000-01-00", "2025-09-03", "2031-13-01"],
        "date-time": ["2027-10-11T12:30:00Z", "2027-10-11t12:30:00.00z", "2027-10-11T12:30:00+24:00",
                      "2027-10-11T12:30:00-03:60", "0000-02-29T00:00:00Z"],
        "time": ["01:59:59Z", "11:22:33.12345678901z", "00:00:00-00:00", "9:15:07Z", "12:00:00+24:00",
                 "09:30:00-01:60", "08:00:60Z", "00:00:00", "24:00:00Z", "10:22:23,2Z"],
        "email": ["joe@localhost", "john+doe@abc.net", "a..b@example.org", "a@hyphen-.com", "a@b@c", "é@b", "a" * 65 + "@a"],
        "hostname": ["local", "a", "a" * 64, "0.com", "Example.ORG", "example.", "-test", "a-.b", "a_b", "K.org"],
        "ipv4": ["203.0.113.5", "001.0.0.1", "127.1", "256.0.0.1"],
        "ipv6": ["::", "::1", "2001:db8::1", "[::1]", "::ffff:192.0.2.1", "fe80::1%1", "192.0.2.1"],
        "byte": ["A===", "Zg==", "Zh==", "Zg", "AAE=", "AAF=", "AAE=\n", "AAAA", "____"],
        "uuid": ["00000000-0000-0000-0000-000000000000","4ff8688e-f9a7-46bc-83c7-e3f46eb8ce64","0"*32],
        **{n: ["https://example.org/p", "https://example.org:70000/q", "https://[::1]/", "mailto:s@example.org",
               "ftp://example.org/", "urn:sku:bread", "#id", "a/b", "//shop.example.org", "/x?a=%3F&b=2", "https:example.com",
               "https://example.org/%q", "https://example.org/%", "https://example.org/a?b=%x", "https://example.org/a\\b",
               "https://example.org/\u00a0", "a b", "https://", "://", "https:/test", "https://127.0.0.1000/x"]
           for n in ("uri", "url", "uri-reference")},
        "password": ["hi"], "custom": ["ok"], "double":["2.1"], "int32":["3"], "binary":["q"],
    }.items():
        for s in tests + ["", None, 4]:
            for strict in (False, True):
                yield {"format": f}, s, strict
    for pattern in [
        r"^\d+$", r"^\w+$", r"^\s$", r"^\D\W\S$", r"^\w+\b", r"^\B", r"^[\d_]+$", r"^.$", r"^.+$",
        r"^(bag|box)?[0-9]{1,2}$", r"^(?:loaf|roll)s?$", r"^\d+\.?\d*\.?\d*$", r"^(?:foo)+$",
        r"^[a-z0-9-]{2,}$", r"^\x61{1,4}?$", r"^\u0061$", r"^\u{1F35E}$", r"^\uD83C\uDF5E$",
        r"^\p{Letter}+$", r"^\p{Lu}$", r"^\p{Script=Greek}+$", r"^\p{Emoji}$", r"^\P{Nd}$", r"^a$",
        r"^(?:A|(b|c))?$", r"(?i)A", r"\Aa\z", r"^(?=a)a$", r"^(.)\1$",r"[\b]",r"^[^]$",r"^[]$",
        r"^[a-z[01]$", r"^a{0,1400}$", r"^a{1100}$", r"^a{3,1}$",r"^\cA$",r"^(a)?a??$",r"^a*?$",
    ]:
        for s in ["", "a", "aa", "A", "Ł", "_", "1", "١", "１２", "Σ", "foo", "bag1", "09", "loafs", "c", "]", "[",
                  " ", "\t", "\r", "\n", "\u2028", "\u00a0", "🍞", "\b", "\x01", "a\n", "a" * 1100]:
            yield {"pattern": pattern}, s, False
    for count in [512,513]:
        yield {"pattern": "a" * count}, "a" * count, False
    for count in [4096,4097]:
        yield {"pattern": ".*"}, "a" * count, False
    for count in [1,2]:
        yield {"items": {"pattern": "a" * 510}}, ["a" * 4096] * count, False

    # At the nested work limits, a single extra unit must not slip through in
    # a second branch or in a differently encoded non-BMP string.
    for size in (256, 257):
        yield {"pattern": "🍞" * size}, "🍞" * size, False
    for size in (2048, 2049):
        yield {"pattern": "^.$|^.*$"}, "🍞" * size, False
    for depth in (64, 65):
        yield {"pattern": "(" * depth + "x" + ")" * depth}, "x", False
    for size in (64, 65):
        yield {"allOf": [{"pattern": str(i).zfill(510) + "?"} for i in range(size)]}, "", False
        yield {"anyOf": [{"pattern": "X" + str(i).zfill(509) + "?"} for i in range(size)] + [True]}, "", False
    for n in (49999, 50000):
        yield {"items": {"type": "integer"}}, [1] * n, False
        yield {"uniqueItems": True}, list(range(n)), False
    for name in ("Arabic", "Hiragana", "Latin", "Cyrillic", "Greek", "Han", "Common"):
        for prefix in ("Script", "Script_Extensions", "sc", "scx"):
            for text in ("42", "Å", "Ω", "Ж", "ع", "に", "ー", "本"):
                yield {"pattern": r"^\p{" + prefix + "=" + name + "}+$"}, text, False

    # Deterministic combinations of valid and unsupported documented syntax.
    # Compare acceptance, including where an invalid branch must stop oneOf.
    rng = random.Random(372019)
    atoms = (".", r"\w", r"\D", r"\s", "a", "é", "🍞", r"\p{ASCII}", r"\b", r"\b\w",
             r"\u{1F35E}", r"\u0009", r"\v", r"\0", r"\d", r"\p{L}", r"\P{L}",
             r"\p{General_Category=Number}", r"\p{Invalid}", r"\$", r"\*", "[.-9]", r"[\]]",
             "[A-Z]", r"[^\d]", "[a-z-]", r"[\S\s]", r"[\p{Ll}0-5]", r"[a\--0]", r"[\d-9]",
             r"[\u0061-b]", "(a|A)", "(?:Z|Y)", "()", "^", "$", "|", r"\B", "[-0]",
             r"\x61", r"(?=yes)", r"\a", r"[^\p{ASCII}]", r"\uD83C\uDF5E", r"\uD83C", r"\uDF5E")
    quantifiers = ("", "", "", "*", "+", "??", "?", "+?", "{0}", "{1,}", "{0,1}", "{2}",
                   "{0,1100}", "{2,3}?", "{2,1}", "{9999999999}", "{9007199254740992}")
    alphabet = "éaA_0.\n\x00KΣ🍞١\u2029\t-Z"
    for _ in range(1800):
        pattern = rng.choice(("", "^")) + "".join(rng.choice(atoms) + rng.choice(quantifiers)
                                                  for _ in range(rng.randint(1, 5))) + rng.choice(("", "$"))
        value = "".join(rng.choice(alphabet) for _ in range(rng.randint(0, 9)))
        yield {"pattern": pattern}, value, False
        yield {"oneOf": [{"pattern": pattern}, True]}, value, False


def main(args):
    examples = list(samples())
    with sessions(["typescript", *[lang for lang in (args or COMMANDS) if lang != "typescript"]]) as clients:
        for client in clients:
            client("open", store="memory", namespace="schema_cases")
        results = {}
        for client in clients:
            values = []
            for i in range(0, len(examples), 50):
                values.extend(client("schema", rows=examples[i:i + 50]))
            assert len(values) == len(examples)
            assert all(type(item) is bool for item in values), client.name
            results[client.name] = values
        bad = 0
        for name, values in results.items():
            wrong = [i for i, v in enumerate(values) if v != results["typescript"][i]]
            print(name, len(values), "validation decisions,", len(wrong), "differences")
            seen = set()
            for i in wrong:
                schema, value, strict = examples[i]
                label = schema.get("$ref", ascii(schema)[:90])
                if label not in seen:
                    print(i, label[:110], ascii(value)[:45], "expected", not values[i])
                    seen.add(label)
            bad += len(wrong)
        assert not bad, bad


if __name__ == "__main__":
    main(sys.argv[1:])
