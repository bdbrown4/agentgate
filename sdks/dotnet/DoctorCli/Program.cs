using AgentGate.Connect;
using System.Globalization;

// Pipes carry UTF-8 across all five CLIs, regardless of the Windows OEM code page.
if (Console.IsInputRedirected) Console.InputEncoding = new System.Text.UTF8Encoding(false, true);
if (Console.IsOutputRedirected) Console.OutputEncoding = new System.Text.UTF8Encoding(false);

if (args.FirstOrDefault() is "-v" or "--version" or "version")
{
    Console.WriteLine("agentgate-doctor-dotnet " + typeof(Doctor).Assembly.GetName().Version?.ToString(3));
    return 0;
}
if (args.FirstOrDefault() is "init" or "serve" or "check" or "simulate") return await StarterCommand.Run(args);
if (args.FirstOrDefault() == "efficiency") return EfficiencyCommand.Run(args[1..]);
if (args.FirstOrDefault() == "registry") return RegistryCommand.Run(args[1..]);
if (args.FirstOrDefault() == "governance") return GovernanceCommand.Run(args[1..]);
if (args.FirstOrDefault() == "operations-migrate") return await MigrationCommand.Run(args[1..]);
if (args.FirstOrDefault() == "connect") return await ConnectCommand.Run(args[1..]);
if (args.FirstOrDefault() == "baseline") return await BaselineCommand.Run(args[1..]);

const string Help = """
    AgentGate Connect commands
      init [dir] [--guided]   Create agentgate.config.json without overwriting an existing file.
      check [dir]             Inspect this starter and its access policies.
      simulate [dir]          Call a public starter on loopback over MCP and A2A.
      serve [dir]             Serve the starter on 127.0.0.1:3000. Accepts --host IP and --port N.
      --portable              Optional on these four commands. Required in the TypeScript CLI to use JSON.
      connect FILE            Serve reviewed MCP, A2A and OpenAPI sources. --validate offline or --check discovery.
      doctor URL              Inspect a website. The doctor prefix is optional. Use --stdio for local MCP.
      --search-quality FILE [--json]   Score recorded search results offline. Makes no calls.
      baseline capture|compare    Capture or compare one caller's tool listing.
      registry export|validate    Prepare local MCP Registry files without submitting.
      governance summary|diff     Inspect private policy reports offline.
      efficiency FILE|-           Measure serialized responses. Add --max-bytes N for CI.
      operations-migrate          Review journal migration. Writes require --apply.
      --version                   Display this package's version.
    agentgate-doctor-dotnet URL [--front-door] [--domain-root] [--storefront]
      [--registry namespace/name] [--disable areas] [--origin URL] [--bearer-env NAME] [--header "X-Api-Key: ..."] [--allow-cross-origin]
    agentgate-doctor-dotnet --stdio [--legacy] [--env NAME] [--cases FILE --allow-tools a,b] -- command [args...]
    Both modes accept --json, --expect-tools a,b and --timeout MS (default 5000).
    Only launch trusted programs. Only reviewed local cases execute tools.
    """;

if (args.FirstOrDefault() == "doctor") args = args[1..];
if (args.Length == 0) { Console.Error.WriteLine(Help); return 2; }
if (args[0] == "help") { Console.WriteLine(Help); return 0; }

try
{
    var flags = new Dictionary<string, string>(StringComparer.Ordinal);
    if (args[0] == "--search-quality")
    {
        if (args.Length is < 2 or > 3 || args[1].StartsWith('-') || (args.Length == 3 && args[2] != "--json"))
            throw new ArgumentException();
        var searchQuality = Doctor.ReadSearchQuality(args[1]);
        bool ok = searchQuality["failed"]!.GetValue<int>() == 0;
        Console.WriteLine(args.Length == 3 ? System.Text.Json.JsonSerializer.Serialize(new
        {
            schemaVersion = 1, tool = "agentgate-doctor", transport = "offline", toolCalls = 0,
            ok, assessments = new { searchQuality }
        }) : Doctor.FormatSearchQuality(searchQuality));
        return ok ? 0 : 1;
    }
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
    else Console.WriteLine(report.Format());
    return report.ExitCode;
}
catch (ArgumentException)
{
    Console.Error.WriteLine("Invalid Doctor options, environment, target or case plan. Use --help.");
    return 2;
}
