using System.Net;
using System.Text;

namespace AgentGate.Connect;

/// <summary>HTTP defaults for SDK-owned clients. Caller-provided transports
/// retain responsibility for redirect, proxy, propagation and retry policy.</summary>
internal static class OutboundHttp
{
    private static readonly string UserAgent = $"agentgate/{typeof(AgentGateway).Assembly.GetName().Version?.ToString(3) ?? "dotnet"}";

    internal static SocketsHttpHandler Handler() => new()
    {
        AllowAutoRedirect = false,
        UseCookies = false,
        UseProxy = false,
        MaxResponseHeadersLength = 64,
        // Do not forward the caller's Activity or reuse an unannounced
        // HTTP/1.0 close for an irreversible operation.
        ActivityHeadersPropagator = null,
        PooledConnectionLifetime = TimeSpan.Zero,
        AutomaticDecompression = DecompressionMethods.All
    };

    internal static HttpClient Client(SocketsHttpHandler? handler = null)
    {
        var client = new HttpClient(handler ?? Handler()) { Timeout = Timeout.InfiniteTimeSpan };
        client.DefaultRequestHeaders.UserAgent.ParseAdd(UserAgent);
        return client;
    }

    internal static void Prepare(HttpRequestMessage request)
    {
        if (!request.Headers.Contains("User-Agent")) request.Headers.UserAgent.ParseAdd(UserAgent);
        // A missing content object allows the HTTP stack to retry a POST
        // when the peer closes after accepting the request but before headers.
        if (request.Method != HttpMethod.Get && request.Method != HttpMethod.Head)
            request.Content ??= new ByteArrayContent([]);
    }

    internal sealed class InvalidHeader(string message) : ArgumentException(message);

    internal static bool HeaderName(string name) => !string.IsNullOrWhiteSpace(name) && name.Length <= 256 &&
        name.All(c => char.IsAsciiLetterOrDigit(c) || "!#$%&'*+-.^_`|~".Contains(c));

    internal static void AddHeader(HttpRequestMessage request, string name, string value)
    {
        if (!HeaderName(name))
            throw new InvalidHeader("Invalid upstream HTTP header name.");
        if (value == null || value.Any(c => c != '\t' && (c < 32 || c > 126)))
            throw new InvalidHeader("Invalid upstream HTTP header value for " + name + ".");
        if (request.Headers.TryAddWithoutValidation(name, value)) return;
        request.Content ??= new ByteArrayContent([]);
        if (!request.Content.Headers.TryAddWithoutValidation(name, value))
            throw new InvalidHeader("Invalid upstream HTTP header " + name + ".");
    }

    private static string ContentType(HttpResponseMessage response) =>
        response.Content.Headers.NonValidated.TryGetValues("Content-Type", out var values) && values.Count == 1
            ? values.First() : "";

    internal static string MediaType(HttpResponseMessage response) =>
        ContentType(response).Split(';', 2)[0].Trim().ToLowerInvariant();

    internal static Encoding TextEncoding(HttpResponseMessage response)
    {
        foreach (var part in ContentType(response).Split(';').Skip(1))
        {
            var pair = part.Split('=', 2, StringSplitOptions.TrimEntries);
            if (pair.Length != 2 || !pair[0].Equals("charset", StringComparison.OrdinalIgnoreCase)) continue;
            var charset = pair[1].Trim('"');
            if (charset.Length is 0 or > 64) break;
            try { return Encoding.GetEncoding(charset); }
            catch (ArgumentException) { }
            try { return CodePagesEncodingProvider.Instance.GetEncoding(charset) ?? Encoding.UTF8; }
            catch (ArgumentException) { break; }
        }
        return Encoding.UTF8;
    }

    internal static string Decode(Encoding encoding, ReadOnlySpan<byte> data)
    {
        if (data.StartsWith(encoding.Preamble)) data = data[encoding.Preamble.Length..];
        return encoding.GetString(data);
    }
}
