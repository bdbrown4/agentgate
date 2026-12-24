"""Deterministic comparisons against the packaged TypeScript policy engine."""
import random
import sys
from consumer import sessions, COMMANDS

def op(name="authorize", tool="write", caller="a", **kwargs):
    return dict(op=name, tool=tool, caller=caller, scopes=["read"], **kwargs)


def contract(c):
    use = c("policy", fallback="ask", rules=[dict(effect="allow", tool="write", maxUses=1)],
            steps=[op("decide"), op(), op(), op("pause"), op(), op("resume"), op("revoke")])
    assert use == [["allow","allowed",False], ["allow","allowed",True], ["ask","default",False],
                   True, ["deny","paused",False], False, 1]
    bound = dict(effect="allow", tool="write", perPrincipal=1)
    edits = c("policy", fallback="deny", rules=[bound],
              steps=[op(),op(),op(caller="b"),op("decide",caller="c"),op("revoke"),
                     op("add",rule=bound),op("consume",caller="c"),op("authorize",caller="c")])
    assert edits[1] == ["deny","default",False] and edits[2][2] and not edits[6] and edits[7][2]
    assert c("policy",fallback="allow",rules=[bound,dict(effect="deny")],steps=[op()]) == [["deny","denied",False]]


def examples():
    rand = random.Random(432965)
    choose = rand.choice
    def rule():
        r = dict(effect=choose(["deny","ask","allow","allow"]), tool=choose(["*","read","write","other"]))
        for k, vs in (("read",[True]),("scopes",[["read"],["write","read"]]),("maxUses",[0,1,2,10]),
                      ("perPrincipal",[1,3]),("expiresAt",[0,1,4401216000000])):
            if rand.random() < .25:
                r[k]=choose(vs)
        return r
    for _ in range(100):
        rules = [rule() for _ in range(rand.randrange(1, 14))]
        seq = []
        for _ in range(72):
            name = choose(["pause","resume","resume","revoke","add","add","add","consume"] + ["decide","authorize","authorize"] * 6)
            seq.append(dict(op=name, tool=choose(["*","read","write",""] if name=="revoke" else ["read","write","other"]),
                            caller=choose(["a","b","c"]),scopes=choose([[],["*"],["read"],["read","write"]]),
                            **({"rule":rule()} if name=="add" else {})))
        yield dict(rules=rules, fallback=choose(["allow","deny","ask"]), steps=seq)


if __name__ == "__main__":
    selected = [s for s in (sys.argv[1:] or COMMANDS) if s != "typescript"]
    with sessions(["typescript", *selected]) as clients:
        for c in clients:
            contract(c)
        count = 0
        for index, scenario in enumerate(examples()):
            expected = clients[0]("policy", **scenario)
            count += len(expected)
            for c in clients[1:]:
                actual = c("policy", **scenario)
                if actual != expected:
                    step = next(i for i,a in enumerate(actual) if a != expected[i])
                    raise AssertionError((c.name,index,step,scenario["steps"][step],actual[step],expected[step]))
        print("PASS", count, "policy steps per SDK", selected)
