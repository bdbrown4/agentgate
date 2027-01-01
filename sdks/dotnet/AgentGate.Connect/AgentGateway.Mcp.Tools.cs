using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace AgentGate.Connect;

public sealed partial class AgentGateway
{
    private async Task<JsonObject?> InvokeMcpToolAsync(McpRequest request, Entry item, CallContext call)
    {
        var name = call.Tool!;
        var parameters = request.Parameters;
        var args = parameters["arguments"] as JsonObject ?? new();
        if (parameters["arguments"] is { } nonObject && nonObject is not JsonObject)
        {
            var actual = nonObject.GetValueKind() switch
            {
                JsonValueKind.Array => "array",
                JsonValueKind.String => "string",
                JsonValueKind.True or JsonValueKind.False => "boolean",
                _ => nonObject.GetValue<double>() % 1 == 0 ? "integer" : "number"
            };
            return RpcError(request.Id, -32602, $"Invalid arguments for {name}: $: expected object, got {actual}");
        }
        var compact = false;
        if (item.Project != null && args.ContainsKey("responseMode"))
        {
            var mode = Str(args["responseMode"]);
            if (mode is not ("compact" or "full")) return RpcError(request.Id, -32602, "responseMode must be \"full\" or \"compact\".");
            compact = mode == "compact";
            args.Remove("responseMode");
        }

        var callKey = request.Key(request.Id);
        using var timeout = new CancellationTokenSource();
        using var scope = CancellationTokenSource.CreateLinkedTokenSource(request.Http.RequestAborted, timeout.Token);
        var cancellation = scope.Token;
        var writer = request.Progress
            ? new McpProgressWriter(request.Http, call.Meta?["progressToken"]?.DeepClone(), cancellation)
            : null;
        JsonObject final;
        bool cancelled;
        lock (callLock)
        {
            if (!activeCalls.TryGetValue(callKey, out var group)) activeCalls[callKey] = group = [];
            group.Add(scope);
        }
        try
        {
            call = call with
            {
                Http = RequestSnapshot(request.Http, cancellation),
                Cancellation = cancellation,
                Progress = writer is null ? null : writer.ReportAsync,
                TimeoutElapsed = () => timeout.IsCancellationRequested
            };
            string? issue;
            try
            {
                (args, issue) = await ParseToolArgumentsAsync(item, args, cancellation);
            }
            catch (Exception ex)
            {
                if (cancellation.IsCancellationRequested) return null;
                return RpcError(request.Id, -32603, options.ExposeErrors ? ex.Message : "Internal error");
            }

            // A callback can yield while a plugin is retired. Recheck the exact
            // registration before replying or allowing any further work.
            if (cancellation.IsCancellationRequested) return null;
            if (!IsCurrentTool(name, item)) return RpcError(request.Id, -32602, $"Unknown tool: {name}");
            if (issue != null) return RpcError(request.Id, -32602, $"Invalid arguments for {name}: {issue}");

            JsonObject? notice = null;
            if (options.Approvals is { } approvals)
            {
                notice = await AuthorizeMcpToolAsync(approvals, request, item, call, args);
                if (cancellation.IsCancellationRequested) return null;
                if (!IsCurrentTool(name, item)) return RpcError(request.Id, -32602, $"Unknown tool: {name}");
            }

            if (notice == null)
            {
                final = await RunAdmittedToolAsync(item, args, call, compact, timeout);
            }
            else
            {
                final = Copy(notice);
                request.ApprovalPending = final["structuredContent"] is JsonObject data
                    && data["approval"] is JsonObject approval && Str(approval["status"]) == "pending";
            }
        }
        catch (OperationCanceledException) when (timeout.IsCancellationRequested && !request.Http.RequestAborted.IsCancellationRequested)
        {
            final = Failed($"Tool timed out after {item.Timeout}ms");
        }
        catch (OperationCanceledException) when (cancellation.IsCancellationRequested) { return null; }
        catch (Exception ex)
        {
            LogFailure(Logger(request.Http), name, ex);
            final = Failed(options.ExposeErrors ? ex.Message : "Tool failed");
        }
        finally
        {
            if (writer is not null) await writer.CloseAsync();
            cancelled = cancellation.IsCancellationRequested
                && (!timeout.IsCancellationRequested || request.Http.RequestAborted.IsCancellationRequested);
            FinishMcpCall(callKey, scope, call, cancelled);
        }
        return cancelled ? null : ToolReply(request, item, name, final);
    }

    private bool IsCurrentTool(string name, Entry item) => ReferenceEquals(entries["tools"].Get(name), item);

    private async ValueTask<(JsonObject Arguments, string? Issue)> ParseToolArgumentsAsync(
        Entry item, JsonObject args, CancellationToken cancellation)
    {
        try
        {
            if (item.ParseInput == null)
            {
                var issue = (options.Validator ?? GatewaySchema.Validate)(item.OriginalInput!, args, false);
                return (args, issue);
            }
            var parsed = await item.ParseInput(args, cancellation).AsTask().WaitAsync(cancellation)
                ?? throw new InvalidOperationException("ParseInput returned no object");
            return (parsed, null);
        }
        catch (InputIssue ex) { return (args, ex.Message); }
    }

    private static async ValueTask<JsonObject?> AuthorizeMcpToolAsync(IApprovalService service,
        McpRequest request, Entry item, CallContext call, JsonObject args)
    {
        try
        {
            return await service.AuthorizeAsync(call, Copy(item.Info), args, request.Parameters, request.Modern)
                .AsTask().WaitAsync(call.Cancellation);
        }
        catch (Exception)
        {
            // Unavailable approval never grants authority to run a tool.
            return Failed("Approval service unavailable; the call was not executed. Try again later.");
        }
    }

    private async Task<JsonObject> RunAdmittedToolAsync(Entry item, JsonObject args, CallContext call,
        bool compact, CancellationTokenSource timeout)
    {
        // The deadline covers the hooks and handler. Approval delivery has
        // independent cancellation and must not turn a pending reply into a timeout.
        timeout.CancelAfter(item.Timeout);
        var worker = Task.Run(() => ExecuteAsync(item, args, call, compact), call.Cancellation);
        var result = await worker.WaitAsync(call.Cancellation);
        call.Cancellation.ThrowIfCancellationRequested();
        timeout.CancelAfter(Timeout.Infinite);
        return result;
    }

    private void FinishMcpCall(McpCallKey key, CancellationTokenSource scope, CallContext call, bool cancelled)
    {
        lock (callLock)
        {
            var group = activeCalls[key];
            group.Remove(scope);
            if (group.Count == 0) activeCalls.Remove(key);
        }
        if (cancelled)
        {
            Emit(new JsonObject
            {
                ["type"] = "tool_call",
                ["tool"] = call.Tool,
                ["agent"] = call.Principal.Name,
                ["ok"] = false,
                ["cancelled"] = true
            });
        }
    }

    private JsonObject ToolReply(McpRequest request, Entry item, string name, JsonObject final)
    {
        Emit(new JsonObject
        {
            ["type"] = "tool_call",
            ["tool"] = name,
            ["agent"] = request.Caller.Name,
            ["ok"] = !Bool(final["isError"]) && final["error"] == null
        });
        if (final["error"] != null)
            return new() { ["jsonrpc"] = "2.0", ["id"] = request.Id?.DeepClone(), ["error"] = final["error"]!.DeepClone() };
        if (item.Info["outputSchema"] != null && Bool(final["isError"]) && final.ContainsKey("structuredContent"))
        {
            ResponseMetadata(final)["io.github.bdbrown4.agentgate/errorData"] = final["structuredContent"]?.DeepClone();
            final.Remove("structuredContent");
        }
        return McpReply(request, final);
    }

    private async Task<JsonObject> ExecuteAsync(Entry entry, JsonObject args, CallContext call, bool compact)
    {
        call.Cancellation.ThrowIfCancellationRequested();
        if (!IsCurrentTool(call.Tool!, entry)) return RpcError(call.RequestId, -32602, $"Unknown tool: {call.Tool}");
        JsonObject HookFailure(Exception ex)
        {
            LogFailure(Logger(call.Http), "hook for " + call.Tool, ex);
            return Failed(options.ExposeErrors ? ex.Message : "Hook failed");
        }
        JsonObject? early;
        try { early = options.BeforeToolCall == null ? null : await options.BeforeToolCall(args, call); }
        catch (Exception ex) when (ex is not OperationCanceledException) { return HookFailure(ex); }
        call.Cancellation.ThrowIfCancellationRequested();
        if (!IsCurrentTool(call.Tool!, entry)) return RpcError(call.RequestId, -32602, $"Unknown tool: {call.Tool}");
        var reply = early ?? await entry.Handler(args, call);
        call.Cancellation.ThrowIfCancellationRequested();
        try { if (options.AfterToolCall != null) reply = await options.AfterToolCall(args, call, reply) ?? reply; }
        catch (Exception ex) when (ex is not OperationCanceledException) { return HookFailure(ex); }
        call.Cancellation.ThrowIfCancellationRequested();
        return ValidateToolOutput(entry, reply, call.Tool!, compact);
    }

    private JsonObject ValidateToolOutput(Entry entry, JsonObject reply, string name, bool compact)
    {
        var wire = Copy(reply);
        if (!new[] { "content", "error", "isError", "structuredContent" }.Any(wire.ContainsKey))
            wire = new() { ["content"] = TextContent(TextJson(wire)), ["structuredContent"] = wire };
        if (entry.Info["outputSchema"] is not JsonObject schema || Bool(wire["isError"]) || wire["error"] != null)
            return wire;
        var validate = options.Validator ?? GatewaySchema.Validate;
        var full = entry.Project == null ? schema : schema["anyOf"]![0]!.AsObject();
        JsonObject Invalid(string? problem)
        {
            if (options.Validator == null && problem?.EndsWith("exceeds the work limit", StringComparison.Ordinal) == true)
            {
                Trace.TraceWarning("[agentgate] tool {0}: output validation exceeded its work limit", name);
                return Failed("Tool result withheld because output validation exceeded its work limit.");
            }
            return Failed("Tool result did not match its output schema.");
        }
        if (wire["structuredContent"] is not JsonObject data) return Invalid(null);
        if (validate(full, data, true) is { } invalid) return Invalid(invalid);
        if (compact)
        {
            var projected = entry.Project!(data);
            if (validate(schema["anyOf"]![1]!.AsObject(), projected, true) is { } issue) return Invalid(issue);
            wire["structuredContent"] = projected;
            wire["content"] = TextContent(TextJson(projected!));
        }
        return wire;
    }
}
