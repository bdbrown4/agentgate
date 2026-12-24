using AgentGate.Connect;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using System.Globalization;

internal static class EfficiencyCommand
{
    internal static int Run(string[] args)
    {
        if (args is ["-h"] or ["--help"]) { Console.WriteLine("efficiency <fixture.json|-> [--json] [--max-bytes N]"); return 0; }
        static int Invalid()
        {
            Console.Error.WriteLine("Expected a readable local UTF-8 JSON fixture within the analysis limits (4 MiB, 100,000 values, depth 64).");
            return 2;
        }
        long? budget = null;
        bool json = false;
        string? path = null;
        for (int i = 0; i < args.Length; i++)
        {
            var arg = args[i];
            if (arg == "--json" && !json) json = true;
            else if (arg == "--max-bytes" && budget == null && i + 1 < args.Length)
            {
                if (!long.TryParse(args[++i], NumberStyles.None, CultureInfo.InvariantCulture, out var n)) return Invalid();
                budget = n;
            }
            else if (path == null && arg.Length > 0 && (arg == "-" || !arg.StartsWith('-')) &&
                !Regex.IsMatch(arg, @"^(?:[a-z][a-z0-9+.-]*://|[\\/]{2})", RegexOptions.IgnoreCase | RegexOptions.NonBacktracking)) path = arg;
            else return Invalid();
        }
        if (path == null) return Invalid();
        try
        {
            if (path != "-" && (!File.Exists(path) || new FileInfo(path).Length is <= 0 or > Efficiency.Limit))
                return Invalid();
            using var stream = path == "-" ? Console.OpenStandardInput() : File.OpenRead(path);
            byte[] buffer = new byte[Efficiency.Limit + 1];
            int bytes = stream.ReadAtLeast(buffer, buffer.Length, throwOnEndOfStream: false);
            if (bytes > Efficiency.Limit) return Invalid();
            ReadOnlySpan<byte> data = buffer.AsSpan(0, bytes);
            if (data.StartsWith(new byte[] {0xef,0xbb,0xbf})) data = data[3..];
            var report = Efficiency.AnalyzeToolResult(JsonNode.Parse(data, documentOptions: new() { MaxDepth = 66 }), budget);
            if (json) Console.WriteLine(JsonSerializer.Serialize(report, JsonSerializerOptions.Web));
            else
            {
                Console.WriteLine("AgentGate efficiency report");
                Console.WriteLine($"  JSON bytes            {report.Bytes}");
                Console.WriteLine($"  Estimated tokens      ~{report.EstimatedTokens}");
                Console.WriteLine($"  Repeated objects      {report.RepeatedObjects}");
                Console.WriteLine($"  Repeated image URLs   {report.RepeatedImageUrls}");
                Console.WriteLine("  JSON text mirror      " + (report.TextMirror ? "yes" : "no"));
                if (budget != null) Console.WriteLine($"  Byte budget           {budget} " +
                    (report.OverBudget ? "(exceeded)" : "(within budget)"));
                if (report.Recommendations.Count > 0) Console.WriteLine("\nSuggestions");
                foreach (var tip in report.Recommendations) Console.WriteLine("  - " + tip);
            }
            return report.OverBudget ? 1 : 0;
        }
        catch (Exception) { return Invalid(); }
    }
}
