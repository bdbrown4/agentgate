using AgentGate.Connect;
using System.Diagnostics;
using System.Text;
using System.Text.Json.Nodes;

internal static partial class GatewayChecks
{
    private static string[] Self(params string[] arguments)
    {
        string file = Environment.ProcessPath!;
        return Path.GetFileNameWithoutExtension(file).Equals("dotnet", StringComparison.OrdinalIgnoreCase)
            ? [file, typeof(GatewayChecks).Assembly.Location, ..arguments] : [file, ..arguments];
    }

    // A local launcher fixture with an independently running descendant.
    // The descendant also self-terminates if the assertion ever regresses.
    internal static async Task RunDoctorPeer(string marker)
    {
        using var child = new Process();
        if (OperatingSystem.IsWindows())
        {
            var args = Self("--hold-pipes");
            child.StartInfo = new ProcessStartInfo(args[0]) { UseShellExecute = false, CreateNoWindow = true };
            foreach (var arg in args.Skip(1)) child.StartInfo.ArgumentList.Add(arg);
            child.Start();
        }
        await File.WriteAllTextAsync(marker, OperatingSystem.IsWindows() ? child.Id.ToString() : "0");
        while (Console.ReadLine() is { } line)
        {
            var input = ParseObject(line);
            if (input["id"] == null) continue;
            var reply = (string)input["method"]! switch
            {
                "server/discover" => """{"supportedVersions":["2025-11-25"]}""",
                "initialize" => """{"protocolVersion":"2025-11-25","capabilities":{"tools":{}},"serverInfo":{"name":"Test","version":"1"}}""",
                "tools/list" => """{"tools":[{"name":"lookup","description":"Look up","inputSchema":{"type":"object","properties":{"key":{"enum":[]}}}}]}""",
                _ => throw new InvalidOperationException("Unexpected business tool call")
            };
            Console.WriteLine(new JsonObject { ["jsonrpc"]="2.0", ["id"]=input["id"]!.DeepClone(), ["result"]=ParseObject(reply) }.ToJsonString());
        }
    }

    internal static async Task DoctorLocalChecks()
    {
        var marker = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString("N") + ".pid");
        var file = marker + ".json";
        var argv = Self("--doctor-peer", marker);
        string[] env = Environment.GetEnvironmentVariable("DOTNET_ROOT") == null ? [] : ["DOTNET_ROOT"];
        var doctor = new Doctor(4_000, ["lookup"]);
        try
        {
            var plan = Encoding.UTF8.GetBytes("""
                {"cases":[{"tool":"lookup","arguments":{"key":"x"},"expect":{"textIncludes":"done"}}]}
                """);
            plan[Array.IndexOf(plan, (byte)'x')] = 0xff;
            await File.WriteAllBytesAsync(file, plan);
            try
            {
                await doctor.CheckStdioAsync(argv, new(Env: env, Cases: file, AllowTools: ["lookup"]));
                throw new Exception("Malformed UTF-8 reached the child");
            }
            catch (ArgumentException) { Require(!File.Exists(marker), "Child started before plan was validated"); }

            var report = await doctor.CheckStdioAsync(argv, new(Env: env));
            var version = typeof(Doctor).Assembly.GetName().Version!.ToString(3);
            Require(new GatewayOptions("Fixture", Site).Version == version &&
                (string?)ParseObject(report.ToJson())["agentgate"] == version,
                "The default gateway and Doctor must identify the installed SDK version");
            Require(report.Ok && report.ToolCalls == 0 && (string?)report.Handshake?["method"] == "initialize" &&
                report.Listed.SequenceEqual(["lookup"]), "Legacy stdio discovery: " + report.Format());
            if (OperatingSystem.IsWindows())
            {
                var pid = int.Parse(await File.ReadAllTextAsync(marker));
                try
                {
                    using var child = Process.GetProcessById(pid);
                    Require(child.WaitForExit(2000), "Launcher descendant still running after EOF");
                }
                catch (ArgumentException) { /* The descendant has already exited. */ }
            }
        }
        finally { File.Delete(marker); File.Delete(file); }
        Console.WriteLine("PASS stdio launcher cleanup, strict preflight, empty enum and legacy discovery.");
    }
}
