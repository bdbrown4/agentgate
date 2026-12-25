# Publish a site that agents can find

A reader who starts on a product page has three ways to find the gateway. A client can inspect HTTP headers or the HTML head. A reader that converts the page to plain text can follow a visible link. A client with the endpoint can contact MCP directly. Test all three paths. Passing one tells you little about the others.

Each native application can supply its own links, guides, Markdown responses and aggregate counters in process. The examples below use a gateway under `/api` and a host-owned product page at `/bread`. The application also needs to serve `/bread.md`. An alternate link by itself does not create the document.

For the npm package, see [discovery links](https://bdbrown4.github.io/agentgate/docs/guides/) and [public documents](https://bdbrown4.github.io/agentgate/docs/public-documents/). For a complete server with an HTML page, a Markdown twin, public and private tools, see the [Python](https://github.com/bdbrown4/agentgate/blob/main/sdks/python/examples/gateway.py), [.NET](https://github.com/bdbrown4/agentgate/blob/main/sdks/dotnet/PublicBakery/Program.cs), [Go](https://github.com/bdbrown4/agentgate/blob/main/sdks/go/examples/gateway/main.go) and [Rust](https://github.com/bdbrown4/agentgate/blob/main/sdks/rust/examples/gateway.rs) examples.

## Start with a page

Use the same settings when building the HTML and response headers. Install the headers before sending any bytes. Place the head tags in the HTML head, and place the notice where a visitor can find it. A footer works. Add an ordinary anchor for the MCP URL if you want it to survive conversion to plain text. Keep the address visible as the label because some fetchers discard the href.

### Python and ASGI

```python
from agentgate_connect import (
    AgentGateway, agent_discovery_headers, agent_head_tags, agent_notice,
    build_public_description, public_document_handler, AgentCounter,
)

gateway = AgentGateway(
    name="Bread Shop", url="https://shop.example", base_path="/api",
    guides={"agents": True, "agentsMarkdown": True, "llmsTxt": True,
            "facts": [{"title": "Pickup", "body": "Bring the order number."}]},
)
page = dict(absolute=True, markdown_url="/bread.md")
head = agent_head_tags(gateway, **page)
headers = agent_discovery_headers(gateway, vary="Accept-Language", **page)
notice = agent_notice(gateway, absolute=True)
endpoint = build_public_description(gateway)["mcp"]["endpoint"]
assert endpoint == "https://shop.example/api/mcp"
assert "/bread.md" in head and headers["vary"] == "Accept-Language, Accept"

read = public_document_handler(
    gateway, documents=["agents-md", "catalog", "mcp-connection-alias"],
    origins=["https://reader.example"], signals={"search": "yes"},
)
counts = AgentCounter(base_path="/api", domain_root=True, hours=12)
```

In a Starlette handler, call `await read(request)` before the normal origin policy. If the return value is `None`, continue through the host's usual access controls. After selecting the final response, call `counts.record(request, response.status_code)`. For a negotiated public Markdown page, pass `markdown=True`. Disable proxy header rewriting in the application server unless you have configured a trusted reverse proxy.

### .NET and ASP.NET Core

```csharp
using AgentGate.Connect;
using Microsoft.AspNetCore.Http;

var gateway = new AgentGateway(new(
    "Bread Shop", "https://shop.example", BasePath: "/api",
    Guides: new(Agents: true, AgentsMarkdown: true, LlmsTxt: true,
        Facts: new Dictionary<string,string> { ["Pickup"] = "Bring the order number." })
));
var page = new DiscoveryPage(MarkdownUrl: "/bread.md");
var head = gateway.HeadTags(absolute: true, page: page);
var notice = gateway.AgentNotice(absolute: true);
var endpoint = gateway.Absolute("/mcp");
var headers = new HeaderDictionary { ["Vary"] = "Accept-Language" };
gateway.DiscoveryHeaders(headers, absolute: true, page: page);
if (endpoint != "https://shop.example/api/mcp" ||
    headers["Vary"] != "Accept-Language, Accept") throw new InvalidOperationException();

var read = gateway.PublicDocumentHandler(new(
    ["agents-md","catalog","mcp-connection-alias"],
    ["https://reader.example"],
    new Dictionary<string,string> { ["search"] = "yes" }
));
var counts = new AgentCounter(basePath: "/api", domainRoot: true, hours: 12);
```

Use the application's actual `HttpResponse.Headers` in place of the sample dictionary. In middleware, a true result from `await read(context)` means the response is complete. A false result means the handler left the request to the host. Call `counts.Record(context.Request, context.Response.StatusCode)` after the handler or the rest of the pipeline finishes. Use `markdown: true` only for the public Markdown representation.

### Go and net/http

```go
package pages

import (
    "net/http"
    "github.com/bdbrown4/agentgate/sdks/go/gateway"
)

func publicPages() (*gateway.Gateway, func(http.ResponseWriter, *http.Request) bool,
    *gateway.AgentCounter, error) {
    g, err := gateway.New(gateway.Options{
        Name: "Bread Shop", URL: "https://shop.example", BasePath: "/api",
        Guides: gateway.Guides{Agents: true, AgentsMarkdown: true, LLMSTxt: true,
            Facts: []gateway.Fact{{Title: "Pickup", Body: "Bring the order number."}}},
    })
    if err != nil { return nil, nil, nil, err }
    page := gateway.Page{Absolute: true, MarkdownURL: "/bread.md"}
    h := http.Header{"Vary": {"Accept-Language"}}
    if err := g.DiscoveryHeaders(h, page); err != nil { return nil, nil, nil, err }
    head, err := g.HeadTags(page)
    if err != nil { return nil, nil, nil, err }
    notice, err := g.AgentNotice(gateway.NoticeOptions{Page: page})
    if err != nil { return nil, nil, nil, err }
    // Insert these values in the host's layout.
    _, _, _ = head, notice, g.Absolute("/mcp")
    read, err := g.PublicDocumentHandler(gateway.PublicDocumentOptions{
        Documents: []string{"agents-md", "catalog", "mcp-connection-alias"},
        Origins: []string{"https://reader.example"},
        Signals: map[string]string{"search":"yes"},
    })
    if err != nil { return nil, nil, nil, err }
    hours := 12
    counts, err := gateway.NewAgentCounter(gateway.CounterOptions{
        BasePath: "/api", DomainRoot: true, Hours: &hours,
    })
    return g, read, counts, err
}
```

For a custom renderer, call `links, err := g.DiscoveryLinks(page)` and check `err` before using the links. `HeadTags` and `AgentNotice` also return errors for invalid destinations. Pass `w.Header()` to `DiscoveryHeaders` before writing the response. When `read(w, r)` returns true, return immediately. Otherwise continue through your normal middleware. Use `counts.Record(r, status, gateway.CountOptions{})` with the response's actual status. For requests that carry SSE, ensure any wrapping response writer supports streaming and flushing.

### Rust and Axum

```rust
use agentgate_connect::gateway::{
    AgentGateway, AgentCounter, CounterOptions, GatewayResult, Guides,
    NoticeOptions, Options, Page, PublicDocumentHandler, PublicDocumentOptions,
};
use axum::http::{HeaderMap, HeaderValue};
use std::sync::Arc;

fn public_pages() -> GatewayResult<(Arc<AgentGateway>, PublicDocumentHandler, AgentCounter)> {
    let g = Arc::new(AgentGateway::new(Options {
        base_path: "/api".into(),
        guides: Guides {
            agents: true, agents_markdown: true, llms_txt: true,
            facts: vec![("Pickup".into(), "Bring the order number.".into())],
            ..Default::default()
        },
        ..Options::site("Bread Shop", "https://shop.example")
    })?);
    let page = Page {
        absolute: true, markdown_url: Some("/bread.md".into()), ..Default::default()
    };
    let mut headers = HeaderMap::new();
    headers.insert("vary", HeaderValue::from_static("Accept-Language"));
    g.discovery_headers(&mut headers, &page)?;
    let head = g.head_tags(&page)?;
    let notice = g.agent_notice(&page, &NoticeOptions::default())?;
    let endpoint = g.absolute("/mcp");
    assert!(head.contains("/bread.md") && notice.contains("/agents.md"));
    assert_eq!(endpoint, "https://shop.example/api/mcp");

    let read = g.public_document_handler(PublicDocumentOptions {
        documents: vec!["agents-md".into(), "catalog".into(), "mcp-connection-alias".into()],
        origins: vec!["https://reader.example".into()],
        signals: [("search".into(), "yes".into())].into(),
        ..Default::default()
    })?;
    let counts = AgentCounter::new(CounterOptions {
        base_path: "/api".into(), domain_root: true, hours: Some(12), ..Default::default()
    })?;
    Ok((g, read, counts))
}
```

Configure tools before wrapping the gateway in `Arc`. For a custom renderer, use `let links = g.discovery_links(&page)?;` for typed links or `let value = g.link_header(&page)?;` for the serialized header. Use `discovery_headers` to merge with existing headers. Propagate errors before serving the page.

The document handler borrows the request. `read.handle(&request).await` returns `None` for a non-match, so a host can still pass ownership to `g.handle(request).await`. For a document that the reader handled, call `counts.record(&mut request, response.status().as_u16(), None, false)`. If the inner service consumes the original, keep a request with just the original method and URI in the outside middleware and count once there.

## Decide what the visitor can discover

The guides describe the anonymous registry. An authorization requirement on the transport can still require credentials to use a tool marked public. Anonymous guides omit every tool whose scopes the visitor lacks. Disabling the MCP surface removes tools from the guide. Enabling a guide does not change the policy.

| Document | Host option | What the visitor gets |
| --- | --- | --- |
| `/agents` | `agents` | Static HTML with escaped tool descriptions, approval markers and host facts. A reader that prefers Markdown gets the Markdown guide at the same address. |
| `/agents.md` | `agentsMarkdown` | Fixed Markdown with the canonical URL and links to available guides. |
| `/llms.txt` | `llmsTxt` surface | A minimal link map by default. Enable the guide's `llmsTxt` option separately to include public tools, host facts and links to the other guides. |
| `/.well-known/ai-catalog.json` | `aiCatalog` | A machine-readable list of available services. |
| `/mcp/server-card` and `/.well-known/mcp/server-card.json` | `aiCatalog` and `mcp` | Connection information for clients. Serve both for clients that probe only the well-known location. |
| `/.well-known/mcp-server-card.json` | `aiCatalog` and `mcp` | The caller's tool, prompt and resource view. Keep this response private. |
| `/.well-known/agent-card.json` | `a2a` | The agent card. A client can select the media type and A2A version. |
| `/webmcp.js` | `mcp` | Browser registration script for public tools. The host must load it in a browser with a provider. |

These are paths relative to the gateway mount. If the mount is `/api`, the gateway serves `/api/.well-known/ai-catalog.json`. A domain-only resolver may try `/.well-known/ai-catalog.json` and stop. Configure an explicit host rewrite for each public root alias you want to support. A rewrite must preserve status, body and representation headers. Keep the tool card's private response policy even at the root.

### Render cards inside an existing application

The built-in handlers set representation, cache and discovery headers. If routing rules require the application to serve the documents itself, these helpers return the document data. In the table, `g` is a configured gateway and `p` is a principal from the [authentication step](native-identity.md).

| Document | Python | .NET | Go | Rust |
| --- | --- | --- | --- | --- |
| AI catalog | `build_ai_catalog(g)` | `g.Catalog()` | `g.Catalog()` | `g.catalog()` |
| Advertised MCP card URL | `mcp_server_card_url(g)` | `g.McpServerCardUrl()` | `g.MCPServerCardURL()` | `g.mcp_server_card_url()` |
| Public connection card | `build_mcp_connection_card(g)` | `g.ConnectionCard()` | `g.ConnectionCard()` | `g.connection_card()` |
| Caller-specific tool card | `build_mcp_server_card(g, p)` | `g.ToolCard(p)` | `g.ToolCard(p)` | `g.tool_card(&p)` |
| A2A card, original format | `build_agent_card(g)` | `g.AgentCard()` | `g.Agent.Card(false)` | `g.agent_card(false)` |

For an A2A v1 card, pass `modern=True` in Python, `modern: true` in .NET or `true` in Go and Rust. Never put a privileged caller's tool card in a public cache. Use `Cache-Control: private, no-store` for that representation and vary on both `Authorization` and `X-API-Key`.

With a gateway under `/shop/api`, the default card URL ends in `/shop/api/mcp/server-card`. The override `cards/stock.json` resolves to `/shop/api/cards/stock.json` and `/cards/stock.json` resolves to the origin root. An absolute HTTPS URL can point to a different host. An override changes what the catalog **advertises**. You must also serve that document at the new URL. The gateway continues serving its own connection card and alias.

### Rendering a host-owned guide

Snapshot the description once with Python `build_public_description`, .NET `BuildPublicDescription`, Go `PublicDescription` or Rust `public_description`. Pass extra host facts if a layout needs them. Each call adds the extra facts to the returned description only. Pass that snapshot to the HTML, Markdown or rich llms.txt renderer in the same package. Use the minimal llms.txt renderer for a hand-curated list of links. Supply site copy, facts and link destinations from trusted application configuration. Treat imported tool text as data. The Markdown renderers bound and escape tool names, titles and descriptions. They do not sanitize arbitrary Markdown that a host chooses to include in its own facts.

### Link and cache behavior

Pass a page with a dedicated Markdown URL to generate the page-specific head and header entries. The guides use `service-doc` and the page's Markdown uses `alternate`. Without a page, the head helper retains the original guide alternates. For a page without a Markdown twin, pass an explicit empty page or empty link map to request page mode.

The helpers accept root-relative public paths or absolute HTTP(S) URLs for individual rewrites. They resolve against the site's origin. They do not prepend the gateway mount to a rewrite. For example, use `/tools` when a reverse proxy exposes `/api/mcp` there. A rewrite like `//other.example/tools` is ambiguous and rejected. Treat a validation error as a configuration problem. An empty list can be valid when all relevant surfaces are disabled. Pass existing headers to preserve unrelated preload links and existing Vary values. For the same relation and destination, the host's existing parameters win. A quoted title may contain commas.

In the page handler, use the Markdown negotiation helper or test the preference before rendering. GET and HEAD use the same renderer. Return no body on HEAD. HTML wins a tie, including `*/*`, and `q=0` declines a representation. If the page serves both representations, add `Accept` to `Vary` on both. An unconditional `/bread.md` response is useful for readers that follow links without changing their Accept header. The built-in token estimate divides UTF-8 bytes by four and rounds up. Supply your own tokenizer to report a model-specific count.

### Use the same counter on generated guides

The gateway can count the final body of `/llms.txt`, `/agents.md` and the Markdown representation of `/agents`. Enable the guides you want to publish. Set one of the options below to include `X-Markdown-Tokens`. HTML has no token header.

| Runtime | Built-in estimate | Application callback |
| --- | --- | --- |
| TypeScript | `guides: { tokens: true }` | `guides: { tokens: text => encode(text).length }` |
| Python | `guides={"tokens": True}` | `guides={"tokens": lambda text: len(encode(text))}` |
| .NET | `new GuideOptions(Tokens: true)` | `new GuideOptions(CountTokens: text => Encode(text).LongLength)` |
| Go | `gateway.Guides{Tokens: true}` | `gateway.Guides{CountTokens: func(text string) int { return len(encode(text)) }}` |
| Rust | `Guides { tokens: true, ..Default::default() }` | `Guides { count_tokens: Some(Arc::new(move |text| encode(text).len() as i64)), ..Default::default() }` |

Here `encode` stands for the tokenizer you choose. Supply a synchronous local function. The server invokes it on HEAD too, even though it omits the body. Keep it deterministic and bound its cost. A callback takes precedence over the built-in estimate. The expected result is an integer between 0 and 9,007,199,254,740,991 inclusive, representable by the local return type. A negative or out-of-range estimate returns an error response. Leave these options unset to omit the header. Set a separate counter on host-rendered catalog pages when you want the same measurement there.

## Cross-origin public documents

The examples allow a reader at one origin to fetch three named documents. The fixed list also accepts `llms`, `agents`, `a2a-card`, `a2a-alias`, `mcp-connection-card` and `webmcp-script`. The alias and canonical card need separate entries. A wildcard permits any browser origin to read an anonymous document. Use it only for intentionally public content.

The handler accepts GET, HEAD and the matching OPTIONS preflight. It forwards only `Accept` and, for the current A2A card, `A2A-Version` to an anonymous GET. Query strings, cookies and credentials are discarded. The handler refuses a renderer that sets a cookie, challenges the caller, permits credentials or varies by cookies or credentials. A response that allows the reader to see a catalog does not let that reader call tools. Apply the gateway's own host, origin, authentication and quota checks to execution.

`Content-Signal` is opt-in. Choose `yes` or `no` independently for `search`, `ai-input` and `ai-train`. A host-supplied value takes precedence. Publishing a preference cannot enforce a crawler's behavior.

## Count requests without tracking visitors

Each counter holds 1 to 24 hours of aggregates in memory. The default is 24. A snapshot contains the UTC hour in epoch milliseconds, a fixed surface label, method, outcome and count. HTTP 200 through 399 count as served. A JSON-RPC tool error can therefore count as served. This is a traffic measure. It cannot tell you whether a user completed a purchase or a client adopted the integration.

Pass the original request when a host rewrites a public URL. The counter marks a request after accepting it so a second recording of the same request cannot inflate the count. Enable domain-root counts to distinguish probes of a site-root catalog or MCP card from requests to a mounted version. This option also includes ordinary homepage visits. Use the optional callback to export one-request deltas to a host-owned sink. Keep callbacks brief, and avoid adding caller identifiers, search strings or credentials.

## Verify the result

Run the language's [native Doctor](https://bdbrown4.github.io/agentgate/docs/native-doctor/) with `--front-door --domain-root` against the site origin. Compare a normal GET, a GET with `Accept: text/markdown` and a HEAD. All should advertise consistent absolute targets. Confirm that body links exist in server-rendered HTML with scripts disabled. Verify an anonymous listing and a scoped listing separately. A successful listing establishes what that client could discover. It does not exercise a tool or measure whether an agent will choose to use it.
