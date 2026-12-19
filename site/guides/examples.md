# Examples and recipes

Pick a result you want to see. The library examples use small, predictable fixtures so you can compare the answer on your machine with the answer on this page.

## Try a working integration

| Example | How to use it |
| --- | --- |
| [Interactive playground](/playground/) | Inspect requests, change inputs and compare results in the browser. |
| [Mentor Kitchen Supply](/demo/) | Open the storefront and its Agent Console to compare what a visitor and a client can do. The gateway runs inside the page and the orders are simulated. |
| [Library quickstart](/docs/quickstart/) | Run a local HTTP endpoint you can connect to from another process. |
| [Release review](/docs/release-review/) | See a staff approval change and an added supplier operation while the public contract still matches. |
| [Express project](https://github.com/bdbrown4/agentgate/tree/main/examples/express) | Follow the host homepage, middleware and discovery links through a complete project. |
| [Next.js project](https://github.com/bdbrown4/agentgate/tree/main/examples/next) | Review a server-mounted gateway and its App Router handlers. |

Use the local server for protocol clients that require a remote URL. The static browser demo keeps its gateway inside the tab. Copying its page URL into a remote MCP client will not establish a connection.

## Add a capability

- [Compact catalog search](/examples/catalog/) returns the same titles and availability with or without cover images. Inspect the public schema, then compare two calls.
- [Human approval](/examples/handoff/) explores a room booking request. Bind the decision to a caller and exact arguments before allowing the handler to run.
- [Integration tests](/examples/verification/) exercise a valid request, bad input and a response budget in process. Run these checks before publishing.

## Put the pieces together

Start with one business function, such as looking up a branch’s hours. Share the function with your existing site. Use [MCP](/docs/mcp/) to expose the typed lookup. If clients also need to ask about borrowing, add an [A2A skill](/docs/a2a/) with explicit examples. A [WebMCP](/docs/webmcp/) tool can read the branch selected in a browser tab.

Keep the selected branch, the public schedule and the authorized booking separate. An assistant can suggest a time from the first two inputs. The application must still check the reader’s permission, current availability and final confirmation before reserving anything.

When the flow is ready, publish [discovery links](/docs/discovery/), run [Doctor](/doctor/) through the public hostname and test protected actions against a non-production fixture.
