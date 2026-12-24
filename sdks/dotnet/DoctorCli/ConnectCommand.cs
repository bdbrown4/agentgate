using System.Net;
using AgentGate.Connect;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

internal static class ConnectCommand
{
    internal static async Task<int> Run(string[] args)
    {
        try
        {
            string? file=null;
            var host=IPAddress.Loopback;
            int? port=null;
            var flags=new HashSet<string>();
            for(int i=0;i<args.Length;i++)
            {
                if(args[i].StartsWith('-')&&!flags.Add(args[i]))throw new ArgumentException();
                switch(args[i])
                {
                    case "--help":case "-h":
                        Console.WriteLine("agentgate-doctor-dotnet connect <config.json> [--validate | --check] [--host IP] [--port N]");
                        return 0;
                    case "--host":
                        string value=args[++i];
                        if(value.Contains('%') || !IPAddress.TryParse(value,out var address) ||
                            (!value.Contains(':') && address.ToString()!=value)) throw new ArgumentException();
                        host=address;
                        break;
                    case "--port":
                        if(!int.TryParse(args[++i],out var number)||number is <=0 or >65535)throw new ArgumentException();
                        port=number;
                        break;
                    case "--validate":case "--check":break;
                    default:
                        if(file!=null||args[i].StartsWith('-'))throw new ArgumentException();
                        file=args[i];
                        break;
                }
            }
            bool offline=flags.Contains("--validate"), check=flags.Contains("--check");
            if(file==null||offline&&check)throw new ArgumentException();
            var plan=new ConnectPlan(file,offline);
            if(offline)
            {
                Console.WriteLine("Connect configuration valid. Credentials and upstreams were not checked.");
                return 0;
            }
            var gateway=await plan.CreateGatewayAsync();
            if(check)
            {
                Console.WriteLine("Connect discovery passed. No business tools or API operations called.");
                return 0;
            }
            return await Serve(gateway,host,port??plan.Port);
        }
        catch
        {
            Console.Error.WriteLine("agentgate connect: check configuration, selected contracts, service credentials, addresses and listen port.");
            return 1;
        }
    }

    internal static async Task<int> Serve(AgentGateway gateway,IPAddress host,int port)
    {
        var builder=WebApplication.CreateSlimBuilder();
        builder.Configuration.Sources.Clear();
        builder.Logging.ClearProviders();
        var endpoint=new IPEndPoint(host,port);
        builder.WebHost.ConfigureKestrel(k=>k.Listen(endpoint));
        await using var app=builder.Build();
        app.Run(gateway.HandleAsync);
        await app.StartAsync();
        Console.WriteLine($"AgentGate Connect listening on {endpoint}");
        await app.WaitForShutdownAsync();
        return 0;
    }
}
