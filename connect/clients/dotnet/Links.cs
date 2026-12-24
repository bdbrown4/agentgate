using AgentGate.Connect;
using System.Text.Json.Nodes;
using System.Text;

sealed partial class Consumer
{
    private static async Task<object> Links(JsonObject c)
    {
        static object Lower(IHeaderDictionary h) => h.ToDictionary(x=>x.Key.ToLowerInvariant(),x=>x.Value.ToString());
        var h = new DefaultHttpContext();
        try
        {
            if ((string?)c["action"] == "markdown")
            {
                int rendered = 0;
                h.Request.Method = (string)c["method"]!;
                h.Request.Headers.Accept = (string?)c["accept"];
                using var response = new MemoryStream();
                h.Response.Body = response;
                foreach (var pair in c["headers"]!.AsObject()) h.Response.Headers[pair.Key] = (string?)pair.Value;
                Func<string,long>? count = (bool?)c["tokens"] == true ? text=>AgentGateway.EstimateMarkdownTokens(text) : null;
                if (c["exact"] != null) count = _=>(long)c["exact"]!;
                bool handled = await AgentGateway.NegotiateMarkdownAsync(h,_=>
                {
                    rendered++;
                    return ValueTask.FromResult((string?)c["body"]);
                },count);
                bool preferred = AgentGateway.PrefersMarkdown((string?)c["accept"]);
                if (!handled) return new {rendered,preferred};
                return new {rendered,preferred,headers=Lower(h.Response.Headers),body=Encoding.UTF8.GetString(response.ToArray())};
            }
            var g = new AgentGateway(new("Buns & rolls",Site,BasePath:"/api",Guides:new(Agents:true,AgentsMarkdown:true),
                Disabled:c["off"]?.AsArray().Select(x=>(string)x!).ToArray()));
            bool absolute = (bool?)c["absolute"] == true;
            DiscoveryPage? page = c["page"] is not JsonObject p ? null : new((string?)p["markdownUrl"],
                p["links"]?.AsObject().ToDictionary(x=>x.Key,x=>(string)x.Value!));
            var opts = c["notice"];
            string notice = g.AgentNotice(absolute,page,(string?)opts?["heading"],(string?)opts?["className"],(string?)opts?["siteName"]);
            if (c["link"] != null) h.Response.Headers.Link = (string?)c["link"];
            if (c["vary"] != null) h.Response.Headers.Vary = (string?)c["vary"];
            g.DiscoveryHeaders(h.Response.Headers,absolute,page);
            var headers = Lower(h.Response.Headers);
            g.DiscoveryHeaders(h.Response.Headers,absolute,page);
            var parsed = AgentGateway.ParseLinkHeader(h.Response.Headers.Link.ToString()).Select(item =>
            {
                var link = new Dictionary<string,string> {["url"]=item.Href,["rel"]=item.Rel};
                if (item.Type != "") link["type"] = item.Type;
                if (item.Title != "") link["title"] = item.Title;
                return link;
            });
            return new {targets=g.DiscoveryTargets(absolute,page),head=g.HeadTags(absolute,page:page),
                headers,again=Lower(h.Response.Headers),parsed,notice,robots=g.RobotsTxt(),tag=g.CatalogLinkTag()};
        }
        catch (Exception e) when (e is ArgumentException or FormatException) { return new {invalid=true}; }
    }
}
