# Register, inspect and retire a plugin

The bakery already serves `quote_cart`. A different team owns pickup hours.
That team wants its own release schedule and a way to remove its lookup
without taking the quote tool offline. A plugin can register the lookup
on an existing gateway. Its registration carries an owner and an optional
namespace.

**Use a plugin for code you trust to run in the application process.**
It has the same process privileges as the host. For an independent service,
review [federation](native-federation.md) and choose the upstream, local
name and permissions in host configuration.

## Know which name a caller will see

The examples use `pickup` as the namespace and `schedule` as the owner.
These values have different jobs. The namespace affects discovery. The
owner lets the operator trace a duplicate key to the registration that
first claimed it. Neither grants the caller a permission.

| Declaration | Registry | Key without a namespace | Key with `pickup` |
| --- | --- | --- | --- |
| Tool | `tools` | `hours` | `pickup__hours` |
| Resource | `resources` | `bakery://hours` | `bakery://hours` |
| Prompt | `prompts` | `plan` | `pickup__plan` |
| A2A skill | `skills` | `suggest` | `pickup__suggest` |

A resource keeps its URI. Choose a unique URI before registering a second
copy. Adding a skill updates the agent card. Supply the message handler
separately to implement the conversation.

## Exercise a registration in your language

Each program creates a fresh gateway, keeps a view of the tool registry,
registers a public tool, verifies its owner and removes it. The final
revision is two. The second removal finds nothing and leaves the revision
alone. The example uses a placeholder site URL and makes no network calls.
Run it in one of the [example projects](https://bdbrown4.github.io/agentgate/docs/languages/).

### Python

```python
from agentgate_connect import AgentGateway, GatewayPlugin

gateway = AgentGateway(name="Bakery", url="https://shop.example")
tools = gateway.provider("tools")


def setup(api):
    @api.tool("hours", public=True, description="Read pickup hours.")
    async def hours(args, context):
        return {"content": [{"type": "text", "text": "Friday, 3 to 6 PM"}]}


gateway.use(GatewayPlugin("schedule", setup, namespace="pickup"))
key = "pickup__hours"
assert tools.owner_of(key) == "schedule" and tools.revision == 1
removed = gateway.unregister("tools", key)
missing = gateway.unregister("tools", key)
assert removed and not missing and tools.revision == 2
```

### .NET

```csharp
using AgentGate.Connect;
using System.Text.Json.Nodes;

var gateway = new AgentGateway(new("Bakery", "https://shop.example"));
var tools = gateway.Provider("tools");
gateway.Use("schedule", api =>
{
    GatewayHandler hours = (_, _) => ValueTask.FromResult(new JsonObject
    {
        ["content"] = new JsonArray(new JsonObject
        {
            ["type"] = "text", ["text"] = "Friday, 3 to 6 PM"
        })
    });
    api.Tool(new("hours", "Read pickup hours.", new JsonObject { ["type"] = "object" },
        hours, Public: true));
}, "pickup");

const string key = "pickup__hours";
if (tools.OwnerOf(key) != "schedule" || tools.Revision != 1)
    throw new InvalidOperationException("Registration failed");
if (!gateway.Unregister("tools", key) || gateway.Unregister("tools", key) || tools.Revision != 2)
    throw new InvalidOperationException("Unexpected removal");
```

### Go

```go
package main

import "github.com/bdbrown4/agentgate/sdks/go/gateway"

func main() {
    g, err := gateway.New(gateway.Options{Name: "Bakery", URL: "https://shop.example"})
    if err != nil {
        panic(err)
    }
    tools := g.Provider("tools")
    err = g.UseNamed("schedule", "pickup", func(api gateway.PluginAPI) error {
        return api.Tool(gateway.Tool{
            Name: "hours", Description: "Read pickup hours.", Public: true,
            Handle: func(*gateway.Call, gateway.Object) (gateway.Object, error) {
                line := gateway.Object{"type": "text", "text": "Friday, 3 to 6 PM"}
                return gateway.Object{"content": []any{line}}, nil
            },
        })
    })
    if err != nil {
        panic(err)
    }
    const key = "pickup__hours"
    if tools.OwnerOf(key) != "schedule" || tools.Revision() != 1 {
        panic("registration failed")
    }
    if !g.Unregister("tools", key) || g.Unregister("tools", key) || tools.Revision() != 2 {
        panic("unexpected removal")
    }
}
```

### Rust

```rust
use agentgate_connect::gateway::{AgentGateway, GatewayResult, Options};
use serde_json::json;

#[tokio::main]
async fn main() -> GatewayResult<()> {
    let gateway = AgentGateway::new(Options::site("Bakery", "https://shop.example"))?;
    let tools = gateway.provider("tools");
    gateway.use_named("schedule", "pickup", |api| {
        let tool = json!({
            "name": "hours", "description": "Read pickup hours.", "public": true
        });
        api.tool(tool, |_, _| async {
            Ok(json!({"content": [{"type": "text", "text": "Friday, 3 to 6 PM"}]}))
        })
    })?;
    let key = "pickup__hours";
    assert_eq!(tools.owner_of(key).as_deref(), Some("schedule"));
    assert_eq!(tools.revision(), 1);
    assert!(gateway.unregister("tools", key));
    assert!(!gateway.unregister("tools", key));
    assert_eq!(tools.revision(), 2);
    Ok(())
}
```

### TypeScript

The [extension guide](extending.md) covers the full TypeScript plugin
interface. Here is the equivalent lifecycle with the npm package.

```js
import assert from 'node:assert/strict';
import { createAgentGateway } from '@bdbrown4/agentgate';

const gateway = createAgentGateway({
  site: { name: 'Bakery', url: 'https://shop.example' },
});
const tools = gateway.tools;
gateway.use({
  name: 'schedule',
  namespace: 'pickup',
  setup(api) {
    api.tool({
      name: 'hours', description: 'Read pickup hours.', public: true,
      inputSchema: { type: 'object' },
      handler: () => ({ content: [{ type: 'text', text: 'Friday, 3 to 6 PM' }] }),
    });
  },
});
const key = 'pickup__hours';
assert.equal(tools.ownerOf(key), 'schedule');
assert.equal(tools.revision, 1);
assert.equal(gateway.registry.tools.unregister(key), true);
assert.equal(gateway.registry.tools.unregister(key), false);
assert.equal(tools.revision, 2);
```

## Change a policy on a running service

Suppose pickup times become staff-only. The host first configures a
verified identity source that can grant `schedule:read`. Take the old
lookup out of service and register a new definition with that scope.
Remove `public: true`. Avoid editing an object obtained from a provider
view. Treat a registration as immutable.

1. Prepare and validate the complete replacement on a fresh gateway.
   A plugin can register several entries, and an exception partway
   through setup can leave earlier entries in place.
2. Use a new gateway instance for an all-at-once switch. If a brief
   gap is acceptable, the examples show how to unregister an individual
   key before registering its replacement. In-flight work may still finish.
3. Repeat the change on every worker. The revision belongs to one registry
   in one process. A shared database for sessions and approvals does not
   distribute plugin code.
4. Check a new anonymous request and one carrying the staff grant.
   The anonymous list, tool card and public WebMCP script should omit
   `pickup__hours`. A direct anonymous call should match the error for a
   missing name. A staff client should see the new definition and receive
   the approved data.
5. Refresh cached client lists and reload previously loaded pages where
   needed. A page can retain an older definition. The server still checks
   access on each call.

The [plugin comparison](../connect/plugin-conformance.py) makes these
requests before registration, after a successful registration, after
removal and after a scoped replacement. It also checks conflicting owners
and rejects a tool with a missing access declaration. Use the
[governance report](release-review.md) to review policy changes separately
from a caller's view of the public contract.
