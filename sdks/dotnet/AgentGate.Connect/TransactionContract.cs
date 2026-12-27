using System.Text.Json.Nodes;

namespace AgentGate.Connect.Testing;

/// <summary>Normalize the confirmed business outcome. Propagate transport errors separately.</summary>
public sealed record TransactionReply(string Status, string Reference = "");

/// <summary>Only fixed labels. Adapter exceptions and payloads are excluded.</summary>
public sealed class TransactionContractFailure : Exception
{
    /// <summary>The operation under test.</summary>
    public string Step { get; }
    /// <summary>The point of failure.</summary>
    public string Stage { get; }
    internal TransactionContractFailure(string step, string stage)
        : base($"Transaction contract failed: {step}/{stage}") => (Step, Stage) = (step, stage);
}

/// <summary>Test one merchant purchase across two or more isolated adapters.</summary>
public static class TransactionContract
{
    /// <summary>Run a race, recovery, failed or cancelled scenario. These checks write state and cannot undo it.</summary>
    public static async Task<IReadOnlyList<string>> RunAsync(
        IReadOnlyList<string> routes, string scenario, JsonObject before, JsonObject after,
        Func<string, string, CancellationToken, Task<TransactionReply>> invoke,
        Func<CancellationToken, Task<JsonObject>> observe,
        string reference = "", JsonObject? uncertain = null, Func<CancellationToken, Task>? restart = null,
        CancellationToken cancellation = default)
    {
        string step = "setup", stage = "setup";
        static void Require(bool valid) { if (!valid) throw new InvalidOperationException(); }
        try
        {
            var names = routes.ToArray();
            Require(names.Length is >= 2 and <= 16 && names.Distinct(StringComparer.Ordinal).Count() == names.Length &&
                names.All(v => v is { Length: >= 1 and <= 64 } &&
                    v.All(c => char.IsAsciiLetterOrDigit(c) || "._:/-".Contains(c))));
            ArgumentNullException.ThrowIfNull(invoke);
            ArgumentNullException.ThrowIfNull(observe);
            Require(scenario is "race" or "recovery" or "failed" or "cancelled");
            var initial = ReadOnlyContract.Copy(before, true);
            var final = ReadOnlyContract.Copy(after, true);
            var terminal = scenario is "race" or "recovery" ? "succeeded" : scenario;
            Require(terminal == "succeeded"
                ? reference is { Length: >= 1 and <= 256 } && reference.All(c => c is >= '!' and <= '~') &&
                  !JsonNode.DeepEquals(initial, final)
                : reference == "");
            JsonObject? lost = null;
            if (scenario == "recovery")
            {
                lost = ReadOnlyContract.Copy(uncertain!, true);
                Require(restart != null && !JsonNode.DeepEquals(initial, lost));
            }

            async Task Check(JsonObject expected)
            {
                stage = "observe";
                cancellation.ThrowIfCancellationRequested();
                var actual = ReadOnlyContract.Copy(await observe(cancellation), true);
                stage = "state";
                Require(JsonNode.DeepEquals(expected, actual));
            }

            async Task Call(string action, string[] targets, JsonObject state, string expect)
            {
                step = action;
                cancellation.ThrowIfCancellationRequested();
                TransactionReply[] replies;
                try
                {
                    // The async boundary captures synchronous exceptions too. Drain every adapter.
                    replies = await Task.WhenAll(targets.Select(async r => await invoke(r, action, cancellation)));
                }
                finally
                {
                    await Check(state);
                    stage = "invoke";
                }
                stage = "response";
                bool settled = false;
                foreach (var reply in replies)
                {
                    Require(reply.Reference == (reply.Status == "succeeded" ? reference : ""));
                    if (expect == "pending") Require(reply.Status is "running" or "unknown");
                    else if (reply.Status == expect) settled = true;
                    else Require(targets.Length > 1 && reply.Status == "running");
                }
                Require(expect == "pending" || settled);
            }

            await Check(initial);
            foreach (string name in names) await Call("denied", [name], initial, "forbidden");
            if (scenario == "recovery")
            {
                await Call("execute", [names[0]], lost!, "pending");
                step = "restart";
                try { await restart!(cancellation); }
                finally
                {
                    await Check(lost!);
                    stage = "invoke";
                }
                foreach (string name in names.Skip(1)) await Call("retry", [name], lost!, "pending");
                await Call("recover", [names[1]], final, "succeeded");
            }
            else await Call("execute", scenario == "race" ? names : [names[0]], final, terminal);
            foreach (string name in names)
            {
                await Call("retry", [name], final, terminal);
                await Call("altered", [name], final, "conflict");
                await Call("denied", [name], final, "forbidden");
            }
            return names;
        }
        catch (OperationCanceledException) when (cancellation.IsCancellationRequested)
        {
            throw new OperationCanceledException(cancellation);
        }
        catch (Exception)
        {
            throw new TransactionContractFailure(step, stage);
        }
    }
}
