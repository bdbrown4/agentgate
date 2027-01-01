using System.Diagnostics;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace AgentGate.Connect;

public sealed partial class Doctor
{
    private sealed class Local : Channel, IAsyncDisposable
    {
        private readonly Process process;
        private readonly Microsoft.Win32.SafeHandles.SafeFileHandle? job;
        private readonly int timeout;
        private readonly byte[] buffer = new byte[8192];
        private int offset, end, total, messages;
        private int? expiredProbe;
        private readonly Task discard;
        private readonly CancellationTokenSource stop = new();

        // Avoid command shims. Only the explicit npx spelling can select this path.
        private static (string Node, string Script) ResolveNpx()
        {
            foreach (var raw in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator))
            {
                var directory = raw.Trim('"');
                if (!Path.IsPathFullyQualified(directory)) continue;
                var node = Path.Combine(directory, "node.exe");
                if (!File.Exists(node)) continue;
                var script = Path.Combine(directory, "node_modules", "npm", "bin", "npx-cli.js");
                if (File.Exists(script)) return (node, script);
                break;
            }
            throw new ArgumentException("A Node installation with its matching npm is required for npx.");
        }

        internal static ProcessStartInfo StartOptions(IReadOnlyList<string> args, string[] names)
        {
            if (args.Count == 0 || string.IsNullOrWhiteSpace(args[0]) || args.Any(s => s.Contains('\0')))
                throw new ArgumentException("Expected a trusted executable and literal arguments.");
            var file = args[0];
            string? script = null;
            if (OperatingSystem.IsWindows())
            {
                if (file.ToLowerInvariant() is "npx" or "npx.cmd")
                    (file, script) = ResolveNpx();
                else if (Path.GetExtension(file).ToLowerInvariant() is ".bat" or ".cmd")
                    throw new ArgumentException("Expected an executable, not a batch file.");
            }
            var start = new ProcessStartInfo(file)
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            };
            if (script is not null) start.ArgumentList.Add(script);
            foreach (var arg in args.Skip(1)) start.ArgumentList.Add(arg);
            start.Environment.Clear();
            string[] keep = OperatingSystem.IsWindows()
                ? ["APPDATA", "COMSPEC", "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA", "PATH", "PATHEXT", "PROGRAMFILES",
                   "SYSTEMROOT", "TEMP", "TMP", "USERPROFILE", "WINDIR"]
                : ["HOME", "LOGNAME", "PATH", "SHELL", "TERM", "TMPDIR", "USER"];
            foreach (var key in keep)
                if (Environment.GetEnvironmentVariable(key) is string value && !value.StartsWith("()", StringComparison.Ordinal))
                    start.Environment[key] = value;
            foreach (var key in names)
            {
                if (!Regex.IsMatch(key, @"\A[A-Za-z_][A-Za-z0-9_]*\z") || Environment.GetEnvironmentVariable(key) is not string value)
                    throw new ArgumentException("Invalid or missing environment variable.");
                if (!value.StartsWith("()", StringComparison.Ordinal)) start.Environment[key] = value;
            }
            return start;
        }

        public Local(ProcessStartInfo start, int timeout)
        {
            this.timeout = timeout;
            if (OperatingSystem.IsWindows()) job = WindowsJob.Create();
            try
            {
                process = Process.Start(start) ?? throw new IOException();
                if (OperatingSystem.IsWindows()) WindowsJob.Attach(job!, process);
                discard = process.StandardError.BaseStream.CopyToAsync(Stream.Null, stop.Token);
            }
            catch
            {
                job?.Dispose();
                try { if (process is { HasExited: false }) process.Kill(entireProcessTree: true); }
                finally { process?.Dispose(); stop.Dispose(); }
                throw;
            }
        }

        private async Task<JsonNode?> ReadMessage(CancellationToken cancel)
        {
            Require(++messages <= 2048);
            using var line = new MemoryStream();
            while (true)
            {
                if (offset == end)
                {
                    offset = 0;
                    end = await process.StandardOutput.BaseStream.ReadAsync(buffer, cancel);
                    if (end == 0) throw new EndOfStreamException();
                }
                int newline = Array.IndexOf(buffer, (byte)'\n', offset, end - offset);
                int take = (newline < 0 ? end : newline + 1) - offset;
                total += take;
                Require(total <= 8 * 1024 * 1024 && line.Length + take <= 1024 * 1024);
                line.Write(buffer, offset, take);
                offset += take;
                if (newline >= 0) return Parse(line.GetBuffer().AsSpan(0, (int)line.Length));
            }
        }

        protected override async Task<JsonObject?> Exchange(JsonObject msg, int? id, CancellationToken cancel)
        {
            using var limit = CancellationTokenSource.CreateLinkedTokenSource(cancel);
            limit.CancelAfter(timeout);
            var stream = process.StandardInput.BaseStream;
            async Task Write(JsonObject message)
            {
                await stream.WriteAsync(Encoding.UTF8.GetBytes(message.ToJsonString() + "\n"), limit.Token);
                await stream.FlushAsync(limit.Token);
            }
            await Write(msg);
            if (id == null) return null;
            while (true)
            {
                JsonNode? frame;
                try { frame = await ReadMessage(limit.Token); }
                catch (OperationCanceledException) when (Text(msg["method"]) == "server/discover")
                {
                    expiredProbe = id;
                    throw;
                }
                if (frame is not JsonObject request || Text(request["jsonrpc"]) != "2.0")
                    throw new InvalidDataException();
                if (request.ContainsKey("method"))
                {
                    var method = Text(request["method"]);
                    Require(!string.IsNullOrEmpty(method) &&
                        (!request.ContainsKey("params") || request["params"] is JsonObject) &&
                        !request.ContainsKey("result") && !request.ContainsKey("error"));
                    if (!request.ContainsKey("id")) continue;
                    Require(Text(msg["method"]) != "server/discover" && Protocol != Modern &&
                        (Text(request["id"]) is { Length: <= 256 } || Number(request["id"]) is double n &&
                            Math.Abs(n) <= 9007199254740991d && n == Math.Truncate(n)));
                    var reply = new JsonObject { ["jsonrpc"] = "2.0", ["id"] = request["id"]!.DeepClone() };
                    if (method == "ping") reply["result"] = new JsonObject();
                    else reply["error"] = new JsonObject { ["code"] = -32601, ["message"] = "Method not found" };
                    await Write(reply);
                    continue;
                }
                // A timed-out discovery request can leave exactly one late
                // reply. Every other response must match our current ID.
                if (expiredProbe.HasValue && Number(request["id"]) == expiredProbe.Value)
                {
                    expiredProbe = null;
                    continue;
                }
                Require(Number(request["id"]) == id.Value);
                if (request.ContainsKey("error"))
                {
                    if (request.ContainsKey("result") || request["error"] is not JsonObject error ||
                        Text(error["message"]) is null || Number(error["code"]) is not double code ||
                        Math.Abs(code) > 9007199254740991d || code != Math.Truncate(code))
                        throw new InvalidDataException();
                    if (Text(msg["method"]) == "server/discover" && code != -32022)
                        throw new DiscoveryUnsupported();
                }
                return Unpack(frame, id.Value) ?? throw new InvalidDataException();
            }
        }

        public async ValueTask DisposeAsync()
        {
            try
            {
                process.StandardInput.Close();
                try { await process.WaitForExitAsync().WaitAsync(TimeSpan.FromMilliseconds(400)); }
                catch (TimeoutException)
                {
                    if (job != null) job.Dispose();
                    else if (!process.HasExited) process.Kill(entireProcessTree: true);
                    await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(2));
                }
            }
            finally
            {
                job?.Dispose();
                stop.Cancel();
                process.Dispose();
                try { await discard.WaitAsync(TimeSpan.FromMilliseconds(400)); }
                catch (Exception e) when (e is OperationCanceledException or ObjectDisposedException or IOException or TimeoutException) { }
                stop.Dispose();
            }
        }
    }
}
