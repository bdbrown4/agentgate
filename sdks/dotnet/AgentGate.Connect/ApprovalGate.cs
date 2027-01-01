using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.WebUtilities;
using static AgentGate.Connect.AgentGateway;

namespace AgentGate.Connect;

/// <summary>Notification data. The URL is navigation only when the host verifies a human session.</summary>
public sealed record ApprovalRequest(string Id, string Url, string Tool, Principal Principal, JsonNode? Arguments, long ExpiresAt);

/// <summary>Try a host channel, returning null to continue to the next delivery mechanism.</summary>
public sealed record ApprovalChannel(string Name, Func<ApprovalRequest, CancellationToken, ValueTask<JsonObject?>> Deliver);

/// <summary>Human review policy. Set a shared CSRF secret and authenticated reviewer when serving multiple workers.</summary>
public sealed record ApprovalOptions(string Path = "/approvals", int TtlMs = 300_000, int PendingLimit = 10,
    Func<string, string>? Url = null, IReadOnlyList<string>? Require = null, Func<string, Principal, bool>? Required = null,
    Func<ApprovalRequest, Task>? OnRequest = null, Action<JsonObject>? OnEvent = null,
    Func<string, JsonNode?, string>? Describe = null,
    Func<HttpContext, JsonObject, ValueTask<Principal?>>? AuthenticateApprover = null,
    bool SeparateRequester = false, bool AllowAnonymousDecisions = false,
    string? CsrfSecret = null, IReadOnlyList<ApprovalChannel>? Channels = null);

/// <summary>Decision store, authenticated review page and single-use MCP continuation support.</summary>
public sealed class ApprovalGate : IApprovalService
{
    private readonly IStateStore store;
    private readonly ApprovalOptions options;
    internal ApprovalOptions ReviewOptions => options;
    private readonly byte[] secret;
    private readonly TimeSpan ttl;
    private AgentGateway? gateway;
    private static long Now => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    /// <summary>All SDK stores support the atomic operations needed for human decisions.</summary>
    public ApprovalGate(IStateStore store, ApprovalOptions? options = null)
    {
        this.store = store;
        var o = options ?? new();
        if (!store.TakeIsAtomic || o.TtlMs <= 0 || o.PendingLimit <= 0 || o.CsrfSecret == "" ||
            !Regex.IsMatch(o.Path, @"\A(?:/[a-zA-Z0-9_-]+)+\z"))
            throw new ArgumentException("Approvals require atomic storage, a safe path and positive limits.");
        this.options = o with { Require = o.Require?.ToArray(), Channels = o.Channels?.ToArray() };
        secret = o.CsrfSecret != null ? Encoding.UTF8.GetBytes(o.CsrfSecret) : RandomNumberGenerator.GetBytes(32);
        ttl = TimeSpan.FromMilliseconds(o.TtlMs);
    }

    /// <summary>Resolve the configured review page URL.</summary>
    public string Url(string id) => options.Url?.Invoke(id) ?? (gateway?.Absolute(options.Path) ?? options.Path) + "/" + id;
    /// <summary>Check the host matcher. A tool's own approval requirement always takes precedence.</summary>
    public bool IsRequired(string tool, Principal principal) =>
        options.Require?.Contains("*") == true || options.Require?.Contains(tool) == true ||
        options.Required?.Invoke(tool, principal) == true;

    private async Task NotifyAsync(ApprovalRequest request)
    {
        try { await options.OnRequest!(request).ConfigureAwait(false); }
        catch (Exception ex) { System.Diagnostics.Trace.TraceError("Approval notification failed: {0}", ex.GetType().Name); }
    }

    private void Event(JsonObject row, string agent, bool ok)
    {
        var item = new JsonObject
        {
            ["type"] = "approval",
            ["agent"] = agent,
            ["ok"] = ok,
            ["tool"] = Str(row["tool"]),
            ["approvalId"] = Str(row["id"])
        };
        gateway?.Emit(Copy(item));
        try { options.OnEvent?.Invoke(item); }
        catch (Exception e) { System.Diagnostics.Trace.TraceError("Approval event callback failed: {0}", e.GetType().Name); }
    }

    /// <summary>Return a detached live record.</summary>
    public async ValueTask<JsonObject?> GetAsync(string id, CancellationToken token = default) =>
        await store.GetAsync("approval:" + id, token) is JsonObject row &&
        Str(row["id"]) == id && (long?)row["expiresAt"] > Now ? row : null;

    private async ValueTask<bool> Slots(JsonObject approval, bool reserve, CancellationToken token)
    {
        var principal = (string)approval["principalId"]!;
        var id = (string)approval["id"]!;
        var key = "approval-pending:" + principal;
        for (var i = 0; i < 64; i++)
        {
            var old = await store.GetAsync(key, token);
            if (old == null && !reserve) return true;
            var now = Now;
            var slots = new JsonObject();
            if (old is JsonValue)
            {
                // Read through a pre-upgrade numeric counter once.
                if ((long)old > 0)
                {
                    foreach (var binding in await store.ListAsync("approval:", token))
                    {
                        if (await store.GetAsync(binding, token) is JsonObject row &&
                            Str(row["status"]) == "pending" && Str(row["principalId"]) == principal &&
                            Str(row["id"]) is string other && binding == "approval:" + other &&
                            (long?)row["expiresAt"] > now)
                            slots[other] = (long)row["expiresAt"]!;
                    }
                }
            }
            else if (old != null)
            {
                foreach (var (name, value) in old.AsObject())
                {
                    long until = (long)value!;
                    if (until > now) slots[name] = until;
                }
            }
            bool allowed = !reserve || slots.Count < options.PendingLimit;
            if (reserve && allowed) slots[id] = (long)approval["expiresAt"]!;
            if (!reserve) slots.Remove(id);
            if (!allowed && old is not JsonValue) return false;
            long latest = now + 1000;
            foreach (var entry in slots) latest = Math.Max(latest, (long)entry.Value!);
            var lifetime = TimeSpan.FromMilliseconds(latest - now);
            bool won = old == null ? await store.AddAsync(key, slots, lifetime, token) :
                await store.CompareAndSetAsync(key, old, slots, lifetime, token);
            if (won) return allowed;
        }
        throw new InvalidOperationException("Could not update pending approval slots.");
    }

    private async ValueTask ReleaseSlot(JsonObject row)
    {
        for (int attempt = 0; attempt < 3; attempt++)
        {
            try { await Slots(row, false, CancellationToken.None); return; }
            catch (Exception e)
            {
                System.Diagnostics.Trace.TraceError("Approval slot cleanup failed: {0}", e.GetType().Name);
            }
        }
    }

    private async ValueTask<JsonObject?> Finish(string id, string status, Principal? who, CancellationToken token)
    {
        var row = await GetAsync(id, token);
        if (row == null || Str(row["status"]) != "pending") return null;
        var next = Copy(row);
        next["status"] = status;
        next["decidedAt"] = Now;
        if (who != null)
        {
            next["approverId"] = who.Id;
            next["approverName"] = who.Name;
            if (who.Tenant != null) next["approverTenant"] = who.Tenant;
        }
        token.ThrowIfCancellationRequested();
        if (!await store.CompareAndSetAsync("approval:" + id, row, next)) return null;
        Event(row, status == "revoked" ? "revoked" : who?.Id ?? (string)row["principalName"]!, status == "granted");
        await ReleaseSlot(row);
        return next;
    }

    /// <summary>Withdraw a pending request only if nobody decided it first.</summary>
    public async ValueTask<bool> RevokeAsync(string id, CancellationToken token = default) =>
        await Finish(id, "revoked", null, token) != null;

    /// <summary>Trusted host decision. For HTTP use AuthenticateApprover on the mounted page.</summary>
    public ValueTask<JsonObject?> DecideAsync(string id, string decision, Principal? approver = null, CancellationToken token = default) =>
        Finish(id, decision switch
        {
            "approve" => "granted",
            "deny" => "denied",
            _ => throw new ArgumentException("Invalid decision", nameof(decision))
        }, approver, token);

    private JsonObject Pending(string id) => new() { ["kind"] = "pending", ["id"] = id, ["url"] = Url(id) };

    /// <summary>Bind caller, tool, arguments and optional revision. Spend a grant once.
    /// Independent decisions require an identified approver other than the requesting principal.</summary>
    public async ValueTask<JsonObject> CheckAsync(Principal principal, string tool, JsonNode? args,
        string? revision = null, bool independent = false, CancellationToken token = default)
    {
        args = args?.DeepClone();
        var hash = Arguments.HashArguments(args);
        var match = $"approval-match:{principal.Id}:{tool}:{hash}";
        for (var retry = 0; retry < 12; retry++)
        {
            var previous = Str(await store.GetAsync(match, token));
            var row = string.IsNullOrEmpty(previous) ? null : await GetAsync(previous, token);
            if (row != null)
            {
                if (Str(row["principalId"]) != principal.Id || Str(row["tool"]) != tool || Str(row["argsHash"]) != hash)
                    throw new InvalidOperationException("Approval binding mismatch.");
                var key = "approval:" + previous;
                var status = Str(row["status"]);
                if (Str(row["revision"]) != revision || Str(row["tenant"]) != principal.Tenant)
                {
                    if (status is "pending" or "granted")
                    {
                        var superseded = Copy(row);
                        superseded["status"] = "superseded";
                        token.ThrowIfCancellationRequested();
                        if (!await store.CompareAndSetAsync(key, row, superseded)) continue;
                        Event(row, principal.Name, false);
                        if (status == "pending") await ReleaseSlot(row);
                    }
                }
                else if (status == "pending") return Pending(previous!);
                else if (status == "granted")
                {
                    if (await store.TakeAsync(key, token) is not JsonObject grant || Str(grant["status"]) != "granted"
                        || (long)grant["expiresAt"]! <= Now) continue;
                    if (!independent || (Str(grant["approverId"]) is { Length: > 0 } reviewer && reviewer != principal.Id))
                        return new JsonObject { ["kind"] = "approved" };
                    Event(row, principal.Name, false);
                }
                else if (status == "denied")
                {
                    if (await store.CompareAndSetAsync(match, previous, "", token: token))
                        return new JsonObject { ["kind"] = "denied", ["id"] = previous };
                    continue;
                }
            }
            var id = WebEncoders.Base64UrlEncode(RandomNumberGenerator.GetBytes(18));
            var now = Now;
            var fresh = new JsonObject
            {
                ["id"] = id,
                ["tool"] = tool,
                ["principalId"] = principal.Id,
                ["principalName"] = principal.Name,
                ["argsHash"] = hash,
                ["args"] = args?.DeepClone(),
                ["status"] = "pending",
                ["createdAt"] = now,
                ["expiresAt"] = now + options.TtlMs
            };
            if (principal.Tenant != null) fresh["tenant"] = principal.Tenant;
            if (revision != null) fresh["revision"] = revision;
            if (options.Describe != null) fresh["terms"] = options.Describe(tool, args?.DeepClone());
            // From reservation through publication (or cleanup), complete
            // this small transaction independently of the transport lifetime.
            token.ThrowIfCancellationRequested();
            bool reserved = false, won = false;
            try
            {
                try { reserved = await Slots(fresh, true, CancellationToken.None); }
                catch
                {
                    // Store acknowledgment might have failed after the write.
                    await ReleaseSlot(fresh);
                    throw;
                }
                if (!reserved)
                {
                    if (Str(await store.GetAsync(match, token)) != previous) continue;
                    throw new InvalidOperationException("Too many pending approvals.");
                }
                await store.SetAsync("approval:" + id, fresh, ttl);
                try
                {
                    won = previous == null ? await store.AddAsync(match, id, ttl)
                        : await store.CompareAndSetAsync(match, previous, id, ttl);
                }
                catch
                {
                    won = Str(await store.GetAsync(match)) == id;
                    if (!won) throw;
                }
            }
            finally
            {
                if (reserved && !won)
                {
                    try { await store.DeleteAsync("approval:" + id); }
                    finally { await ReleaseSlot(fresh); }
                }
            }
            if (!won) continue;
            if (options.OnRequest != null)
                _ = NotifyAsync(new(id, Url(id), tool, principal, args, now + options.TtlMs));
            return Pending(id);
        }
        throw new InvalidOperationException("Could not create an approval request.");
    }

    /// <inheritdoc/>
    public void Mount(AgentGateway gateway)
    {
        if (this.gateway != null) throw new InvalidOperationException("Create a separate approval gate per gateway.");
        this.gateway = gateway;
        gateway.Route("GET", options.Path + "/*", Handle).Route("POST", options.Path + "/*", Handle);
    }

    private string FormToken(JsonObject row, Principal reviewer) => WebEncoders.Base64UrlEncode(HMACSHA256.HashData(secret,
        Encoding.UTF8.GetBytes($"{row["id"]}:{row["status"]}:{row["argsHash"]}:{reviewer.Id}")));

    private static Task Html(HttpContext c, string body, int status = 200)
    {
        var res = c.Response;
        res.StatusCode = status;
        res.ContentType = "text/html; charset=utf-8";
        res.Headers.CacheControl = "no-store";
        res.Headers["Referrer-Policy"] = "no-referrer";
        res.Headers.ContentSecurityPolicy = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
        return res.WriteAsync("""
            <!doctype html><html lang="en"><head><meta charset="utf-8">
            <meta name="viewport" content="width=device-width,initial-scale=1"><title>Approval</title>
            <style>body{font:16px/1.5 system-ui;max-width:40rem;margin:3rem auto;padding:0 1rem}
            pre{overflow:auto;background:#f6f8fa;padding:1rem}button{font:inherit;padding:.5rem 1rem;margin-right:1rem}
            button:first-of-type{background:#1a7f37;color:white}</style></head><body>
            """ + body + "</body></html>", c.RequestAborted);
    }

    private static string Page(JsonObject row, string? csrf = null)
    {
        string Escape(string key) => WebUtility.HtmlEncode(DisplayText.Visible(Str(row[key]) ?? ""));
        var body = $"<h1>Approval {Escape("status")}</h1><p><strong>{Escape("tool")}</strong> wants to run as <code>{Escape("principalName")}</code>.</p>";
        if (row["terms"] != null) body += $"<p><strong>What this does</strong> {Escape("terms")}</p>";
        var evidence = row["args"]?.ToJsonString(new JsonSerializerOptions
        { MaxDepth = 256, WriteIndented = true, Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping }) ?? "null";
        body += $"<h2>Arguments</h2><pre>{WebUtility.HtmlEncode(DisplayText.Visible(evidence, formatted: true))}</pre>";
        switch (Str(row["status"]))
        {
            case "pending":
                var until = DateTimeOffset.FromUnixTimeMilliseconds((long)row["expiresAt"]!);
                body += "<form method=\"post\">";
                if (csrf != null) body += $"<input type=\"hidden\" name=\"csrf\" value=\"{WebUtility.HtmlEncode(csrf)}\">";
                body += "<button name=\"decision\" value=\"approve\">Approve</button><button name=\"decision\" value=\"deny\">Deny</button></form>";
                body += $"<p>Expires {until:O}</p>";
                break;
            case "superseded": body += "<p>These terms changed. Review the newer request.</p>"; break;
            default:
                var by = row["approverName"] == null ? "" : " by " + Escape("approverName");
                body += $"<p>This request was {Escape("status")}{by}. You can close this page.</p>";
                break;
        }
        return body;
    }

    private async Task Handle(HttpContext c, Principal _)
    {
        var req = c.Request;
        var token = c.RequestAborted;
        var id = RequestPath(req)[gateway!.Path(options.Path + "/").Length..].TrimEnd('/');
        var row = Regex.IsMatch(id, @"\A[a-zA-Z0-9_-]{1,128}\z") ? await GetAsync(id, token) : null;
        if (row == null) { await JsonAsync(c, new JsonObject { ["error"] = "not_found" }, 404); return; }
        string? csrf = null;
        Principal? who = null;
        if (options.AuthenticateApprover != null)
        {
            who = await options.AuthenticateApprover(c, Copy(row));
            if (who == null || who.Anonymous || string.IsNullOrEmpty(who.Id))
            { await Html(c, "Sign in to decide this request.", 401); return; }
            if (!who.Scopes.Contains("approvals:admin"))
            {
                if (Str(row["tenant"]) is { Length: > 0 } tenant && tenant != who.Tenant)
                { await JsonAsync(c, new JsonObject { ["error"] = "not_found" }, 404); return; }
                if (options.SeparateRequester && Str(row["principalId"]) == who.Id)
                { await Html(c, "The requester cannot approve their own request.", 403); return; }
            }
            csrf = FormToken(row, who);
        }
        else if (req.Method == "POST" && !options.AllowAnonymousDecisions)
        { await Html(c, "Approval decisions need an authenticated approver.", 401); return; }
        if (req.Method == "GET") { await Html(c, Page(row, csrf)); return; }
        if (req.Headers.ContainsKey("Origin") && !gateway.SameOrigin(req.Headers.Origin.ToString()) ||
            req.Headers.TryGetValue("Sec-Fetch-Site", out var fetchSite) &&
                fetchSite.ToString() is not ("none" or "same-origin"))
        {
            await Html(c, "This form did not come from the approval page.", 403);
            return;
        }
        using var reader = new StreamReader(req.Body, Encoding.UTF8, leaveOpen: true);
        var form = QueryHelpers.ParseQuery(await reader.ReadToEndAsync(token));
        form.TryGetValue("csrf", out var submitted);
        if (csrf != null && !CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(csrf), Encoding.UTF8.GetBytes(submitted.ToString())))
        { await Html(c, "This form is stale or did not come from the approval page.", 403); return; }
        form.TryGetValue("decision", out var decision);
        if (decision.ToString() is not ("approve" or "deny"))
        { await JsonAsync(c, new JsonObject { ["error"] = "invalid_decision" }, 400); return; }
        var next = await DecideAsync(id, decision.ToString(), who, token);
        if (next != null) await Html(c, Page(next));
        else if (await GetAsync(id, token) is { } prior) await Html(c, Page(prior), 409);
        else await JsonAsync(c, new JsonObject { ["error"] = "not_found" }, 404);
    }

    private static JsonObject Failure(string message) => new()
    {
        ["isError"] = true,
        ["content"] = new JsonArray(new JsonObject { ["type"] = "text", ["text"] = message })
    };

    /// <inheritdoc/>
    public async ValueTask<JsonObject?> AuthorizeAsync(CallContext context, JsonObject descriptor,
        JsonObject arguments, JsonObject parameters, bool modern)
    {
        var who = context.Principal;
        var name = (string)descriptor["name"]!;
        var token = context.Cancellation;
        if (!Bool(descriptor["requiresApproval"]) && !IsRequired(name, who)) return null;
        static JsonObject Invalid(string s) => new()
        { ["error"] = new JsonObject { ["code"] = -32602, ["message"] = s } };
        if (modern && parameters.ContainsKey("requestState"))
        {
            var raw = Str(parameters["requestState"]);
            if (string.IsNullOrEmpty(raw) || await store.TakeAsync("mcp:mrtr:" + raw, token) is not JsonObject pinned)
                return Invalid("Unknown, expired or already-used requestState: retry the original call");
            if (Str(pinned["principal"]) != who.Id || Str(pinned["tool"]) != name ||
                Arguments.HashArguments(JsonNode.Parse((string)pinned["args"]!)) != Arguments.HashArguments(arguments))
                return Invalid("requestState does not match this principal, tool and arguments");
        }
        if (modern && parameters["inputResponses"] is JsonObject input && input["approval"] is JsonObject approval &&
            Str(approval["action"]) is "decline" or "cancel")
            return Failure("Approval declined: the call was not executed.");
        JsonObject outcome;
        try { outcome = await CheckAsync(who, name, arguments, token: token); }
        catch (Exception) when (!token.IsCancellationRequested)
        { return Failure("Approval service unavailable; the call was not executed. Try again later."); }
        if (Str(outcome["kind"]) == "approved") return null;
        var id = (string)outcome["id"]!;
        var url = Url(id);
        var notice = new JsonObject
        { ["id"] = id, ["url"] = url, ["tool"] = name, ["status"] = Str(outcome["kind"]), ["channel"] = "link" };
        if (Str(outcome["kind"]) == "denied")
        {
            var denied = Failure("Approval denied: a human rejected this call.");
            denied["structuredContent"] = new JsonObject { ["approval"] = notice };
            return denied;
        }
        if (modern && context.ClientCapabilities?["elicitation"] is JsonObject)
        {
            var state = Guid.NewGuid().ToString();
            var encoded = TextJson(arguments);
            await store.SetAsync("mcp:mrtr:" + state, new JsonObject
            {
                ["principal"] = who.Id,
                ["tool"] = name,
                ["args"] = encoded,
                ["approvalId"] = id
            }, TimeSpan.FromMinutes(10), token);
            var message = $"Approve {name}? It will run with your permissions. The human must decide at {url} - answering here alone does not authorize it. Arguments: {DisplayText.Limit(DisplayText.Visible(encoded), 300)}";
            var schema = JsonNode.Parse("""
                {"type":"object","properties":{"decision":{"type":"string","enum":["approve","deny"],"title":"Decision"}},"required":["decision"]}
                """);
            var prompt = new JsonObject
            {
                ["method"] = "elicitation/create",
                ["params"] = new JsonObject { ["mode"] = "form", ["message"] = message, ["requestedSchema"] = schema }
            };
            return new JsonObject
            {
                ["resultType"] = "input_required",
                ["requestState"] = state,
                ["inputRequests"] = new JsonObject { ["approval"] = prompt }
            };
        }
        var result = Failure($"Approval required: open {url} and approve, then retry this call.");
        foreach (var channel in options.Channels ?? [])
        {
            try
            {
                var delivered = await channel.Deliver(new(id, url, name, who, Copy(arguments), 0), token);
                if (delivered == null) continue;
                result = Copy(delivered);
                notice["channel"] = channel.Name;
                break;
            }
            catch (Exception ex) when (!token.IsCancellationRequested)
            { System.Diagnostics.Trace.TraceError("Approval delivery failed: {0}", ex.GetType().Name); }
        }
        if (descriptor["outputSchema"] != null) result["isError"] = true;
        result["structuredContent"] ??= new JsonObject();
        result["structuredContent"]!["approval"] = notice;
        return result;
    }
}
