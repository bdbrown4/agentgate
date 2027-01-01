using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Http;

namespace AgentGate.Connect;

public sealed partial class AgentGateway
{
    /// ASP.NET permits only one response writer. Closing stops new progress,
    /// drains any write already in flight and detaches the live HTTP context.
    /// A handler can retain its progress callback after a timeout.
    private sealed class McpProgressWriter(HttpContext http, JsonNode? token, CancellationToken cancellation)
    {
        private readonly Lock gate = new();
        private HttpContext? destination = http;
        private Task tail = Task.CompletedTask;

        public async Task ReportAsync(double value, double? total, string? message)
        {
            Task previous;
            TaskCompletionSource finished;
            lock (gate)
            {
                if (destination is null || cancellation.IsCancellationRequested) return;
                previous = tail;
                finished = new(TaskCreationOptions.RunContinuationsAsynchronously);
                tail = finished.Task;
            }

            try
            {
                await previous;
                HttpContext? target;
                lock (gate) target = destination;
                if (target is null || cancellation.IsCancellationRequested) return;

                JsonObject data = new() { ["progressToken"] = token?.DeepClone(), ["progress"] = value };
                if (total.HasValue) data["total"] = total;
                if (message != null) data["message"] = message;
                await FrameAsync(target, new JsonObject
                {
                    ["jsonrpc"] = "2.0",
                    ["method"] = "notifications/progress",
                    ["params"] = data
                });
            }
            finally
            {
                // The caller observes its own write failure. Later writes and
                // shutdown depend only on completion of the preceding write.
                finished.SetResult();
            }
        }

        public Task CloseAsync()
        {
            lock (gate)
            {
                destination = null;
                return tail;
            }
        }
    }
}
