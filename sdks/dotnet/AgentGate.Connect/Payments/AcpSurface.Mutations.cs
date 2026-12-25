using System.Text;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Logging;

namespace AgentGate.Connect.Payments;

public sealed partial class AcpSurface
{
    private static readonly TimeSpan ClaimTtl = TimeSpan.FromSeconds(30);
    private static readonly TimeSpan RenewEvery = TimeSpan.FromSeconds(10);
    private static readonly TimeSpan RecoveryTtl = TimeSpan.FromDays(1);
    private const int MaxSessionBytes = 1 << 20;

    private sealed class SessionTooLargeException() : ArgumentException("Checkout exceeds its storage limit.");

    private TimeSpan Retention(JsonObject record) =>
        Text(record["session"]?["status"]) is "complete_in_progress" or "completed" && SessionTtl < RecoveryTtl
            ? RecoveryTtl : SessionTtl;

    private static void CheckSize(JsonObject record)
    {
        if (Encoding.UTF8.GetByteCount(StoreValues.Encode(record)) > MaxSessionBytes)
            throw new SessionTooLargeException();
    }

    // Hold short, renewable leases on both the request and the session. Guard
    // every mutation with the last persisted snapshot as well. A delayed
    // owner cannot overwrite an intervening decision by another worker.
    private sealed class Mutation(IStateStore db, PaymentLease request, PaymentLease? session,
        JsonObject? current, ILogger? logger)
    {
        private JsonObject? previous = current?.DeepClone().AsObject();

        public async ValueTask EnsureAsync(CancellationToken token)
        {
            await request.EnsureAsync(token);
            if (session != null) await session.EnsureAsync(token);
        }

        public async ValueTask SaveAsync(JsonObject record, TimeSpan lifetime, CancellationToken token)
        {
            CheckSize(record);
            var key = "acp:session:" + Text(record["session"]!["id"]);
            for (int attempt = 0; ; attempt++)
            {
                await EnsureAsync(token);
                try
                {
                    bool won = previous == null ? await db.AddAsync(key, record, lifetime, token) :
                        await db.CompareAndSetAsync(key, previous, record, lifetime, token);
                    if (!won && !JsonNode.DeepEquals(record, await db.GetAsync(key, token))) throw new PaymentBusyException();
                    previous = Copy(record);
                    return;
                }
                catch (Exception ex) when (attempt < 2 && !token.IsCancellationRequested && ex is not PaymentBusyException)
                {
                    await Task.Delay(20 << attempt, token);
                }
            }
        }

        // Credentials may occur verbatim in provider exceptions. Keep the
        // bounded, redacted diagnostic and operator references out of HTTP.
        public void Report(string stage, string operation, string credential, Exception error)
        {
            var message = error.Message.Replace(credential, "[credential]", StringComparison.Ordinal);
            var detail = DisplayText.Limit(DisplayText.Visible(message), 512);
            AgentGateway.LogFailure(logger, $"ACP {stage} session={Text(previous?["session"]?["id"])} operation={operation}",
                new InvalidOperationException(error.GetType().Name + ": " + detail));
        }
    }

    private static void ValidateSelection(JsonArray selected, JsonArray offered, AcpItem[] items)
    {
        var ids = new HashSet<string>(StringComparer.Ordinal);
        var assigned = new HashSet<string>(StringComparer.Ordinal);
        var productIds = items.Select(i => i.Id).ToHashSet(StringComparer.Ordinal);
        var options = offered.OfType<JsonObject>().ToDictionary(
            entry => Text(entry["id"]) ?? throw new ArgumentException("Invalid option"), StringComparer.Ordinal);
        foreach (var raw in selected)
        {
            string? id = Text(raw);
            string? type = null;
            if (raw is JsonObject choice)
            {
                type = Text(choice["type"]);
                if (string.IsNullOrEmpty(type) || choice[type] is not JsonObject fields)
                    throw new ArgumentException("Invalid fulfillment option");
                id = Text(fields["option_id"]);
                if (fields.ContainsKey("item_ids"))
                {
                    if (fields["item_ids"] is not JsonArray { Count: > 0 } list)
                        throw new ArgumentException("Invalid fulfillment items");
                    foreach (var value in list)
                        if (Text(value) is not { Length: > 0 } item || !productIds.Contains(item) || !assigned.Add(item))
                            throw new ArgumentException("Unknown or repeated fulfillment item");
                }
            }
            if (string.IsNullOrEmpty(id) || !ids.Add(id) || !options.TryGetValue(id, out var entry) ||
                type != null && type != Text(entry["type"]))
                throw new ArgumentException("Unknown, duplicate or mismatched option");
        }
    }
}
