from agentgate_connect import PolicyRule, ToolPolicy, Principal


def rule(r):
    return PolicyRule(r["effect"], r.get("tool"), r.get("read", False), r.get("scopes", []),
                      r.get("expiresAt"), r.get("maxUses"), r.get("perPrincipal"))


def run(c):
    p = ToolPolicy(map(rule, c["rules"]), is_read_only=lambda x: x == "read", default_effect=c["fallback"])
    previous = None
    out = []
    for step in c["steps"]:
        who = Principal(step["caller"], "test", tuple(step["scopes"]))
        name, tool = step["op"], step["tool"]
        if name == "revoke":
            out.append(p.revoke(tool))
        elif name == "add":
            p.add_rule(rule(step["rule"]))
            out.append(len(p.rules()))
        elif name in ("pause", "resume"):
            getattr(p, name)()
            out.append(p.paused)
        elif name == "consume":
            out.append(p.consume(tool, who, previous))
        else:
            d = getattr(p, name)(tool, who)
            previous = d.rule
            out.append([d.effect, d.reason, d.consumed])
    return out
