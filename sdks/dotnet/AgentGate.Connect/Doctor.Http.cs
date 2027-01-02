using System.Net.Http.Headers;
using System.Text;
using System.Text.Json.Nodes;

namespace AgentGate.Connect;

public sealed partial class Doctor
{
    private static Uri? Resolve(Uri? root, string? reference)
    {
        if (string.IsNullOrEmpty(reference) || reference.Length > 4096 ||
            (root == null && reference.IndexOfAny(['?', '#']) >= 0) ||
            reference.Any(c => c == '\\' || char.IsWhiteSpace(c) || char.IsControl(c))) return null;
        if (!Uri.TryCreate(root, reference, out var url) || !url.IsAbsoluteUri ||
            url.Scheme is not ("http" or "https") || url.UserInfo.Length != 0 || url.Host.Length == 0 ||
            url.Host.Contains('%')) return null;
        // The operator's starting address is deliberately stricter. Documents
        // may use query strings. Fragments are never sent to a server.
        return url.Fragment.Length == 0 ? url : new UriBuilder(url) { Fragment = "" }.Uri;
    }

    private static bool Same(Uri a, Uri b) => a.Scheme == b.Scheme && a.IdnHost == b.IdnHost && a.Port == b.Port;

    // Further requests go to the configured endpoint, not the last redirect.
    // Never attach a session issued elsewhere to the original endpoint.
    private static string AcceptSession(Uri? endpoint, Uri? issuer, IEnumerable<string> fields)
    {
        Require(endpoint != null && issuer != null && Same(endpoint, issuer));
        using var values = fields.GetEnumerator();
        Require(values.MoveNext());
        var id = values.Current;
        Require(!values.MoveNext() && id.Length is > 0 and <= 2048 && id.All(c => c is >= '!' and <= '~'));
        return id;
    }

    private static readonly UTF8Encoding Utf8 = new(false, true);
    private sealed record Page(int Status = 0, string Media = "", string Body = "",
        HttpResponseHeaders? Headers = null, Uri? Final = null, bool AllowsPost = false)
    {
        public string Header(string name) => Headers != null && Headers.TryGetValues(name, out var values)
            ? string.Join(",", values) : "";

        public JsonObject? Document()
        {
            if (Status != 200 || (Media != "application/json" && !Media.EndsWith("+json", StringComparison.Ordinal))) return null;
            try { return Parse(Utf8.GetBytes(Body)) as JsonObject; }
            catch (System.Text.Json.JsonException) { return null; }
        }
    }

    private sealed class Site(Uri target, int timeout, Dictionary<string, string> auth) : Channel, IDisposable
    {
        internal Uri Base { get; } = target;
        internal bool OriginViolation { get; private set; }
        internal Evidence? Contract { get; init; }
        internal Uri? Endpoint { get; set; }
        private readonly HttpClient client = OutboundHttp.Client();

        internal SiteOptions Limits { get; init; } = new();
        private readonly HttpClient anonymousClient = PublicHttps.Create();
        public void Dispose() { client.Dispose(); anonymousClient.Dispose(); }

        private async Task<string> Read(Stream stream, int? sseId, CancellationToken token, Encoding? textEncoding = null)
        {
            byte[] buffer = new byte[8192];
            using var output = new MemoryStream();
            var data = new StringBuilder();
            int count = 0;
            bool cr = false, first = true;
            string eventType = "";
            while (true)
            {
                int n = await stream.ReadAsync(buffer, token);
                if (n == 0) break;
                count += n;
                Require(count <= Limits.MaxResponseBytes);
                if (sseId == null)
                {
                    output.Write(buffer, 0, n);
                    continue;
                }
                for (int i = 0; i < n; i++)
                {
                    byte b = buffer[i];
                    if (cr && b == '\n') { cr = false; continue; }
                    cr = b == '\r';
                    if (!cr && b != '\n') { output.WriteByte(b); continue; }
                    string line = Utf8.GetString(output.GetBuffer(), 0, (int)output.Length);
                    output.SetLength(0);
                    if (first) { line = line.TrimStart('\ufeff'); first = false; }
                    if (line.StartsWith("event:", StringComparison.Ordinal))
                        eventType = line[(line.StartsWith("event: ", StringComparison.Ordinal) ? 7 : 6)..];
                    else if (line == "event") eventType = "";
                    if (line.StartsWith("data:", StringComparison.Ordinal))
                        data.Append(line.AsSpan(line.StartsWith("data: ", StringComparison.Ordinal) ? 6 : 5)).Append('\n');
                    if (line.Length == 0)
                    {
                        if (data.Length != 0 && eventType is "" or "message")
                        {
                            string frame = data.ToString();
                            if (!string.IsNullOrWhiteSpace(frame) && Unpack(Parse(Utf8.GetBytes(frame)), sseId.Value) != null)
                                return frame;
                        }
                        data.Clear();
                        eventType = "";
                    }
                }
            }
            Require(sseId == null);
            return OutboundHttp.Decode(textEncoding ?? Utf8, output.GetBuffer().AsSpan(0, (int)output.Length));
        }

        private async Task<Page> Fetch(Uri? uri, CancellationToken stop, bool anonymous = false,
            string? accept = null, string? origin = null, bool head = false, bool registry = false,
            JsonObject? rpc = null, int? id = null, int hops = 0)
        {
            if (uri == null) throw new InvalidDataException();
            bool remote = !Same(uri, Base);
            if (remote && (uri.Scheme != "https" || !Limits.AllowCrossOrigin && !(anonymous && registry && rpc == null
                && uri.IdnHost == "registry.modelcontextprotocol.io" && uri.IsDefaultPort)))
                throw new InvalidDataException();
            anonymous |= remote;
            using var limit = CancellationTokenSource.CreateLinkedTokenSource(stop);
            limit.CancelAfter(timeout);
            using var request = new HttpRequestMessage(rpc != null ? HttpMethod.Post : head ? HttpMethod.Head : HttpMethod.Get, uri);
            if (Contract is { } contract)
            {
                if (rpc != null && contract.Pin != null && uri.AbsoluteUri != contract.Pin)
                {
                    contract.Blocked = "MCP endpoint changed";
                    throw new InvalidDataException();
                }
                anonymous |= head || uri.AbsoluteUri != (rpc == null ? contract.Card : contract.Pin);
            }
            if (!anonymous)
                foreach (var (key, value) in auth) OutboundHttp.AddHeader(request, key, value);
            if (accept != null) request.Headers.Add("Accept", accept);
            if (origin != null) request.Headers.Add("Origin", origin);
            if (rpc != null)
            {
                var method = Text(rpc["method"]);
                if (method is not ("server/discover" or "initialize" or "notifications/initialized" or "tools/list"))
                    throw new InvalidDataException();
                request.Content = new StringContent(rpc.ToJsonString(), Utf8, "application/json");
                if (method == "server/discover" || Protocol == Modern)
                {
                    request.Headers.Add("Mcp-Method", method);
                    request.Headers.Add("Mcp-Protocol-Version", Modern);
                }
                else if (Protocol != null) request.Headers.Add("Mcp-Protocol-Version", Protocol);
                if (Session != null) request.Headers.Add("Mcp-Session-Id", Session);
            }
            using var response = await (remote ? anonymousClient : client).SendAsync(request, HttpCompletionOption.ResponseHeadersRead, limit.Token);
            if (Contract == null && !registry && hops < Limits.MaxRedirects && uri.AbsolutePath != Ucp &&
                (int)response.StatusCode is >= 300 and < 400 && response.Headers.Location is { } location)
            {
                var next = Resolve(uri, location.OriginalString) ?? throw new InvalidDataException();
                if (!Same(next, Base) && !Limits.AllowCrossOrigin)
                {
                    OriginViolation = true;
                    return new();
                }
                if (rpc != null && Session != null && !Same(uri, next)) throw new InvalidDataException();
                response.Dispose();
                return await Fetch(next, stop, anonymous, accept, origin, head, registry, rpc, id, hops + 1);
            }
            if (rpc != null && Contract != null && (int)response.StatusCode is >= 300 and < 400)
            {
                Contract.Blocked = "MCP endpoint redirected";
                throw new InvalidDataException();
            }
            var media = OutboundHttp.MediaType(response);
            string body = "";
            bool htmlError = rpc == null && media.Contains("html", StringComparison.Ordinal) && (int)response.StatusCode >= 400;
            if (!head && ((int)response.StatusCode == 200 || htmlError) && (rpc == null || id != null))
            {
                using var stream = await response.Content.ReadAsStreamAsync(limit.Token);
                var encoding = rpc == null && (media == "" || media.StartsWith("text/") || media == "application/xhtml+xml")
                    ? OutboundHttp.TextEncoding(response) : null;
                body = await Read(stream, media == "text/event-stream" ? id : null, limit.Token, encoding);
            }
            // HttpClient classifies Allow as a content header.
            var allowsPost = response.StatusCode == System.Net.HttpStatusCode.MethodNotAllowed
                && (!response.Content.Headers.Contains("Allow")
                    || response.Content.Headers.Allow.Contains("POST", StringComparer.OrdinalIgnoreCase));
            return new((int)response.StatusCode, media, body, response.Headers, uri, allowsPost);
        }

        public async Task<Page> Get(string? reference, CancellationToken token, bool anonymous = false,
            string? accept = null, string? origin = null, bool head = false, bool registry = false)
        {
            try { return await Fetch(Resolve(Base, reference), token, anonymous, accept, origin, head, registry); }
            catch (Exception e) when (!token.IsCancellationRequested && e is HttpRequestException or IOException
                or InvalidDataException or System.Text.DecoderFallbackException or OperationCanceledException)
            { return new(); }
        }

        protected override async Task<JsonObject?> Exchange(JsonObject msg, int? id, CancellationToken cancel)
        {
            var page = await Fetch(Endpoint, cancel, accept: "application/json, text/event-stream", rpc: msg, id: id);
            string? method = Text(msg["method"]);
            if (page.Status is 401 or 403) Denied = page.Status;
            if (method == "server/discover" && page.Status is >= 400 and not (401 or 403))
                throw new DiscoveryUnsupported();
            if (id == null && page.Status is >= 200 and < 300) return null;
            Require(id != null && page.Status == 200 && page.Media is "application/json" or "text/event-stream");
            var response = Unpack(Parse(Utf8.GetBytes(page.Body)), id!.Value) ?? throw new InvalidDataException();
            if (method == "initialize" && page.Headers!.TryGetValues("Mcp-Session-Id", out var ids))
                Session = AcceptSession(Endpoint, page.Final, ids);
            if (Contract != null)
            {
                if (method is "initialize" or "server/discover") Contract.Info = response;
                if (method == "tools/list" && response["tools"] is JsonArray entries)
                {
                    Contract.Tools ??= [];
                    Contract.Tools.AddRange(entries.OfType<JsonObject>());
                }
            }
            return response;
        }
    }
}
