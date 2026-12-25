# AgentGate demos

To try an external MCP client, connect it to
`https://agentgate-mentor-catalog.vercel.app/mcp` over Streamable HTTP.
The [hosted catalog](hosted/README.md) offers read-only searches against
fictional inventory. No account or payment is required.

| Try this | Where it runs |
| --- | --- |
| [Shop and Agent Console](https://bdbrown4.github.io/agentgate/demo/) | The [showcase](showcase/README.md) runs in a browser tab. Its cart and checkout are simulated. |
| [Doctor](https://bdbrown4.github.io/agentgate/doctor/) | The Pages interface uses a [separate hosted service](doctor/README.md) to check public HTTPS sites. |
| [Small catalog](config.ts) | Run `npm run demo` from the repository root after `npm ci`. Open `http://localhost:8787`. |
| [Local storefront](showcase/README.md) | Run `npm run showcase` and open `http://localhost:8789`. The [Pages build](showcase/pages/build.ts) compiles its browser version. |

For application code you can adapt, see [examples](../examples/README.md).
The original [ContextMax demo](contextmax/README.md) includes the SubQ
Savant workflow, offline replay and project credits.
