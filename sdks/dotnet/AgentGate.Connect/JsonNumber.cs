using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace AgentGate.Connect;

// Compare JSON decimal values without rounding a long identifier or expanding
// exponent notation into an allocation proportional to the exponent.
internal readonly record struct JsonNumber(int Sign, string Digits, long Position) : IComparable<JsonNumber>
{
    internal bool Integer => Sign == 0 || Position >= Digits.Length;
    internal string Key => Sign == 0 ? "0" :
        (Sign < 0 ? "-" : "") + Digits + "e" + (Position - Digits.Length).ToString(CultureInfo.InvariantCulture);

    public int CompareTo(JsonNumber other)
    {
        if (Sign != other.Sign) return Sign.CompareTo(other.Sign);
        if (Sign == 0) return 0;
        return Sign * (Position != other.Position ? Position.CompareTo(other.Position) :
            string.CompareOrdinal(Digits, other.Digits));
    }

    internal static bool Read(JsonNode? value, out JsonNumber result)
    {
        result = default;
        if (value?.GetValueKind() != JsonValueKind.Number) return false;
        var raw = value.ToJsonString();
        if (!double.TryParse(raw, NumberStyles.Float, CultureInfo.InvariantCulture, out var parsed) || !double.IsFinite(parsed))
            throw new InvalidDataException("number outside the supported range");
        int exponent = 0;
        var notation = raw.AsSpan();
        int sign = notation[0] == '-' ? -1 : 1;
        if (sign < 0) notation = notation[1..];
        var e = notation.IndexOfAny('e', 'E');
        if (e >= 0)
        {
            if (!int.TryParse(notation[(e + 1)..], NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out exponent))
                throw new InvalidDataException("number exponent outside the supported range");
            notation = notation[..e];
        }
        int point = notation.IndexOf('.');
        var digits = point < 0 ? notation.ToString() : string.Concat(notation[..point], notation[(point + 1)..]);
        int start = 0;
        while (start < digits.Length && digits[start] == '0') start++;
        if (start == digits.Length) { result = new(0, "", 0); return true; }
        long position = (long)(point < 0 ? digits.Length : point) + exponent - start;
        result = new(sign, digits[start..].TrimEnd('0'), position);
        return true;
    }

    // Accept e.g. 725.0 and 7.25e2, excluding fractional values and strings.
    internal static bool SafeInteger(JsonNode? value, out long integer)
    {
        integer = 0;
        JsonNumber n;
        try { if (!Read(value, out n)) return false; }
        catch (InvalidDataException) { return false; }
        if (n.Sign == 0) return true;
        if (!n.Integer || n.Position > 16) return false;
        var exact = long.Parse(n.Digits.PadRight((int)n.Position, '0'), CultureInfo.InvariantCulture);
        if (exact > 9007199254740991L) return false;
        integer = n.Sign * exact;
        return true;
    }
}
