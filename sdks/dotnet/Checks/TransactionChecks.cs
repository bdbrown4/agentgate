using AgentGate.Connect;

internal static class TransactionChecks
{
    internal static async Task Run()
    {
        using var store = new MemoryStore();
        var intent = new TransactionIntent("shop", "one", "capture", "buyer", new('a', 64));
        var first = new TransactionJournal(store);
        var other = new TransactionJournal(store);
        static ValueTask<bool> Allow(CancellationToken _) => new(true);
        static ValueTask<TransactionResolution> Settled(TransactionContext context, CancellationToken ct) =>
            ValueTask.FromResult(new TransactionResolution("succeeded", "receipt"));

        using var stop = new CancellationTokenSource();
        TransactionContext? initial = null;
        try
        {
            await first.ExecuteAsync(intent, "acp", Allow, (context, token) => {
                initial = context;
                stop.Cancel();
                token.ThrowIfCancellationRequested();
                return Settled(context, token);
            }, stop.Token);
            throw new Exception("Cancellation ignored");
        }
        catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
        var replay = await other.ExecuteAsync(intent, "http", Allow, Settled);
        if (replay.Status != "running") throw new Exception("Retried an interrupted effect");
        var receipt = await other.RecoverAsync(intent, Allow, (context, ct) =>
            context == initial ? Settled(context, ct) : throw new Exception("Wrong provider"));
        if (receipt.Reference != "receipt") throw new Exception("Lost payment");

        var next = intent with { PurchaseId = "second" };
        try
        {
            await first.ExecuteAsync(next, "store", Allow, async (_, _) => {
                await other.RecoverAsync(next, Allow, Settled);
                return new("failed");
            });
            throw new Exception("Accepted contradictory outcomes");
        }
        catch (TransactionException e) when (e.Code == "inconsistent" && e.InnerException == null) { }
        if ((await first.InspectAsync(next, Allow)).Reference != "receipt") throw new Exception("Rewrote evidence");
    }
}
