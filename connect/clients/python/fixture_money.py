from agentgate_connect import payments as p


def attempt(c):
    try:
        if "terms" in c:
            return p.terms_fingerprint(c["terms"])
        if "scopes" in c:
            return sorted(p.actions_from_scopes(c["scopes"]))
        v = (p.parse_money(c["text"],p.money_format(**c["format"])) if "format" in c else
             p.assert_money(c["amount"],allow_zero=c.get("zero"),max_minor=c.get("cap")))
        if "add" in c:
            v = p.add_money(v,c["add"])
        return dict(value=v,display=p.format_money(v),terms=p.money_to_json(v))
    except (ValueError,TypeError,KeyError):
        return dict(invalid=True)


async def run(store,c):
    if "values" in c:
        return list(map(attempt,c["values"]))
    if c["action"] == "validateLimits":
        try:
            p.SpendBudget(store,c["limits"])
            return "valid"
        except (ValueError,TypeError,KeyError):
            return "invalid"
    b=p.SpendBudget(store,c["limits"],allow_unconfigured_currencies=c.get("allowOther",False))
    try:
        if c["action"]=="reserve":
            h=c["hold"]
            return await b.reserve(h["id"],h["principalId"],h["operationId"],h["amount"])
        if c["action"]=="total":
            result=dict(total=await b.window_total(c["currency"]))
            if left:=await b.remaining(c["currency"]):
                result["remaining"]=left
            return result
        return await getattr(b,c["action"])(c["id"])
    except p.BudgetExceededError:
        return "limited"
    except ValueError:
        return "transition"
