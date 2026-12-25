using AgentGate.Connect;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

internal static class RegistryCommand
{
    internal static int Run(string[] args)
    {
        if (args is ["--help"] or ["-h"]) { Console.WriteLine("registry export <card.json> | registry validate <server.json> (offline, UTF-8, up to 1 MiB)"); return 0; }
        static int Invalid()
        {
            Console.Error.WriteLine("agentgate registry: expected export or validate and a local UTF-8 JSON file up to 1 MiB.");
            return 2;
        }
        if (args is not ["export" or "validate", var path] || path.Length == 0 || path[0]=='-' ||
            Regex.IsMatch(path, @"^(?:[\\/]{2}|[a-zA-Z][a-zA-Z0-9+.-]*:)") && !Regex.IsMatch(path, @"^[a-zA-Z]:[\\/]")) return Invalid();
        JsonNode? doc;
        try
        {
            if (!File.Exists(path) || new FileInfo(path).Length > 1048576) return Invalid();
            using var stream = File.OpenRead(path);
            var data = new byte[1048577];
            var n = stream.ReadAtLeast(data,data.Length,false);
            if (n>=data.Length) return Invalid();
            var start = data.AsSpan(0,n).StartsWith(Encoding.UTF8.Preamble) ? 3 : 0;
            doc = JsonNode.Parse(new UTF8Encoding(false,true).GetString(data,start,n-start));
        }
        catch { return Invalid(); }
        try
        {
            if (args[0] == "export") Console.WriteLine(RegistryManifest.Build(doc).ToJsonString(new JsonSerializerOptions { WriteIndented=true }));
            else if (RegistryManifest.Validate(doc) is string error) throw new FormatException(error);
            else Console.WriteLine("server.json passed local validation for the remote-only profile.");
            return 0;
        }
        catch (FormatException e) { Console.Error.WriteLine("agentgate registry: " + e.Message); return 1; }
    }
}
