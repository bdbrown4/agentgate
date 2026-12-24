using AgentGate.Connect;
using System.ComponentModel.DataAnnotations;

var service = new ConnectServer("bakery", "AGENTGATE_BAKERY_TOKEN")
    .Tool("quote_cart", "Quote sourdough loaves without reserving stock or taking payment.",
        Access.Public(readOnly: true), ([Range(1, 12)] int quantity, bool sliced) =>
        {
            if (quantity is < 1 or > 12) throw new ArgumentOutOfRangeException(nameof(quantity));
            return new Quote(quantity * 1000, "USD", sliced);
        }, rejectUnknownArguments: true)
    .Tool("check_inventory", "Report the bakery's sample stock.",
        Access.Scoped(["inventory:read"], readOnly: true), () => new Stock(12));

var port = args.LastOrDefault() is { } value && value != "--source" ? int.Parse(value) : 8001;
var source = service.Source(port);
if (args.Contains("--source"))
{
    Console.WriteLine(source);
    return;
}

var builder = WebApplication.CreateBuilder();
builder.WebHost.UseUrls($"http://127.0.0.1:{port}");
builder.Logging.SetMinimumLevel(LogLevel.Warning);
service.AddTo(builder.Services);
var app = builder.Build();
service.Map(app);
await app.RunAsync();

record Quote(int TotalCents, string Currency, bool Sliced);
record Stock(int Available);
