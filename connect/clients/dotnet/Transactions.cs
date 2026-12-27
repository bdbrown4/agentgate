using AgentGate.Connect;
using AgentGate.Connect.Testing;
using System.Text.Json.Nodes;
using System.Text.Json;

sealed partial class Consumer
{
    private async Task<object> Transaction(JsonObject c)
    {
        var journal = new TransactionJournal(store);
        var args = c["intent"]!;
        var intent = new TransactionIntent((string)args["merchant"]!, (string)args["purchaseId"]!,
            (string)args["effect"]!, (string)args["subject"]!, (string)args["termsHash"]!);
        var scenario = (string?)c["scenario"];
        var outcome = (string?)c["outcome"] ?? (scenario is "failed" or "cancelled" ? scenario : "succeeded");
        var fault = (string?)c["fault"];
        var allow = (bool?)c["allow"] ?? true;
        int dispatches = 0, lookups = 0;
        object? seen = null;
        TransactionRecord? record = null;
        async Task<TransactionReply> Invoke(string route, string step, CancellationToken token)
        {
            var input = step == "altered" ? intent with { TermsHash = new('b', 64) } : intent;
            ValueTask<bool> Permit(CancellationToken _) => new(allow && (step != "denied" || fault == "bypass"));
            async ValueTask<TransactionResolution> Provider(TransactionContext ctx, CancellationToken ct)
            {
                seen = new { key = ctx.Key, route = ctx.Route };
                if (step == "recover") Interlocked.Increment(ref lookups);
                else
                {
                    Interlocked.Add(ref dispatches, fault == "extra" ? 2 : 1);
                    await Task.Delay(3, ct);
                    if (scenario == "recovery" || outcome == "lost") throw new IOException("private provider failure");
                }
                return new(outcome, outcome == "succeeded" ? "receipt" : "");
            }
            try
            {
                var row = step switch {
                    "inspect" => await journal.InspectAsync(input, Permit, token),
                    "recover" => await journal.RecoverAsync(input, Permit, Provider, token),
                    _ => await journal.ExecuteAsync(input, route, Permit, Provider, token)
                };
                if (scenario == null) record = row;
                if (fault == "transport" && step == "retry") throw new IOException("private socket error");
                if (fault == "pending" && step == "execute") return new("running");
                return new(row.Status, row.Reference);
            }
            catch (TransactionException ex) { return new(ex.Code); }
        }

        if (scenario == null)
        {
            var reply = await Invoke((string)c["route"]!, (string)c["action"]!, default);
            object result = record == null ? new {status = reply.Status} :
                JsonSerializer.SerializeToNode(record, JsonSerializerOptions.Web)!;
            return new {result, dispatches, lookups, seen};
        }
        try
        {
            return await TransactionContract.RunAsync(
                c["routes"]!.AsArray().Select(r => (string)r!).ToArray(), scenario,
                c["before"]!.AsObject(), c["after"]!.AsObject(), Invoke,
                _ => Task.FromResult(new JsonObject { ["dispatches"] = dispatches, ["lookups"] = lookups }),
                (string)c["reference"]!, c["uncertain"]?.AsObject(), _ => {
                    if (fault == "restart") throw new IOException("private startup error");
                    journal = new TransactionJournal(store);
                    return Task.CompletedTask;
                });
        }
        catch (TransactionContractFailure error) { return error.Message; }
    }
}
