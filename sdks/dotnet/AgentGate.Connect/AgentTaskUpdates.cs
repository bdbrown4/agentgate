using System.Runtime.CompilerServices;
using System.Text.Json.Nodes;

namespace AgentGate.Connect;

/// <summary>Implement atomic replacement for stores shared by multiple workers.
/// A null expected value means the task must still be absent.</summary>
public interface IAtomicAgentTaskStore : IAgentTaskStore
{
    /// <summary>Writes only if the persisted task still matches the previously returned copy.</summary>
    ValueTask<bool> CompareAndSetAsync(string id, JsonObject? expected, JsonObject task,
        CancellationToken cancellation = default);
}

internal static class AgentTaskUpdates
{
    // Existing host stores retain compatibility. Only callers working with the same
    // store instance and task ID wait for each other. Cross-process hosts supply
    // IAtomicAgentTaskStore or use the built-in state-backed adapter.
    private sealed class Gate
    {
        public int Users;
        public readonly SemaphoreSlim Mutex = new(1, 1);
    }
    private static readonly ConditionalWeakTable<IAgentTaskStore, Dictionary<string, Gate>> ByStore = new();

    internal static async Task<JsonObject?> UpdateAsync(IAgentTaskStore tasks, string id,
        Func<JsonObject?, JsonObject?> update, CancellationToken token)
    {
        if (tasks is IAtomicAgentTaskStore atomic)
        {
            for (var attempt = 0; ; attempt++)
            {
                token.ThrowIfCancellationRequested();
                var before = await tasks.GetAsync(id, token);
                var next = update(before == null ? null : AgentGateway.Copy(before));
                if (next == null) return before;
                if (await atomic.CompareAndSetAsync(id, before, next, token)) return next;
                // Yield a contended task to other requests and retry on the latest state.
                if (attempt >= 127) throw new InvalidOperationException("Task store is busy.");
                await Task.Delay(Random.Shared.Next(1, Math.Min(25, 2 + attempt)), token);
            }
        }

        var gates = ByStore.GetOrCreateValue(tasks);
        Gate gate;
        lock (gates)
        {
            if (!gates.TryGetValue(id, out gate!)) gates[id] = gate = new();
            gate.Users++;
        }
        try
        {
            await gate.Mutex.WaitAsync(token);
            try
            {
                var before = await tasks.GetAsync(id, token);
                var next = update(before);
                if (next != null) await tasks.SetAsync(next, token);
                return next ?? before;
            }
            finally { gate.Mutex.Release(); }
        }
        finally
        {
            lock (gates)
            {
                if (--gate.Users == 0)
                {
                    gates.Remove(id);
                    gate.Mutex.Dispose();
                }
            }
        }
    }
}
