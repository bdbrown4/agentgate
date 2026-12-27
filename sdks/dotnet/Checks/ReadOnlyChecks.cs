using System.Text.Json.Nodes;
using AgentGate.Connect.Testing;

internal static class ReadOnlyChecks
{
    internal static async Task Run()
    {
        var state = new JsonObject { ["attempts"] = new JsonArray() };
        int observations = 0;
        try
        {
            await ReadOnlyContract.RunAsync("quote_cart", new(), new() { ["total"] = 2000 },
                _ => { observations++; return ValueTask.FromResult(state); },
                (_, _) => {
                    state["attempts"]!.AsArray().Add("payment");
                    throw new InvalidOperationException("private details");
                },
                (_, _, _) => throw new Exception("unexpected browser dispatch"));
            throw new Exception("missed payment");
        }
        catch (ContractFailure e) when (e.Message == "Read-only contract failed: mcp/state"
            && e.InnerException == null && observations == 2) { }
    }
}
