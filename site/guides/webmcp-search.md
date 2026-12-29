# When does WebMCP need a gateway?

I got three articles when I searched [Karandeep Singh’s blog](https://karandeepsingh.ca/) for `aurora failover` over MCP. His search box returned none.

His site already publishes a search index the browser can load. Could a browser tool use that index and get the same results as [his public MCP server](https://karandeepsingh.ca/mcp-server/)?

I’m Ben Brown, the author of AgentGate. I built a standalone demo. Karandeep tried a separate approach locally. His live site does not run AgentGate.

## What Karandeep tried

The blog loads its index the first time someone searches. The search box uses fuzzy matching on titles and tags. Karandeep compared its top three results with the MCP server’s. **They matched on two of eight searches.**

Karandeep wrote a small WebMCP tool that applies his MCP server’s ranking to that index. In his local Chrome 159 test, **all eight searches returned the same results in the same order as the server.** He hasn’t deployed that tool.

## What I tried

Could a separate app reuse his ranking without copying the index or maintaining its own search logic? I gave my demo access to one tool, `search_posts`.

In Chrome 159 with experimental WebMCP enabled, I ran `aurora failover` through the browser tool. Then I hid WebMCP, reloaded and used the demo’s form. **Both returned the same three articles in the same order, with identical text.** I saw this on AgentGate 3.8.0 and 3.9.1.

The demo’s form and WebMCP tool both use the gateway. Karandeep compared both with direct calls to his MCP server and reported matching results for all eight searches. His blog’s search box was a separate comparison.

## What the gateway adds

The page sends a query to a local Node route. Only the server decides which MCP tool to call. Here’s the entire request body for my search.

```json
{ "query": "aurora failover", "limit": 3 }
```

The route accepts a single-line query, a limit from 1 to 5 and an optional section. AgentGate imports only `search_posts` from a fixed origin. The route calls it as `blog__search_posts`. The browser can’t change the destination or ask for `read_post`. We needed no credentials or changes to Karandeep’s site.

That choice has a cost. The query leaves the device. Each search in this demo starts a fresh MCP handshake and depends on the public server being available. We also have to turn Markdown into cards. A formatting note after the last result once showed up in the article summary. I kept it out of the card and made the original text available for inspection.

## Where I’d draw the line

**Can the browser reproduce the ranking you want?** For Karandeep’s blog I’d [register a WebMCP tool](/docs/webmcp/) that applies his MCP ranking locally. Once the index loads, searches can stay on the device. I’d compare the ordered result URLs after each index rebuild to catch changes in ranking.

**Does another service own the ranking?** For a separate app I’d use [AgentGate federation](/docs/federation/) to reuse the service and control which operations the browser can reach. I’d budget for a server route, timeouts and tests for changes in the upstream response.

These checks measured agreement on the queries we tried. They don’t tell us whether an assistant will choose the tool, which approach is faster or how either would behave under load.

Karandeep Singh writes about DevOps and programming at https://karandeepsingh.ca/.
