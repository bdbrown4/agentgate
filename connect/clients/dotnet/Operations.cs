using AgentGate.Connect;
using System.Text.Json.Nodes;

sealed partial class Consumer
{
    private static Principal? Identity(string? name) => name == null ? null :
        new(name, name, name == "admin" ? ["operations:admin"] : []);

    private async Task<object?> Journal(JsonObject c)
    {
        var j = new OperationJournal(store);
        var caller = Identity((string?)c["caller"]);
        var id = (string)c["id"]!;
        var detail = (string?)c["detail"];
        try
        {
            switch ((string?)c["action"])
            {
                case "stable": return new {encoded = Arguments.StableStringify(c["args"]), hash = Arguments.HashArguments(c["args"])};
                case "begin":
                    var (record, created) = await j.BeginAsync((string)c["tool"]!,c["args"],caller!,id,(bool?)c["safe"] == true);
                    return new {record, created};
                case "start": return await j.StartAsync(id);
                case "succeed": return await j.SucceedAsync(id, detail);
                case "fail": return await j.FailAsync(id, detail!);
                case "markUnknown": return await j.MarkUnknownAsync(id, detail);
                case "reconcile":
                    var o = c["outcome"]!;
                    return await j.ReconcileAsync(id, (string)o["status"]!, (string?)o["resultRef"], (string?)o["note"]);
                case "retry":
                    var (allowed, next, reason) = await j.RetryAsync(id,caller,(bool?)c["force"] == true);
                    return new {allowed,record=next,reason};
                case "cancel": return await j.CancelAsync(id,caller);
                case "get": return await j.GetAsync(id,caller);
                case "status": return await j.StatusAsync(id,caller);
                case "fenceLegacyId": await j.FenceLegacyIdAsync(id); return null;
                case "migrate": return await j.MigrateAsync((string)c["to"]!, (bool?)c["apply"] == true);
                default: throw new ArgumentException("Unknown journal action");
            }
        }
        catch (Exception e) when (e is OperationOwnershipException or OperationConflictException or OperationTransitionException)
        {
            return new {error=e.GetType().Name.Replace("Exception","Error")};
        }
    }
}
