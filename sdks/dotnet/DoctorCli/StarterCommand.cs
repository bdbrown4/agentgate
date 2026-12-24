using AgentGate.Connect;
using Microsoft.AspNetCore.Builder;
using System.Net;
using System.Text;
using System.Text.Json.Nodes;

internal static class StarterCommand
{
    private const string FileName="agentgate.config.json";

    private static string Ask(string prompt,string fallback)
    {
        Console.Write(prompt+(fallback==""?"":$" ({fallback})")+": ");
        var value=Console.ReadLine()?.Trim();
        return string.IsNullOrEmpty(value)?fallback:value;
    }

    private static void Create(string path,bool guided)
    {
        string name="My Company",url="https://example.com",description="What we do, in one line.";
        string auth="if-set",tool="catalog";
        bool skill=false;
        if(guided)
        {
            name=Ask("What is your site or product called?",name);
            url=Ask("What is its public URL?",url);
            description=Ask("One line describing what agents can do here","");
            auth=Ask("Require an API key for MCP and A2A?","y").StartsWith("y",StringComparison.OrdinalIgnoreCase)?"required":"public";
            tool=Ask("Choose catalog, echo or none","catalog").ToLowerInvariant()[0] switch{'e'=>"echo",'n'=>"none",_=>"catalog"};
            skill=Ask("Also expose an A2A skill?","n").StartsWith("y",StringComparison.OrdinalIgnoreCase);
        }
        var items=new JsonArray();
        if(tool=="catalog")
        {
            items.Add(new JsonObject{["id"]="kettle-01",["name"]="Stainless kettle",["price"]=34});
            items.Add(new JsonObject{["id"]="pan-12",["name"]="12-inch skillet",["price"]=49});
        }
        Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(path))!);
        PortableStarter.Write(path,new JsonObject{["version"]=1,["auth"]=auth,["starterTool"]=tool,["a2aSkill"]=skill,
            ["site"]=new JsonObject{["name"]=name,["url"]=url,["description"]=description},["catalog"]=items});
        Console.WriteLine($"Created {path}");
        if(auth=="required")Console.WriteLine("Set AGENT_API_KEY before running check.");
        Console.WriteLine("Run agentgate-doctor-dotnet check in that directory.");
    }

    internal static async Task<int> Run(string[] args)
    {
        try
        {
            string command=args[0];
            string? dir=null;
            var host=IPAddress.Loopback;
            int port=3000;
            bool guided=false;
            var seen=new HashSet<string>();
            for(int i=1;i<args.Length;++i)
            {
                if(!seen.Add(args[i]))throw new ArgumentException();
                switch(args[i])
                {
                    case "--portable":break;
                    case "-h":case "--help":
                        Console.WriteLine("init|check|serve|simulate [dir] [--portable] (init --guided, serve --host IP --port N)");
                        return 0;
                    case "--guided" or "-g" when command=="init":guided=true;break;
                    case "--port" when command=="serve":
                        if(!int.TryParse(args[++i],out port)||port is <1 or >65535)throw new ArgumentException();
                        break;
                    case "--host" when command=="serve":
                        var value=args[++i];
                        host=IPAddress.Parse(value);
                        if(value.Contains('%')||!value.Contains(':')&&host.ToString()!=value)throw new ArgumentException();
                        break;
                    default:
                        if(dir!=null||args[i].StartsWith('-'))throw new ArgumentException();
                        dir=args[i];
                        break;
                }
            }
            var path=Path.Combine(dir??".",FileName);
            if(command=="init")
            {
                try {Create(path,guided);}
                catch(IOException) when(File.Exists(path))
                {
                    Console.Error.WriteLine("agentgate.config.json already exists, not overwriting.");
                    return 1;
                }
                return 0;
            }
            var starter=new PortableStarter(path,Environment.GetEnvironmentVariable("AGENT_API_KEY"));
            if(command=="simulate")
            {
                if(starter.Protected)
                {
                    Console.Error.WriteLine("Simulation is anonymous. Use a public starter for this command.");
                    return 1;
                }
                return await Simulate(starter);
            }
            var g=starter.Gateway(command=="serve"?new(host,port):null);
            var issues=starter.Report(Console.Out);
            if(command=="check")
            {
                foreach(var problem in issues)Console.WriteLine(problem);
                if(issues.Length==0)Console.WriteLine("No problems found.");
                return issues.Length==0?0:1;
            }
            return await ConnectCommand.Serve(g,host,port);
        }
        catch
        {
            Console.Error.WriteLine("Check the directory, portable declaration, AGENT_API_KEY for protected starters, and listen address.");
            return 1;
        }
    }

    private static async Task<int> Simulate(PortableStarter starter)
    {
        const string Current="2026-07-28";
        await using var app=ConnectCommand.Application(new(IPAddress.Loopback,0));
        AgentGateway? gateway=null;
        app.Run(async c=>{
            if(Volatile.Read(ref gateway) is {} active)await active.HandleAsync(c);
            else c.Response.StatusCode=503;
        });
        await app.StartAsync();
        try
        {
            var url=new Uri(app.Urls.Single());
            if(url.Host!="127.0.0.1")throw new InvalidOperationException();
            Volatile.Write(ref gateway,starter.Gateway(new(IPAddress.Loopback,url.Port)));
            Console.WriteLine($"simulating {url}");
            using var http=new HttpClient(new SocketsHttpHandler{AllowAutoRedirect=false,UseProxy=false,UseCookies=false}){
                BaseAddress=url,Timeout=TimeSpan.FromSeconds(5),MaxResponseContentBufferSize=1<<20};
            async Task<JsonObject> Rpc(string method,JsonObject args,string path="/mcp")
            {
                var input=new JsonObject{["jsonrpc"]="2.0",["id"]=1,["method"]=method,["params"]=args};
                using var req=new HttpRequestMessage(HttpMethod.Post,path);
                req.Headers.Accept.ParseAdd("application/json, text/event-stream");
                if(method=="server/discover")
                {
                    req.Headers.Add("mcp-method",method);
                    req.Headers.Add("mcp-protocol-version",Current);
                }
                req.Content=new StringContent(input.ToJsonString(),Encoding.UTF8,"application/json");
                using var res=await http.SendAsync(req);
                res.EnsureSuccessStatusCode();
                var result=JsonNode.Parse(await res.Content.ReadAsStringAsync())!["result"]!.AsObject();
                if((bool?)result["isError"]==true)throw new InvalidOperationException();
                return result;
            }
            await Rpc("initialize",new(){["protocolVersion"]="2025-11-25",["capabilities"]=new JsonObject(),
                ["clientInfo"]=new JsonObject{["name"]="agentgate simulate",["version"]="1"}});
            Console.WriteLine("ok   MCP initialize");
            var tool=(await Rpc("tools/list",new()))["tools"]!.AsArray().Single()!;
            Console.WriteLine("ok   MCP tools/list");
            var example=new JsonObject();
            foreach(var key in tool["inputSchema"]!["required"]!.AsArray())example[(string)key!]="example";
            var result=await Rpc("tools/call",new(){["name"]=starter.ToolName,["arguments"]=example});
            var text=(string)result["content"]![0]!["text"]!;
            Console.WriteLine($"ok   MCP tools/call {starter.ToolName} {example.ToJsonString()} - {text[..Math.Min(90,text.Length)]}");
            var card=JsonNode.Parse(await http.GetStringAsync("/.well-known/agent-card.json"))!;
            if(card["name"]==null||card["protocolVersion"]==null&&card["supportedInterfaces"]==null)return 1;
            Console.WriteLine("ok   A2A agent card");
            var discover=await Rpc("server/discover",new(){["_meta"]=new JsonObject{
                ["io.modelcontextprotocol/protocolVersion"]=Current,["io.modelcontextprotocol/clientCapabilities"]=new JsonObject()}});
            if(!discover["supportedVersions"]!.AsArray().Any(v=>(string?)v==Current))return 1;
            Console.WriteLine("ok   MCP 2026-07-28 server/discover");
            await Rpc("message/send",new(){["message"]=new JsonObject{["kind"]="message",["role"]="user",
                ["messageId"]=Guid.NewGuid().ToString(),["parts"]=new JsonArray(new JsonObject{
                    ["kind"]="text",["text"]="Hello from agentgate simulate"})}},"/a2a");
            Console.WriteLine("ok   A2A message/send");
            return 0;
        }
        finally{await app.StopAsync();}
    }
}
