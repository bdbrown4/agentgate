using AgentGate.Connect;
using System.Globalization;

if (args.FirstOrDefault() == "efficiency") return EfficiencyCommand.Run(args[1..]);
if (args.FirstOrDefault() == "registry") return RegistryCommand.Run(args[1..]);
if (args.FirstOrDefault() == "governance") return GovernanceCommand.Run(args[1..]);
if (args.FirstOrDefault() == "operations-migrate") return await MigrationCommand.Run(args[1..]);
if (args.FirstOrDefault() == "connect") return await ConnectCommand.Run(args[1..]);
if (args.FirstOrDefault() == "baseline") return await BaselineCommand.Run(args[1..]);

const string Help = """
    agentgate-doctor-dotnet URL [--front-door] [--domain-root] [--storefront]
      [--registry namespace/name] [--disable areas] [--origin URL] [--bearer-env NAME] [--header "X-Api-Key: ..."] [--allow-cross-origin]
    agentgate-doctor-dotnet --stdio [--legacy] [--env NAME] [--cases FILE --allow-tools a,b] -- command [args...]
    Both modes accept --json, --expect-tools a,b and --timeout MS (default 5000).
    Only launch trusted programs. Only reviewed local cases execute tools.
    """;

try
{
    var flags = new Dictionary<string, string>(StringComparer.Ordinal);
    var env = new List<string>();
    var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    string? url = null;
    int cut = Array.IndexOf(args, "--");
    var command = cut < 0 ? [] : args[(cut + 1)..];
    if (cut >= 0 && command.Length == 0) throw new ArgumentException();
    if (cut < 0) cut = args.Length;
    for (int i = 0; i < cut; i++)
    {
        string key = args[i];
        if (key is "--help" or "-h") { Console.WriteLine(Help); return 0; }
        if (!key.StartsWith('-'))
        {
            if (url != null || key.Length == 0) throw new ArgumentException();
            url = key;
            continue;
        }
        if (key is "--json" or "--stdio" or "--legacy" or "--front-door" or "--domain-root" or "--storefront" or "--allow-cross-origin")
            flags.Add(key, "");
        else if (key is "--env" or "--cases" or "--allow-tools" or "--expect-tools" or "--timeout" or "--disable"
            or "--origin" or "--registry" or "--bearer-env" or "--header")
        {
            if (++i >= cut || args[i].Length == 0 || args[i].StartsWith("--", StringComparison.Ordinal))
                throw new ArgumentException();
            if (key == "--env") env.Add(args[i]);
            else if (key == "--header")
            {
                var pieces = args[i].Split(':', 2);
                if (pieces.Length != 2) throw new ArgumentException();
                headers.Add(pieces[0].Trim(), pieces[1].Trim());
            }
            else flags.Add(key, args[i]);
        }
        else throw new ArgumentException();
    }

    bool Has(string key) => flags.ContainsKey(key);
    string? Value(string key) => flags.GetValueOrDefault(key);
    string[] List(string key) => Value(key)?.Split(',') ?? [];
    if (!int.TryParse(Value("--timeout") ?? "5000", NumberStyles.None, CultureInfo.InvariantCulture, out int timeout))
        throw new ArgumentException();
    var doctor = new Doctor(timeout, List("--expect-tools"));
    using var stop = new CancellationTokenSource();
    Console.CancelKeyPress += (_, e) => { e.Cancel = true; stop.Cancel(); };
    DoctorReport report;
    if (Has("--stdio"))
    {
        if (url != null || command.Length == 0 || Has("--front-door") || Has("--domain-root") || Has("--storefront")
            || Has("--disable") || Has("--registry") || Has("--origin") || Has("--bearer-env") || Has("--allow-cross-origin") || headers.Count != 0) throw new ArgumentException();
        report = await doctor.CheckStdioAsync(command, new(Has("--legacy"), env.ToArray(), Value("--cases"),
            List("--allow-tools")), stop.Token);
    }
    else
    {
        if (url == null || command.Length != 0 || Has("--legacy") || Has("--cases") || env.Count > 0 ||
            Has("--allow-tools")) throw new ArgumentException();
        if (Value("--bearer-env") is string name)
        {
            var token = Environment.GetEnvironmentVariable(name);
            if (string.IsNullOrWhiteSpace(token)) throw new ArgumentException();
            headers.Add("Authorization", "Bearer " + token);
        }
        report = await doctor.CheckAsync(url, new(Has("--front-door"), Has("--domain-root"), Has("--storefront"),
            List("--disable"), Value("--registry"), Value("--origin"), Has("--allow-cross-origin")), headers, stop.Token);
    }
    if (Has("--json")) Console.WriteLine(report.ToJson());
    else
    {
        foreach (var c in report.Checks)
        {
            Console.WriteLine($"{c.Status} {c.Id} {c.Observed}");
            if (c.Remediation != null) Console.WriteLine($"    {c.Remediation}");
        }
        Console.WriteLine($"{report.Listed.Count} tools listed, {report.ToolCalls} calls");
    }
    return report.ExitCode;
}
catch (ArgumentException)
{
    Console.Error.WriteLine("Invalid Doctor options, environment, target or case plan. Use --help.");
    return 2;
}
