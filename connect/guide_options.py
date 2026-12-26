"""Compile the names in the settings guide against each installed gateway.

The TypeScript check derives the first column from interfaces. Here the native
compilers check option paths (including nested records) and Python checks
constructor keywords. The shared request fixtures check the values at runtime.
"""
import re


COLUMNS = {"python": 1, "csharp": 2, "go": 3, "rust": 4}
AGENTS = {"python": "a2a", "csharp": "A2A", "go": "A2A", "rust": "a2a"}
METHODS = {"mcp.tools", "mcp.resources", "mcp.prompts", "mcp.jsonSchema", "payments"}


def binding_check(markdown, language):
    agent = AGENTS[language]
    paths = set()
    for line in markdown.splitlines():
        # Host limits are constructor fields in native SDKs. Fetch adapters
        # configure their own limits outside TypeScript's GatewayOptions.
        if not line.startswith(("| `", "| Host limits |")):
            continue
        ts, *hosts = line[1:-1].split("|")
        setting = ts.strip().strip("`")
        if setting in METHODS or (setting == "state" and language != "python"):
            continue
        fields = re.findall(r"`([^`]+)`", hosts[COLUMNS[language] - 1])
        assert fields, (language, setting)
        for field in fields:
            # Dynamic JSON objects use the host option name only.
            path = field.partition("[")[0]
            if setting.startswith("a2a."):
                path = agent if language == "python" else agent + "." + path
            assert re.fullmatch(r"[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)?", path), path
            paths.add(path)
    names = sorted(paths)
    if language == "python":
        return f"""import inspect
from agentgate_connect import AgentGateway
parameters = set(inspect.signature(AgentGateway).parameters)
assert parameters == set({names!r}), parameters.symmetric_difference({names!r})
"""
    if language == "go":
        fields = "\n".join(f"    _ = options.{name}" for name in names)
        return f"""package main
import "github.com/bdbrown4/agentgate/sdks/go/gateway"

func main() {{
    var options gateway.Options
{fields}
}}
"""
    if language == "rust":
        # This hook is a builder method to preserve existing Options literals.
        assert "set_mcp_analytics" in names
        fields = "\n".join(f"    let _ = &options.{name};" for name in names if name != "set_mcp_analytics")
        return f"""use agentgate_connect::gateway::{{AgentGateway, McpAnalytics, Options}};
fn check_analytics(gateway: &mut AgentGateway, analytics: McpAnalytics) {{
    gateway.set_mcp_analytics(analytics);
}}
fn check_fields(options: &Options) {{
{fields}
}}
"""
    fields = "\n".join("_ = nameof(options." + name + ");" for name in names)
    return f"""using AgentGate.Connect;
var options = new GatewayOptions("Shop", "https://shop.example");
{fields}
"""
