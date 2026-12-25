// Generated from connect/doctor-guidance.json by connect/generate-guidance.py.
namespace AgentGate.Connect;

internal static class Guidance
{
    internal static (string Title, string Expected, string Remediation)? Lookup(string key) => key switch
    {
        "catalog.entries" => ("AI Catalog entries", "A nonempty array of catalog entries", "Publish an entries array with a media type and a URL or inline data for each document."),
        "catalog.entry" => ("Advertised catalog document", "HTTP 200 with the declared media type", "Serve the linked document with its declared Content-Type, or correct the catalog entry."),
        "catalog.limit" => ("Catalog inspection limit", "Doctor inspects up to 64 entries from one AI Catalog", "Put essential discovery documents in the first 64 entries. Verify any remaining links separately."),
        "discovery" => ("Discovery pointer", "A visible anchor in the initial HTML", "Add a plain link to this destination in the server-rendered homepage. Readers may discard metadata and HTTP headers."),
        "doctor.never-calls-tools" => ("Read-only inspection", "No business tools called", "Use website inspection without an execution plan."),
        "doctor.transport" => ("Inspection completed", "A bounded response from the selected peer", "Check reachability and the configured timeout. For local commands, check the executable and explicitly passed environment."),
        "domain-root.alias" => ("Conventional MCP card", "A matching slash-path card when advertised", "Check /.well-known/mcp/server-card.json and the remote URL that it declares."),
        "domain-root.mcp" => ("Root discovery", "The selected MCP endpoint in the anonymous root catalog", "Serve /.well-known/ai-catalog.json at the origin root with a card for the selected remote."),
        "fallback" => ("Doctor finding", "The documented protocol contract", "Check the indicated surface against the deployed server and the caller permissions."),
        "fetch" => ("Published document", "A readable response of the advertised type", "Return HTTP 200, the advertised media type and a nonempty body at this address."),
        "fetch.mcp.endpoint" => ("MCP endpoint answers", "HTTP 200 or a client error that identifies a POST-only or protected endpoint", "Check the advertised MCP address and verify GET reaches the intended server."),
        "front-door.document" => ("Discovery document is usable", "HTTP 200 and a readable document matching the advertised format", "Fetch the advertised address directly. Check the status, media type and document structure before client-side rendering."),
        "front-door.links" => ("HTTP discovery links", "Matching discovery targets and one Markdown alternate in HTML, GET and HEAD", "Serve matching discovery links, media types and Markdown alternates on GET and HEAD. Vary HTML by Accept."),
        "front-door.markdown" => ("Markdown negotiation", "A nonempty Markdown GET and matching HEAD with Vary: Accept", "Handle Accept: text/markdown on GET and HEAD. Include Accept in Vary on both representations."),
        "front-door.tokens" => ("Markdown size estimate", "A positive X-Markdown-Tokens value for GET and HEAD", "Publish a consistent estimate of the Markdown response size."),
        "front-door.ucp" => ("UCP business profile at the domain root", "A valid supported business profile or no advertised profile", "Serve the public business profile as application/json at /.well-known/ucp and check its declared UCP revision."),
        "guide.tools-match" => ("Tool names in the guide", "All tools in the guide appear in the caller's tools/list", "Render the guide and the tool list with the same access policies and remove references to retired tools."),
        "home.content-type" => ("Homepage is HTML", "An HTML media type", "Set the Content-Type of the initial page to text/html so clients can identify discovery links."),
        "home.reachable" => ("Homepage is reachable", "An HTTP response within the request budget", "Check the starting address, DNS, certificate and redirect chain."),
        "home.status" => ("Homepage returns HTTP 200", "HTTP 200", "Serve the homepage at the address you pass to Doctor."),
        "mcp.annotations" => ("Tool annotations", "Boolean hints consistent with the action", "Use Boolean hints and avoid declaring a read-only action destructive."),
        "mcp.case" => ("Local tool case", "Expected content and error state", "Check the fixture expectations and tool implementation in an isolated environment."),
        "mcp.compact-guidance" => ("Compact response guidance", "Compact mode explained outside the parameter schema", "Mention the responseMode option in the tool description or the server instructions."),
        "mcp.connection-card" => ("MCP connection card", "Selected endpoint and protocol match a declared remote", "Publish the selected Streamable HTTP remote and its supportedProtocolVersions on the same card entry."),
        "mcp.descriptions" => ("Tool descriptions", "Meaningful text for each advertised tool", "Describe what each tool does, its side effects and when to use it."),
        "mcp.endpoint" => ("MCP endpoint", "A reachable MCP route", "Serve the advertised route and allow POST for JSON-RPC. A read-only GET may return 405."),
        "mcp.expected-tools" => ("Required tool names", "All requested names visible to this caller", "Check the tool registration and caller scopes. Declare the tools capability before accepting tools/list."),
        "mcp.handshake" => ("MCP handshake", "A valid server/discover or initialize response", "Check the advertised endpoint, caller credentials and supported MCP revisions. Use --legacy only for local servers that close on discovery."),
        "mcp.preflight" => ("Local case plan", "All requested cases match the explicit tool allowlist and current schemas", "Correct the case file before running any tool. Use a single --allow-tools argument with the exact names."),
        "mcp.schemas" => ("Tool schemas", "Valid input and output schemas for the negotiated revision", "Use an object input schema and check each nested schema and constraint."),
        "mcp.tool-card-matches" => ("Tool card agreement", "Matching tools, schemas and annotations for this caller", "Generate the tool card and tools/list from the same caller-visible registry."),
        "mcp.tools-list" => ("MCP tools/list", "A complete listing with unique names and valid definitions", "Check every listing page, cursor and schema. Use portable tool names and return the negotiated cache metadata."),
        "network.origin-bound" => ("Requests stay on the allowed origin", "Redirects remain on the site being inspected", "Check the redirect destination. Allow cross-origin inspection only for intentional public HTTPS destinations."),
        "origin" => ("Browser access", "Equivalent anonymous responses and an allowed requesting origin", "Check Access-Control-Allow-Origin and Vary for the configured origin without sending credentials."),
        "registry.mcp" => ("MCP registry listing", "The named registry entry advertises the same remote", "Verify the namespace, release version and Streamable HTTP URL in the public registry."),
        "storefront.catalog" => ("Structured catalog", "Product or menu data in the initial HTML", "Publish a Product or MenuItem JSON-LD block in the server response."),
        "storefront.checkout" => ("Checkout prerequisites", "Checkout requirements visible without scripts", "Describe pickup, fulfillment and approval requirements in the initial page."),
        "storefront.markdown" => ("Markdown catalog", "A linked, readable Markdown representation", "Provide a working text/markdown alternate for the current page."),
        "storefront.offers" => ("Product offers", "Prices, currencies and availability", "Include a valid price, ISO currency and Schema.org availability for each product."),
        "storefront.text" => ("Readable products", "Product names in readable HTML", "Render the product names as visible text before JavaScript runs."),
        "storefront.webmcp" => ("Declarative WebMCP", "A named form with described parameters and manual submission", "Describe the form and named controls. Keep transactional submission under shopper control."),
        _ => null
    };
}
