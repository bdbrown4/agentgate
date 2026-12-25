"""Keep static human-readable check labels consistent. No check logic is generated."""
import json
from pathlib import Path
import sys

root = Path(__file__).resolve().parents[1]

def unique(entries):
    result = {}
    for key, texts in entries:
        if key in result:
            raise ValueError(f"Duplicate Doctor check id {key}")
        if not isinstance(texts, list) or len(texts) != 3 or not all(isinstance(t, str) and t.strip() for t in texts):
            raise ValueError(f"Missing Doctor title, expected result or remediation for {key}")
        result[key] = texts
    return result


messages = json.loads((root / "connect/doctor-guidance.json").read_text(encoding="utf-8"), object_pairs_hook=unique)
check = "--check" in sys.argv
form = {
    "python/src/agentgate_connect/_guidance.py": ("#", "GUIDANCE = {", "    {key}: ({values}),", "}"),
    "go/doctor/guidance.go": ("//", "package doctor\n\nvar guidance = map[string][3]string{",
                               "\t{key}: {{{values}}},", "}"),
    "dotnet/AgentGate.Connect/Doctor.Guidance.cs": (
        "//", "namespace AgentGate.Connect;\n\ninternal static class Guidance\n{\n"
              "    internal static (string Title, string Expected, string Remediation)? Lookup(string key) => key switch\n    {",
        "        {key} => ({values}),", "        _ => null\n    };\n}"),
    "rust/src/doctor/guidance.rs": ("//", "#[rustfmt::skip]\npub(super) fn lookup(id: &str) -> Option<(&'static str, &'static str, &'static str)> {\n    match id {",
                                    "        {key} => Some(({values})),", "        _ => None,\n    }\n}"),
}
for path, (comment, start, row, end) in form.items():
    lines = [comment + " Generated from connect/doctor-guidance.json by connect/generate-guidance.py.", start]
    width = max(map(len, messages))
    for key, values in sorted(messages.items()):
        args = ", ".join(json.dumps(x, ensure_ascii=False) for x in values)
        if path.endswith(".go"):
            row_text = row.format(key=json.dumps(key), values=args)
            row_text = row_text.replace('": {', '":' + ' ' * (width - len(key) + 1) + '{', 1)
        else:
            row_text = row.format(key=json.dumps(key), values=args)
        lines.append(row_text)
    text = "\n".join([*lines, end, ""])
    target = root / "sdks" / path
    if check:
        if target.read_text(encoding="utf-8") != text:
            sys.exit(f"Run python connect/generate-guidance.py to update {target.name}")
    else:
        target.write_text(text, encoding="utf-8", newline="\n")
