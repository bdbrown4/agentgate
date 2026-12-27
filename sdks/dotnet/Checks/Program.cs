using System.Text.Json;
using AgentGate.Connect;
using Microsoft.AspNetCore.Builder;

if (args is ["--hold-pipes"]) { await Task.Delay(15_000); return; }
if (args is ["--doctor-peer", var marker]) { await GatewayChecks.RunDoctorPeer(marker); return; }

await ReadOnlyChecks.Run();
await TransactionChecks.Run();
const string token = "AGENTGATE_TEST_TOKEN";
static void Reject<T>(Action action) where T : Exception
{
    try { action(); }
    catch (T) { return; }
    throw new Exception($"Expected {typeof(T).Name}");
}
static object Ping() => new { ok = true };

Environment.SetEnvironmentVariable(token, null);
foreach (var bad in new[] { "", ".", "a__b", "store\n", new string('x', 49) })
    Reject<ArgumentException>(() => new ConnectServer(bad, token));
Reject<ArgumentException>(() => new ConnectServer("store", "PATH"));
foreach (string[] bad in new string[][] { [], ["*"], ["a", "a"], ["bad scope"] })
    Reject<ArgumentException>(() => Access.Scoped(bad));
var service = new ConnectServer("store", token);
Reject<InvalidOperationException>(() => service.Source(8001));
Reject<ArgumentException>(() => service.Tool("bad!", "Ping", Access.Public(), Ping));
string[] scopes = ["inventory:read"];
service.Tool("ping", "Ping", Access.Scoped(scopes, readOnly: true), Ping);
scopes[0] = "changed";
Reject<ArgumentException>(() => service.Tool("ping", "Ping", Access.Public(), Ping));
Reject<ArgumentOutOfRangeException>(() => service.Source(0));
using var source = JsonDocument.Parse(service.Source(8001));
var policy = source.RootElement.GetProperty("tools").GetProperty("ping");
if (policy.GetProperty("scopes")[0].GetString() != "inventory:read" ||
    !policy.GetProperty("annotations").GetProperty("readOnlyHint").GetBoolean())
    throw new Exception("Access or hint changed");
Reject<InvalidOperationException>(() => service.Tool("late", "Late", Access.Public(), Ping));
var builder = WebApplication.CreateBuilder();
service.AddTo(builder.Services);
Reject<InvalidOperationException>(() => service.AddTo(builder.Services));
await using var app = builder.Build();
Reject<InvalidOperationException>(() => service.Map(app));
Environment.SetEnvironmentVariable(token, "short");
Reject<InvalidOperationException>(() => service.Map(app));
Console.WriteLine("PASS Connect access, snapshots, registration and missing credential checks.");

var doctor = new Doctor();
foreach (var url in new[] { "https://user@host/", "https://host/?query=1", "file:///data", "/relative" })
    Reject<ArgumentException>(() => doctor.CheckAsync(url).GetAwaiter().GetResult());
foreach (var (key, value, url) in new[]
{
    ("Cookie", "a", "http://127.0.0.1/"),
    ("X-API-Key", "a", "http://localhost/"),
    ("Authorization", " ", "https://host/")
})
    Reject<ArgumentException>(() => doctor.CheckAsync(url, headers: new Dictionary<string, string> { [key] = value })
        .GetAwaiter().GetResult());
Reject<ArgumentException>(() => doctor.CheckStdioAsync(["no-such-program"], new(AllowTools: ["lookup"]))
    .GetAwaiter().GetResult());
Console.WriteLine("PASS Doctor target, credential and case plan checks.");
await GatewayChecks.DoctorLocalChecks();
await GatewayChecks.DoctorHttpChecks();
await GatewayChecks.Mcp();
await GatewayChecks.MppChecks();
await GatewayChecks.ApprovalChecks();
await GatewayChecks.RoutingChecks();
await GatewayChecks.OpenApiChecks();
await GatewayChecks.FederationHttpChecks();
await GatewayChecks.IdentityChecks();
await GatewayChecks.AgentChecks();
await GatewayChecks.StoreChecks();
await GatewayChecks.PaymentChecks();
await GatewayChecks.MandateChecks();
await GatewayChecks.CheckoutChecks();
await GatewayChecks.UcpChecks();
