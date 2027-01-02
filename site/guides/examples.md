# Examples and recipes

Pick a result you want to see. The library examples use small, predictable fixtures so you can compare the answer on your machine with the answer on this page.

## Try a working integration

| Example | How to use it |
| --- | --- |
| [Rustbelt Bakehouse](/docs/rustbelt-bakehouse/) | Follow a real quote from the menu to a $20 answer. See how the store tests for unwanted holds and duplicate checkouts in isolation. |
| [When does WebMCP need a gateway?](/examples/webmcp-search/) | Compare a browser tool that ranks search results locally with an app that calls an existing MCP server through AgentGate. |
| [Two-loaf quote](/docs/languages/#try-the-same-quote) | Start with TypeScript, Python, .NET, Go or Rust. Use your language’s own public gateway to check pricing and reader-only inventory. |
| [First Python server](/docs/native-python/) · [.NET](/docs/native-dotnet/) · [Go](/docs/native-go/) · [Rust](/docs/native-rust/) | Serve a quote on loopback, send the request with curl and check the result with your own Doctor. |
| [Connect private services](/docs/connect/) | Register a private handler and route it through a second process. The runtimes can be different. |
| [Interactive playground](/playground/) | Inspect TypeScript gateway requests, change inputs and compare results in the browser. |
| [Remote MCP catalog](https://agentgate-mentor-catalog.vercel.app/) | Copy a public Streamable HTTP URL and use your own client to search 12 products. No sign-in is required. |
| [Mentor Kitchen Supply](/demo/) | Try quotes and simulated checkout in the storefront and Agent Console. This gateway runs inside the page. |
| [Library quickstart](/docs/quickstart/) | Run a local HTTP endpoint you can connect to from another process. |
| [Release review](/docs/release-review/) | See a staff approval change and an added supplier operation while the public contract still matches. |
| [Express project](https://github.com/bdbrown4/agentgate/tree/main/examples/express) | Follow the host homepage, middleware and discovery links through a complete project. |
| [Next.js project](https://github.com/bdbrown4/agentgate/tree/main/examples/next) | Review a server-mounted gateway and its App Router handlers. |

## Try the catalog from your client

Use Streamable HTTP at `https://agentgate-mentor-catalog.vercel.app/mcp`. List the tools and try `get_product` with `{"id":"olive-oil"}`. Expect a $12.99 bottle with 8 in stock. The other two tools are `search_products` and `list_categories`. All three are read-only.

Connect from a desktop or server-side client. If you use a browser inspector on another site, choose its local proxy mode. The catalog restricts which sites can make direct browser requests.

## Try a quote in the browser

Try “quote 2 olive oils” in the shop chat. Open the editable quote in the Agent Console, review the items and choose **Call tool**. The sample operator can create a quote. Switching to the public key demonstrates the scope check.

The shop's [sample MCP card](/demo/example-mcp-server-card.json) uses an address ending in `.invalid` that works only inside the tab. Simulated orders leave the remote stock unchanged. To share the full shop's state with a client on the same machine, [run it locally](https://github.com/bdbrown4/agentgate/tree/main/demo/showcase#connect-an-mcp-client-locally) and connect to `http://localhost:8789/mcp`.

## Add a capability

- [Compact catalog search](/examples/catalog/) returns the same titles and availability with or without cover images. Inspect the public schema, then compare two calls.
- [Human approval](/examples/handoff/) explores a room booking request. Bind the decision to a caller and exact arguments before allowing the handler to run.
- [Integration tests](/examples/verification/) exercise a valid request, bad input and a response budget in process. Run these checks before publishing.
- [Search quality](/docs/search-quality/) checks a saved set of ranked IDs in every SDK. Include a query that should return no matches.
- [Read-only contracts](/docs/contract-testing/) check that MCP, WebMCP and A2A give the same price and leave inventory untouched.
- [Transaction recovery](/docs/transactions/) simulates a lost reply and recovers the original receipt in each language.
- [MCP analytics](/docs/mcp-analytics/) shows how to count listings, successful calls and errors with your own logging system.

## Put the pieces together

Start with one business function, such as looking up a branch’s hours. Share the function with your existing site. Use [MCP](/docs/mcp/) to expose the typed lookup. If clients also need to ask about borrowing, add an [A2A skill](/docs/a2a/) with explicit examples. A [WebMCP](/docs/webmcp/) tool can read the branch selected in a browser tab.

Keep the selected branch, the public schedule and the authorized booking separate. An assistant can suggest a time from the first two inputs. The application must still check the reader’s permission, current availability and final confirmation before reserving anything.

When the flow is ready, publish [discovery links](/docs/discovery/), run [Doctor](/doctor/) through the public hostname and test protected actions against a non-production fixture.
