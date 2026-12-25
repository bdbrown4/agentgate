using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using AgentGate.Connect;

internal static class BaselineCommand
{
    private const int Limit = 4 << 20;

    private static async Task<JsonObject> Read(string path)
    {
        await using var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        if (!file.CanSeek || file.Length > Limit) throw new InvalidDataException();
        var data = new byte[file.Length];
        await file.ReadExactlyAsync(data);
        if (file.ReadByte() != -1) throw new InvalidDataException();
        return JsonNode.Parse(data, documentOptions: new() { AllowDuplicateProperties = false })!.AsObject();
    }

    public static async Task<int> Run(string[] args)
    {
        if (args is ["--help"] or ["-h"])
        {
            Console.WriteLine("baseline capture URL --profile NAME --out FILE [--endpoint URL]\n" +
                "baseline compare URL --profile NAME --against FILE\nBoth accept --header-env NAME, --timeout MS and --json.");
            return 0;
        }
        bool capture = args.FirstOrDefault() == "capture";
        string kind = capture ? "agentgate-baseline-capture" : "agentgate-baseline-comparison";
        JsonObject result;
        try
        {
            if (args.Length < 2 || !capture && args[0] != "compare") throw new ArgumentException();
            var file = capture ? "--out" : "--against";
            var flags = new Dictionary<string, string>();
            for (int i = 2; i < args.Length; i++)
            {
                var k = args[i];
                if (k is not ("--profile" or "--json" or "--timeout" or "--header-env") &&
                    k != file && !(capture && k == "--endpoint")) throw new ArgumentException();
                var value = k == "--json" ? "yes" : args[++i];
                if (value.Length == 0 || value.StartsWith('-')) throw new ArgumentException();
                flags.Add(k, value);
            }
            var path = flags[file];
            if (Regex.IsMatch(path, @"^(?:[a-zA-Z][a-zA-Z0-9+.-]*://|[\\/]{2})|[\x00-\x1f]")) throw new ArgumentException();
            Dictionary<string, string>? headers = null;
            if (flags.TryGetValue("--header-env", out var key))
            {
                if (!Regex.IsMatch(key, @"\A[a-zA-Z_][a-zA-Z0-9_]*\z")) throw new ArgumentException();
                var match = Regex.Match(Environment.GetEnvironmentVariable(key) ?? "",
                    @"\A(authorization|x-api-key): *([ -~]+)\z", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
                if (!match.Success) throw new ArgumentException();
                headers = new() { [match.Groups[1].Value] = match.Groups[2].Value };
            }
            var timeout = flags.GetValueOrDefault("--timeout", "5000");
            if (!Regex.IsMatch(timeout, @"\A[1-9][0-9]*\z")) throw new ArgumentException();
            var doctor = new Doctor(int.Parse(timeout, CultureInfo.InvariantCulture));
            var opts = new BaselineOptions(flags["--profile"], flags.GetValueOrDefault("--endpoint"), headers);
            if (capture)
            {
                var contract = await doctor.CaptureBaselineAsync(args[1], opts);
                var bytes = JsonSerializer.SerializeToUtf8Bytes(contract, new JsonSerializerOptions { WriteIndented = true });
                if (bytes.Length > Limit) throw new InvalidDataException();
                var mode = new FileStreamOptions { Access = FileAccess.Write, Mode = FileMode.CreateNew, Share = FileShare.None };
                if (!OperatingSystem.IsWindows()) mode.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
                await using var destination = new FileStream(path, mode);
                await destination.WriteAsync(bytes);
                result = new() { ["kind"] = kind, ["schemaVersion"] = 1, ["status"] = "captured",
                    ["toolCount"] = contract["tools"]!.AsArray().Count, ["toolCalls"] = 0 };
            }
            else result = await doctor.CompareBaselineAsync(args[1], await Read(path), opts);
        }
        catch (Exception e) when (e is not OutOfMemoryException)
        {
            var problem = e as BaselineException;
            result = new() { ["kind"] = kind, ["schemaVersion"] = 1, ["status"] = problem?.Status ?? "inconclusive",
                ["reason"] = problem?.Message ?? "invalid options or inaccessible baseline file", ["toolCalls"] = 0 };
            if (!capture) result["changes"] = new JsonArray();
        }
        var status = result["status"]!.GetValue<string>();
        if (args.Contains("--json")) Console.WriteLine(result.ToJsonString());
        else if (status == "captured")
            Console.WriteLine($"Captured {result["toolCount"]} tools. Review the private candidate before approval. No tools called.");
        else
        {
            Console.WriteLine($"{status} - {result["reason"]}");
            if (result["changes"] is JsonArray changes)
                foreach (var c in changes.OfType<JsonObject>()) Console.WriteLine($"  {c["tool"]} {c["field"]}");
        }
        return status switch { "pass" or "captured" => 0, "inconclusive" => 2, _ => 1 };
    }
}
