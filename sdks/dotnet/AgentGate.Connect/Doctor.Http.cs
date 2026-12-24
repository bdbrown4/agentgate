using System.Net.Http.Headers;
using System.Text;
using System.Text.Json.Nodes;

namespace AgentGate.Connect;

public sealed partial class Doctor
{
    private static Uri? Resolve(Uri? root, string? reference)
    {
        if (string.IsNullOrEmpty(reference) || reference.Length > 4096 ||
            reference.Any(c => c is '\\' or '?' or '#' || char.IsWhiteSpace(c) || char.IsControl(c))) return null;
        if (!Uri.TryCreate(root, reference, out var url) || !url.IsAbsoluteUri ||
            url.Scheme is not ("http" or "https") || url.UserInfo.Length != 0 || url.Host.Length == 0 ||
            url.Host.Contains('%')) return null;
        return url;
    }

    private static bool Same(Uri a, Uri b) => a.Scheme == b.Scheme && a.IdnHost == b.IdnHost && a.Port == b.Port;
    private static readonly UTF8Encoding Utf8 = new(false, true);
    private sealed record Page(int Status = 0, string Media = "", string Body = "",
        HttpResponseHeaders? Headers = null)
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
        internal Uri? Endpoint { get; set; }
        private readonly HttpClient client = new(new SocketsHttpHandler
        {
            UseCookies = false, UseProxy = false, AllowAutoRedirect = false, MaxResponseHeadersLength = 64
        }) { Timeout = Timeout.InfiniteTimeSpan };

        public void Dispose() => client.Dispose();

        private static async Task<string> Read(Stream stream, int? sseId, CancellationToken token)
        {
            byte[] buffer = new byte[8192];
            using var output = new MemoryStream();
            var data = new StringBuilder();
            int count = 0;
            bool cr = false;
            while (true)
            {
                int n = await stream.ReadAsync(buffer, token);
                if (n == 0) break;
                count += n;
                Require(count <= 524288);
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
                    if (line.StartsWith("data:", StringComparison.Ordinal))
                        data.Append(line.AsSpan(line.StartsWith("data: ", StringComparison.Ordinal) ? 6 : 5)).Append('\n');
                    if (line.Length == 0 && data.Length != 0)
                    {
                        string frame = data.ToString();
                        if (!string.IsNullOrWhiteSpace(frame) && Unpack(Parse(Utf8.GetBytes(frame)), sseId.Value) != null)
                            return frame;
                        data.Clear();
                    }
                }
            }
            Require(sseId == null);
            return Utf8.GetString(output.GetBuffer(), 0, (int)output.Length);
        }

        private async Task<Page> Fetch(Uri? uri, CancellationToken stop, bool anonymous = false,
            string? accept = null, string? origin = null, bool head = false, bool registry = false,
            JsonObject? rpc = null, int? id = null)
        {
            if (uri == null || !Same(uri, Base) && !(anonymous && registry && rpc == null
                && uri.Scheme == "https" && uri.IdnHost == "registry.modelcontextprotocol.io" && uri.IsDefaultPort))
                throw new InvalidDataException();
            using var limit = CancellationTokenSource.CreateLinkedTokenSource(stop);
            limit.CancelAfter(timeout);
            using var request = new HttpRequestMessage(rpc != null ? HttpMethod.Post : head ? HttpMethod.Head : HttpMethod.Get, uri);
            if (!anonymous)
                foreach (var (key, value) in auth) request.Headers.Add(key, value);
            request.Headers.Add("Accept-Encoding", "identity");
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
            using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, limit.Token);
            var media = response.Content.Headers.ContentType?.MediaType?.ToLowerInvariant() ?? "";
            string body = "";
            if (!head && (int)response.StatusCode == 200 && (rpc == null || id != null))
            {
                using var stream = await response.Content.ReadAsStreamAsync(limit.Token);
                body = await Read(stream, media == "text/event-stream" ? id : null, limit.Token);
            }
            return new((int)response.StatusCode, media, body, response.Headers);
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
            if (method == "server/discover" && page.Status is 400 or 404 or 405 or 406 or 415 or 422)
                throw new DiscoveryUnsupported();
            if (id == null && page.Status is >= 200 and < 300) return null;
            Require(id != null && page.Status == 200 && page.Media is "application/json" or "text/event-stream");
            var response = Unpack(Parse(Utf8.GetBytes(page.Body)), id!.Value) ?? throw new InvalidDataException();
            if (method == "initialize" && page.Headers!.TryGetValues("Mcp-Session-Id", out var ids))
            {
                Session = ids.Single();
                Require(Session.Length is > 0 and <= 2048 && Session.All(c => c >= '!' && c <= '~'));
            }
            return response;
        }
    }
}
