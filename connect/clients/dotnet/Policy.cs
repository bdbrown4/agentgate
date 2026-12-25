using AgentGate.Connect;
using System.Text.Json.Nodes;
using System.Text.Json;

sealed partial class Consumer
{
    private static List<object> Policy(JsonObject c)
    {
        var w = JsonSerializerOptions.Web;
        var p = new ToolPolicy(c["rules"]!.Deserialize<PolicyRule[]>(w),
            c["fallback"]!.Deserialize<PolicyEffect>(w), tool => tool == "read");
        List<object> results = [];
        PolicyRule? previous = null;
        foreach (var n in c["steps"]!.AsArray())
        {
            var s = n!.AsObject();
            var who = new Principal((string)s["caller"]!, "test", s["scopes"]!.Deserialize<string[]>()!);
            var tool = (string)s["tool"]!;
            switch ((string?)s["op"])
            {
                case "revoke": results.Add(p.Revoke(tool)); break;
                case "add": p.AddRule(s["rule"]!.Deserialize<PolicyRule>(w)!); results.Add(p.Rules().Length); break;
                case "pause": p.Pause(); results.Add(p.Paused); break;
                case "resume": p.Resume(); results.Add(p.Paused); break;
                case "consume": results.Add(p.Consume(tool, who, previous)); break;
                default:
                    var d = (string?)s["op"] == "authorize" ? p.Authorize(tool, who) : p.Decide(tool, who);
                    previous = d.Rule;
                    results.Add(new object[] {d.Effect, d.Reason, d.Consumed});
                    break;
            }
        }
        return results;
    }
}
