using System.Text.Json;
using System.Text.Json.Serialization;

namespace AgentGate.Connect.Payments;

/// <summary>
/// Limits in minor units per currency, shared by the entire store namespace.
/// In JSON, omit unused caps. Use zero to prohibit spending.
/// </summary>
[JsonConverter(typeof(SpendLimitConverter))]
public sealed record SpendLimit(string Currency, int Decimals, long? PerOperation = null,
    long? PerWindow = null, long WindowSeconds = 86400)
{
    internal void Validate()
    {
        _ = new MoneyFormat(Currency, Decimals);
        if (WindowSeconds is < 1 or > 9_000_000_000 || PerOperation is < 0 or > Money.MaxMinor ||
            PerWindow is < 0 or > Money.MaxMinor)
            throw new ArgumentException("Invalid budget limit");
    }
}

// The optional caps have different meanings when absent and when set to zero.
// A naming policy, number coercion or an ignored typo must never change that.
internal sealed class SpendLimitConverter : JsonConverter<SpendLimit>
{
    public override bool HandleNull => true;

    public override SpendLimit Read(ref Utf8JsonReader reader, Type type, JsonSerializerOptions options)
    {
        if (reader.TokenType != JsonTokenType.StartObject) throw new JsonException("Expected a spend limit.");
        var seen = new HashSet<string>(StringComparer.Ordinal);
        string? currency = null;
        int? decimals = null;
        long? perOperation = null, perWindow = null;
        long seconds = 86400;
        while (reader.Read() && reader.TokenType == JsonTokenType.PropertyName)
        {
            var name = reader.GetString()!;
            if (!seen.Add(name) || !reader.Read()) throw new JsonException("Invalid or repeated spend limit field.");
            if (name == "currency" && reader.TokenType == JsonTokenType.String)
                currency = reader.GetString();
            else if (reader.TokenType == JsonTokenType.Number && reader.TryGetInt64(out long value))
            {
                switch (name)
                {
                    case "decimals" when value is >= 0 and <= 18: decimals = (int)value; break;
                    case "perOperation": perOperation = value; break;
                    case "perWindow": perWindow = value; break;
                    case "windowSeconds": seconds = value; break;
                    default: throw new JsonException("Invalid spend limit field.");
                }
            }
            else throw new JsonException("Invalid spend limit field. Omit unused caps.");
        }
        if (reader.TokenType != JsonTokenType.EndObject || currency == null || decimals == null)
            throw new JsonException("Spend limits require currency and decimals.");
        var limit = new SpendLimit(currency, decimals.Value, perOperation, perWindow, seconds);
        Validate(limit);
        return limit;
    }

    private static void Validate(SpendLimit? limit)
    {
        if (limit == null) throw new JsonException("Expected a spend limit.");
        try { limit.Validate(); }
        catch (ArgumentException e) { throw new JsonException("Invalid spend limit.", e); }
    }

    public override void Write(Utf8JsonWriter writer, SpendLimit value, JsonSerializerOptions options)
    {
        Validate(value);
        writer.WriteStartObject();
        writer.WriteString("currency", value.Currency);
        writer.WriteNumber("decimals", value.Decimals);
        if (value.PerOperation is long operation) writer.WriteNumber("perOperation", operation);
        if (value.PerWindow is long window) writer.WriteNumber("perWindow", window);
        writer.WriteNumber("windowSeconds", value.WindowSeconds);
        writer.WriteEndObject();
    }
}
