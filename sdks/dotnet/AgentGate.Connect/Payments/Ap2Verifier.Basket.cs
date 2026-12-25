using System.Text.Json.Nodes;

namespace AgentGate.Connect.Payments;

public sealed partial class Ap2Verifier
{
    private sealed class Edge(int to, int reverse, long capacity)
    {
        public readonly int To = to;
        public readonly int Reverse = reverse;
        public long Remaining = capacity;
    }

    // Source -> each required line -> acceptable product IDs -> sink.
    // Residual edges allow an earlier flexible line to be reassigned when
    // a later line has only one acceptable product. Quantities are capacities,
    // so runtime is independent of how many units of one SKU were requested.
    private static bool CoversBasket(JsonArray? basket, JsonArray? requirements)
    {
        if (basket is not { Count: > 0 and <= 500 } || requirements is not { Count: > 0 and <= 500 }) return false;
        var counts = new Dictionary<string, long>(StringComparer.Ordinal);
        long available = 0, required = 0;
        foreach (var value in basket)
        {
            var row = value?.AsObject() ?? throw Invalid();
            var id = Txt(row["id"]);
            if (string.IsNullOrEmpty(id)) return false;
            var quantity = row.ContainsKey("quantity") ? Integer(row["quantity"], true) : 1;
            counts[id] = checked(counts.GetValueOrDefault(id) + quantity);
            available = checked(available + quantity);
        }
        int source = 0, sink = 1 + requirements.Count + counts.Count;
        var graph = Enumerable.Range(0, sink + 1).Select(_ => new List<Edge>()).ToArray();
        void Add(int from, int to, long capacity)
        {
            graph[from].Add(new Edge(to, graph[to].Count, capacity));
            graph[to].Add(new Edge(from, graph[from].Count - 1, 0));
        }
        var products = new Dictionary<string, int>(StringComparer.Ordinal);
        foreach (var (id, n) in counts)
        {
            int index = 1 + requirements.Count + products.Count;
            products.Add(id, index);
            Add(index, sink, n);
        }
        for (int i = 0; i < requirements.Count; i++)
        {
            var row = requirements[i]?.AsObject() ?? throw Invalid();
            var quantity = row.ContainsKey("quantity") ? Integer(row["quantity"], true) : 1;
            required = checked(required + quantity);
            Add(source, i + 1, quantity);
            var choices = new HashSet<int>();
            foreach (var item in row["acceptable_items"]?.AsArray() ?? throw Invalid())
            {
                var id = Txt(item?["id"]) ?? throw Invalid();
                if (products.TryGetValue(id, out var index) && choices.Add(index)) Add(i + 1, index, quantity);
            }
            if (choices.Count == 0) return false;
        }
        if (available != required) return false;
        var levels = new int[graph.Length];
        var cursors = new int[graph.Length];
        bool BuildLevels()
        {
            Array.Fill(levels, -1);
            Array.Clear(cursors);
            levels[source] = 0;
            var queue = new Queue<int>();
            queue.Enqueue(source);
            while (queue.TryDequeue(out var node))
                foreach (var edge in graph[node])
                    if (edge.Remaining > 0 && levels[edge.To] == -1)
                    {
                        levels[edge.To] = levels[node] + 1;
                        queue.Enqueue(edge.To);
                    }
            return levels[sink] != -1;
        }
        long Send(int node, long remaining)
        {
            if (node == sink) return remaining;
            var edges = graph[node];
            while (cursors[node] < edges.Count)
            {
                var edge = edges[cursors[node]];
                if (edge.Remaining > 0 && levels[edge.To] == levels[node] + 1)
                {
                    var sent = Send(edge.To, Math.Min(remaining, edge.Remaining));
                    if (sent > 0)
                    {
                        edge.Remaining -= sent;
                        graph[edge.To][edge.Reverse].Remaining += sent;
                        return sent;
                    }
                }
                cursors[node]++;
            }
            return 0;
        }
        while (required > 0 && BuildLevels())
        {
            long sent;
            while (required > 0 && (sent = Send(source, required)) > 0) required -= sent;
        }
        return required == 0;
    }
}
