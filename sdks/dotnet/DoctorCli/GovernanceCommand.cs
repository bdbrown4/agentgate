using AgentGate.Connect;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

internal static class GovernanceCommand
{
    private static JsonNode? Read(string path)
    {
        const int limit = 4 << 20;
        if (path.Length==0 || path[0]=='-' || Regex.IsMatch(path, @"^(?:[\\/]{2}|[a-zA-Z][a-zA-Z0-9+.-]*:)") &&
            !Regex.IsMatch(path, @"^[a-zA-Z]:[\\/]") || !File.Exists(path) || new FileInfo(path).Length>limit)
            throw new FormatException();
        using var input = File.OpenRead(path);
        var data = new byte[limit+1];
        var n = input.ReadAtLeast(data,data.Length,false);
        if (n>limit) throw new FormatException();
        var start = data.AsSpan(0,n).StartsWith(Encoding.UTF8.Preamble) ? 3 : 0;
        return JsonNode.Parse(new UTF8Encoding(false,true).GetString(data,start,n-start));
    }

    internal static int Run(string[] args)
    {
        if (args is ["--help"] or ["-h"])
        {
            Console.WriteLine("governance summary REPORT | governance diff APPROVED CANDIDATE [--json] (local files up to 4 MiB)");
            return 0;
        }
        if (args is [..,"--json"]) args=args[..^1];
        try
        {
            var result = args switch {
                ["summary",var file] => Governance.Summary(Read(file)),
                ["diff",var left,var right] => Governance.Compare(Read(left),Read(right)),
                _ => throw new FormatException()
            };
            Console.WriteLine(result.ToJsonString());
            return (bool)result["ok"]! ? 0 : 1;
        }
        catch (Exception)
        {
            Console.Error.WriteLine("Invalid governance evidence. Check local JSON files, schema and deployment labels.");
            return 2;
        }
    }
}
