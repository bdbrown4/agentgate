using System.Globalization;
using System.Text;

namespace AgentGate.Connect;

// Keep UTF-16 boundaries when bounding remote text and make controls visible
// in review pages and terminals. JSON and HTML must still be encoded normally.
internal static class DisplayText
{
    internal static string Limit(string text, int count)
    {
        if (text.Length <= count) return text;
        if (count > 0 && char.IsHighSurrogate(text[count - 1])) count--;
        return text[..count];
    }

    // A remote producer can truncate UTF-16 before JSON encoding. Preserve
    // valid pairs and literal "\\u" text. Only repair unmatched escape units.
    internal static string RepairRemoteJson(string text)
    {
        static char Unit(string source, int i) =>
            i + 6 <= source.Length && source[i] == '\\' && source[i + 1] == 'u' &&
            ushort.TryParse(source.AsSpan(i + 2, 4), NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out var unit)
                ? (char)unit : '\0';

        StringBuilder? result = null;
        var copied = 0;
        for (int i = 0; i < text.Length; i++)
        {
            if (text[i] != '\\') continue;
            var current = Unit(text, i);
            if (!char.IsSurrogate(current)) { i++; continue; }
            if (char.IsHighSurrogate(current) && char.IsLowSurrogate(Unit(text, i + 6))) { i += 11; continue; }
            (result ??= new StringBuilder(text.Length)).Append(text, copied, i - copied).Append("\\ufffd");
            copied = i + 6;
            i += 5;
        }
        return result?.Append(text, copied, text.Length - copied).ToString() ?? text;
    }

    internal static string Visible(string text, bool formatted = false)
    {
        var output = new StringBuilder(text.Length);
        foreach (var rune in text.EnumerateRunes())
        {
            if (formatted && rune.Value is '\n' or '\r' or '\t')
                output.Append((char)rune.Value);
            else if (Rune.GetUnicodeCategory(rune) is UnicodeCategory.Format or UnicodeCategory.Control
                or UnicodeCategory.LineSeparator or UnicodeCategory.ParagraphSeparator ||
                rune.Value is 0x034f or 0x00a0 or >= 0xfe00 and <= 0xfe0f or >= 0xe0100 and <= 0xe01ef)
                output.Append(rune.IsBmp ? "\\u" : "\\U")
                    .Append(rune.Value.ToString(rune.IsBmp ? "x4" : "x8", CultureInfo.InvariantCulture));
            else output.Append(rune);
        }
        return output.ToString();
    }
}
