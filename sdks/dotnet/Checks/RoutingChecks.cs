using AgentGate.Connect;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using System.Net;
using System.Text;

internal static partial class GatewayChecks
{
    public static async Task RoutingChecks()
    {
        var builder = WebApplication.CreateSlimBuilder();
        builder.Logging.ClearProviders();
        await using var host = builder.Build();
        var gateway = new AgentGateway(new("Mapped", Site, BasePath: "/shop"));
        gateway.Route("PUT", "/edit", (ctx, _) =>
        {
            ctx.Response.Headers.Vary = "Accept";
            return ctx.Response.WriteAsync("changed");
        });
        gateway.Route("PATCH", "/edit2", (ctx, _) => ctx.Response.WriteAsync("patched"));
        gateway.Route("HEAD", "/headcheck", (ctx, _) => { ctx.Response.Headers["X-Found"] = "yes"; return Task.CompletedTask; });
        Require(gateway.MatchesPath("/shop/edit") && gateway.MatchesPath("/shop/edit2?x=4") &&
            gateway.MatchesPath("/shop/headcheck") && !gateway.MatchesPath("/shop/home"), "Wrong method matching");

        using var files = new PhysicalFileProvider(AppContext.BaseDirectory);
        var app = new ApplicationBuilder(host.Services);
        app.UsePathBase("/shop");
        app.UseRouting();
        app.UseStaticFiles(new StaticFileOptions() { FileProvider = files });
        app.UseEndpoints(endpoints =>
        {
            gateway.Map(endpoints);
            endpoints.MapGet("/{controller}/{action}", () => "mvc").WithOrder(1);
            endpoints.MapFallback(() => "fallback");
        });
        var send = app.Build();
        async Task<HttpContext> Call(string path, string method = "GET")
        {
            var c = Context(path, method: method);
            c.RequestServices = host.Services;
            c.Response.Headers.Vary = "Accept-Encoding";
            await send(c);
            return c;
        }
        Require(Raw(await Call("/shop/department/list")) == "mvc" &&
            Raw(await Call("/shop/home")) == "fallback" &&
            Raw(await Call("/shop/Checks.runtimeconfig.json")).Contains("runtimeOptions"), "Gateway captured host routes");
        var changed = await Call("/shop/edit", "PUT");
        var vary = changed.Response.Headers.Vary.ToString().Split(',', StringSplitOptions.TrimEntries);
        Require(Raw(changed) == "changed" && new[] { "Accept", "Accept-Encoding", "Origin" }.All(vary.Contains),
            "Vary lost an application or gateway header");
        Require((await Call("/shop/headcheck", "HEAD")).Response.Headers["X-Found"] == "yes" &&
            Raw(await Call("/shop/edit2", "PATCH")) == "patched" &&
            (bool?)Json(await Call("/shop/health"))["ok"] == true &&
            Raw(await Call("/shop/mcp/server-card")).Contains(Site + "/shop/mcp"), "PathBase or custom verb failed");
        await DiscoveryChecks();
        await CleanDocuments(host.Services);
        await FailureResponses();
        await RateChecks();
        await SessionChecks();
        Console.WriteLine("PASS endpoint routing, public documents, failure responses, quotas and sessions.");
    }

    private static async Task DiscoveryChecks()
    {
        const string encoded = "xn--bcher-kva.example";
        foreach (var domain in new[] { "bücher.example", encoded })
        {
            var gateway = new AgentGateway(new("Books & Maps", "https://" + domain, ServerCardUrl: "server.json"));
            var call = Context("/mcp", """{"jsonrpc":"2.0","id":1,"method":"tools/list"}""");
            call.Request.Scheme = "https";
            call.Request.Headers.Host = encoded;
            call.Request.Headers.Origin = "https://" + encoded;
            await gateway.HandleAsync(call);
            var link = call.Response.Headers.Link.ToString();
            Require(call.Response.StatusCode == 200 && Json(call)["result"] != null &&
                link.Contains("https://" + encoded + "/.well-known/") && link.All(char.IsAscii) &&
                gateway.McpServerCardUrl() == "https://" + encoded + "/server.json", "International site name");
        }

        var shop = new AgentGateway(new("Shop & Store", Site));
        Require(shop.AgentsPage().Contains("""<meta name="description" content="Agent guide for Shop &amp; Store.">"""),
            "Empty fallback description");
        var page = new DiscoveryPage(Links: new Dictionary<string, string> { ["mcp"] = "/api/mcp" });
        Require(shop.DiscoveryLinks(markdownUrl: "/a.md", page: page).Any(e => e is { Href: "/a.md", Rel: "alternate" }) &&
            shop.LinkHeader(markdownUrl: "/a.md", page: page).Contains("</a.md>") &&
            shop.HeadTags(markdownUrl: "/a.md", page: page).Contains("href=\"/a.md\"") &&
            shop.HeadTags(markdownUrl: "/a.md", page: page with { MarkdownUrl = "/b.md" }).Contains("href=\"/b.md\""),
            "Discovery page lost alternate or precedence");
        foreach (var invalid in new[] { "//outside.example", "/.//outside.example", "/shop/..//outside.example" })
        {
            try { shop.HeadTags(markdownUrl: invalid); throw new Exception("Generated authority-relative link"); }
            catch (ArgumentException) { }
        }
        foreach (var invalid in new[] { "ftp://cards.example/card", "/card name", "//cards.example" })
        {
            try { _ = new AgentGateway(new("Books", Site, ServerCardUrl: invalid)); throw new Exception("Invalid card"); }
            catch (ArgumentException) { }
        }
    }

    private static async Task CleanDocuments(IServiceProvider services)
    {
        var gateway = new AgentGateway(new("Documents", Site, RateLimit: new RateLimiter(max: 1,
            windowMs: 600000, trustProxy: true)));
        var document = gateway.PublicDocumentHandler(new(["llms"], []));
        async Task<HttpContext> Send(string client)
        {
            var c = Context("/llms.txt");
            c.Request.Headers["X-Forwarded-For"] = "198.51.100.2, " + client;
            c.Connection.RemoteIpAddress = IPAddress.Loopback;
            c.Response.Headers.Vary = "Accept-Encoding";
            Require(await document(c), "Document not handled");
            return c;
        }

        var first = await Send("192.0.2.10:8010");
        Require(first.Response.StatusCode == 200 && first.Response.Headers.Vary.ToString().Contains("Accept-Encoding")
            && (await Send("192.0.2.10:8011")).Response.StatusCode == 429 &&
            (await Send("[::ffff:192.0.2.10]:8012")).Response.StatusCode == 429 &&
            (await Send("192.0.2.11:8011")).Response.StatusCode == 200, "Trusted address not carried to public handler");
        foreach (bool writer in new[] { false, true })
        {
            var c = Context("/llms.txt");
            c.RequestServices = services;
            c.Request.Headers.Authorization = "Bearer example";
            var render = gateway.PublicDocumentHandler(new(["llms"], [], Render: async clean =>
            {
                Require(!clean.Request.Headers.ContainsKey("Authorization") &&
                    clean.RequestServices.GetRequiredService<ILoggerFactory>() != null, "Clean renderer context is invalid");
                if (writer)
                {
                    var bytes = Encoding.UTF8.GetBytes("document");
                    bytes.CopyTo(clean.Response.BodyWriter.GetMemory(bytes.Length));
                    clean.Response.BodyWriter.Advance(bytes.Length);
                }
                else await Results.Text("document").ExecuteAsync(clean);
            }));
            Require(await render(c) && Raw(c) == "document", "BodyWriter or Results output lost");
        }
    }

    private sealed class Interrupted : MemoryStream
    {
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
            => ValueTask.FromException<int>(new IOException("Short read"));
    }

    private sealed class ResponseFeature : IHttpResponseFeature
    {
        public int StatusCode { get; set; } = 200;
        public string? ReasonPhrase { get; set; }
        public IHeaderDictionary Headers { get; set; } = new HeaderDictionary();
        public Stream Body { get; set; } = Stream.Null;
        public bool HasStarted { get; set; }
        public void OnStarting(Func<object, Task> callback, object state) { }
        public void OnCompleted(Func<object, Task> callback, object state) { }
    }

    private sealed class LifetimeFeature : IHttpRequestLifetimeFeature
    {
        public bool Aborted { get; private set; }
        public CancellationToken RequestAborted { get; set; }
        public void Abort() => Aborted = true;
    }

    private static async Task FailureResponses()
    {
        var gateway = new AgentGateway(new("Errors", Site));
        var feature = new ResponseFeature();
        var lifetime = new LifetimeFeature();
        gateway.Route("GET", "/file", (ctx, _) =>
        {
            ctx.Response.Headers.CacheControl = "public";
            ctx.Response.ContentLength = 900;
            if (ctx.Request.QueryString.HasValue) feature.HasStarted = true;
            throw new IOException("Unexpected failure");
        });
        var initial = Context("/file");
        await gateway.HandleAsync(initial);
        Require(initial.Response.StatusCode == 500 && initial.Response.Headers.CacheControl == "no-store" &&
            initial.Response.ContentLength != 900, "Stale headers in error response");
        var started = Context("/file");
        started.Features.Set<IHttpResponseFeature>(feature);
        started.Features.Set<IHttpRequestLifetimeFeature>(lifetime);
        started.Request.QueryString = new("?started");
        await gateway.HandleAsync(started);
        Require(lifetime.Aborted, "Partial file signaled success");
        foreach (var body in new MemoryStream[] { new Interrupted(), new([2]) })
        {
            var c = Context("/mcp", "{}");
            c.Request.Body = body;
            await gateway.HandleAsync(c);
            Require(c.Response.StatusCode == 400 && (string?)Json(c)["error"] == "invalid_body", "Broken request status");
        }
    }
}
