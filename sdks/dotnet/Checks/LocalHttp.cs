using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using System.Text;

// A loopback-only peer. Each request gets its own connection and a bounded
// request lifetime. Responses can model HTTP/1.0 closure without retries.
internal sealed class LocalHttp : IAsyncDisposable
{
    internal sealed record Request(string Method, string Path, Dictionary<string, string> Headers, string Body);
    internal sealed record Reply(byte[] Body, string Type = "application/json", int Status = 200,
        string Headers = "", string Version = "1.0")
    {
        public static Reply Json(string body) => new(Encoding.UTF8.GetBytes(body));
    }

    private readonly TcpListener listener = new(IPAddress.Loopback, 0);
    private readonly CancellationTokenSource stop = new();
    private readonly Task loop;
    private readonly Func<Request, Reply?> respond;
    internal readonly ConcurrentQueue<Request> Requests = new();

    internal LocalHttp(Func<Request, Reply?> respond)
    {
        this.respond = respond;
        listener.Start();
        Url = "http://" + listener.LocalEndpoint;
        loop = RunAsync();
    }
    internal string Url { get; }

    private async Task RunAsync()
    {
        while (!stop.IsCancellationRequested)
        {
            using var client = await listener.AcceptTcpClientAsync(stop.Token);
            await using var stream = client.GetStream();
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(stop.Token);
            timeout.CancelAfter(TimeSpan.FromSeconds(5));
            using var reader = new StreamReader(stream, Encoding.UTF8, false, leaveOpen: true);
            var request = await reader.ReadLineAsync(timeout.Token);
            if (request == null) continue;
            var parts = request.Split(' ');
            var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            while (await reader.ReadLineAsync(timeout.Token) is { Length: > 0 } line)
            {
                var field = line.Split(':', 2, StringSplitOptions.TrimEntries);
                headers.Add(field[0], field[1]);
            }
            int count = int.Parse(headers.GetValueOrDefault("Content-Length", "0"));
            if (count is < 0 or > (1 << 20)) throw new InvalidDataException("Unexpected request size");
            // Test bodies are ASCII JSON. Unicode fixture values use escapes.
            var body = new char[count];
            if (count > 0 && await reader.ReadBlockAsync(body.AsMemory(), timeout.Token) != count)
                throw new IOException("Unexpected EOF");
            var item = new Request(parts[0], parts[1], headers, new string(body));
            Requests.Enqueue(item);
            var reply = respond(item);
            if (reply == null) continue;
            var head = $"HTTP/{reply.Version} {reply.Status} Response\r\nContent-Type: {reply.Type}\r\n" +
                $"Content-Length: {reply.Body.Length}\r\n{reply.Headers}\r\n";
            await stream.WriteAsync(Encoding.ASCII.GetBytes(head), timeout.Token);
            if (item.Method != "HEAD")
                await stream.WriteAsync(reply.Body, timeout.Token);
        }
    }

    public async ValueTask DisposeAsync()
    {
        stop.Cancel();
        listener.Stop();
        try { await loop; }
        catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
        catch (SocketException) when (stop.IsCancellationRequested) { }
        finally { stop.Dispose(); }
    }
}
