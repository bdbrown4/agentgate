using System.Globalization;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace AgentGate.Connect.Payments;

/// <summary>An immutable currency or asset. Supply the precision explicitly, including zero for yen.</summary>
public sealed record MoneyFormat
{
    /// <summary>Validated uppercase symbol.</summary>
    public string Code { get; }
    /// <summary>Number of decimal places in a minor unit amount.</summary>
    public int Decimals { get; }
    /// <summary>Optional exact network identifier.</summary>
    public string? Network { get; }
    /// <summary>Validate a format at configuration time.</summary>
    public MoneyFormat(string code, int decimals, string? network = null)
    {
        if (!Regex.IsMatch(code, @"\A[A-Z][A-Z0-9]{1,15}\z") || decimals is < 0 or > 18 ||
            network is not null && !Regex.IsMatch(network, @"\A[A-Za-z0-9][A-Za-z0-9:._-]*\z"))
            throw new ArgumentException("Invalid payment currency or precision");
        (Code, Decimals, Network) = (code, decimals, network);
    }

    /// <summary>Read the protocol JSON shape.</summary>
    public static MoneyFormat Read(JsonNode? value) => new(
        (string?)value?["code"] ?? throw new ArgumentException("Missing currency"),
        (int?)value?["decimals"] ?? throw new ArgumentException("Missing precision"),
        (string?)value?["network"]);

    /// <summary>Serialize this format without defaulting the precision.</summary>
    public JsonObject ToJson()
    {
        JsonObject data = new() { ["code"] = Code, ["decimals"] = Decimals };
        if (Network != null) data["network"] = Network;
        return data;
    }
}

/// <summary>Exact integer money interoperable with JSON clients.</summary>
public sealed record Money
{
    /// <summary>Maximum portable integer value.</summary>
    public const long MaxMinor = 9007199254740991;
    /// <summary>Number of minor units.</summary>
    public long Minor { get; }
    /// <summary>The exact asset and its scale.</summary>
    public MoneyFormat Format { get; }
    /// <summary>Reject out-of-range amounts without rounding.</summary>
    public Money(long minor, MoneyFormat format)
    {
        if (minor is < 0 or > MaxMinor) throw new ArgumentOutOfRangeException(nameof(minor));
        ArgumentNullException.ThrowIfNull(format);
        (Minor, Format) = (minor, format);
    }
    /// <summary>Read and validate a nested Money record.</summary>
    public static Money Read(JsonNode? value, bool allowZero = false, long? maxMinor = null)
    {
        var n = (long?)value?["minor"] ?? throw new ArgumentException("Missing integer amount");
        if (!allowZero && n == 0) throw new ArgumentException("Amount must be greater than zero");
        if (n > maxMinor) throw new ArgumentException("Amount exceeds maximum");
        return new Money(n, MoneyFormat.Read(value?["format"]));
    }
    /// <summary>Parse invariant decimal text without an intermediate floating point value.</summary>
    public static Money Parse(string value, MoneyFormat format)
    {
        var m = Regex.Match(value.Trim(), @"\A([0-9]+)(?:\.([0-9]+))?\z", RegexOptions.NonBacktracking);
        if (!m.Success || m.Groups[2].Length > format.Decimals)
            throw new FormatException("Malformed amount or excess precision");
        var digits = m.Groups[1].Value + m.Groups[2].Value.PadRight(format.Decimals, '0');
        return new Money(long.Parse(digits, NumberStyles.None, CultureInfo.InvariantCulture), format);
    }
    /// <summary>Only identical assets can be added.</summary>
    public static Money operator +(Money a, Money b) => a.Format == b.Format
        ? new Money(a.Minor+b.Minor,a.Format) : throw new ArgumentException("Currency mismatch");
    /// <summary>Exact invariant amount and asset name.</summary>
    public override string ToString()
    {
        int d = Format.Decimals;
        string digits = Minor.ToString(CultureInfo.InvariantCulture).PadLeft(d+1, '0');
        return (d == 0 ? digits : digits.Insert(digits.Length-d, ".")) + " " + Format.Code +
            (Format.Network is null ? "" : $" ({Format.Network})");
    }
    /// <summary>Nested JSON for receipts and reservations.</summary>
    public JsonObject ToJson() => new() { ["minor"] = Minor, ["format"] = Format.ToJson() };
    /// <summary>Flat, unambiguous representation for consent.</summary>
    public JsonObject ToTerms() { var x=Format.ToJson(); x["minor"]=Minor; return x; }
}

/// <summary>Permissions and deterministic approval terms shared across payment adapters.</summary>
public static class PaymentRules
{
    /// <summary>Operations which can move or reserve funds.</summary>
    public static IReadOnlyList<string> SpendingActions => ["authorize","pay","capture","refund"];
    /// <summary>Scope label for an action.</summary>
    public static string Scope(string action) => "payments:"+action;
    /// <summary>Only read also grants quote. No read grants a write.</summary>
    public static HashSet<string> ActionsFromScopes(IEnumerable<string> scopes)
    {
        string[] actions=["authorize","pay","capture","refund","read","quote","cancel"];
        var result = actions.Where(a=>scopes.Contains(Scope(a))).ToHashSet(StringComparer.Ordinal);
        if (result.Contains("read")) result.Add("quote");
        return result;
    }
    /// <summary>Require explicit permission for the requested action.</summary>
    public static void Require(IEnumerable<string> scopes,string action)
    {
        if (!ActionsFromScopes(scopes).Contains(action))
            throw new UnauthorizedAccessException($"Missing scope {Scope(action)} (a {action} grant does not follow from any other)");
    }
    /// <summary>Hash canonical payment terms. Array order matters and metadata stays bound.</summary>
    public static string TermsFingerprint(JsonObject terms)
    {
        var lines=new JsonArray();
        foreach(var item in terms["items"]!.AsArray())
            lines.Add(new JsonObject{["id"]=item!["id"]!.DeepClone(),["quantity"]=item["quantity"]!.DeepClone(),
                ["unit"]=Money.Read(item["unit"]).ToTerms()});
        return Arguments.HashArguments(new JsonObject
        {
            ["merchant"]=terms["merchant"]!.DeepClone(),["action"]=terms["action"]!.DeepClone(),
            ["items"]=lines,["total"]=Money.Read(terms["total"]).ToTerms(),["currency"]=terms["currency"]!.DeepClone(),
            ["expiresAt"]=terms["expiresAt"]?.DeepClone(),["method"]=terms["method"]?.DeepClone(),
            ["metadata"]=terms["metadata"]?.DeepClone()??new JsonObject()
        });
    }
}
