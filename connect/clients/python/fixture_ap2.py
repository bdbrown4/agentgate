from agentgate_connect import payments as p, Principal


async def run(store,c):
    class Provider:
        name="fixture"
        modes=c.get("providerModes",["direct","delegated"])
        async def verify_payment_mandate(self,*,mandate,checkout_hash,payee,amount):
            ok=c.get("provider")=="yes" and mandate["transaction_id"]==checkout_hash and payee["id"]==c["merchant"]["id"]
            return {"ok":ok,"reference":"approved"}

    try:
        v=c["value"]
        opts=c.get("options",{})
        nonce={"nonce":opts["nonce"]} if "nonce" in opts else {}
        ap2=p.Ap2Verifier(c["merchant"],c["checkoutKeys"],trusted_merchant_keys=c.get("merchantKeys"),trusted_payment_keys=c["paymentKeys"],receipt_key=c.get("receiptKey"),
            credential_provider=Provider() if c.get("provider") else None,now=lambda:c["clock"],clock_skew_seconds=0)
        match c["action"]:
            case "read": return p.read_checkout_total(v)
            case "payload": return p.checkout_payload(v["merchant"],v["items"],order_id=v.get("orderId"),currency=v.get("currency"))
            case "checkout": return await ap2.verify_checkout_mandate(v,checkout_jwt=opts["checkoutJwt"],expected=opts["expected"],
                open_mandates=opts.get("openMandates"),**nonce)
            case "payment": return await ap2.verify_payment_mandate(v,checkout_hash=opts["checkoutHash"],amount=opts["amount"],payee=opts["payee"],
                open_mandates=opts.get("openMandates"),open_checkout_hashes=opts.get("openCheckoutHashes",()),**nonce)
            case "issue":return ap2.issue_receipt(c["kind"],v)
            case "receipt":return ap2.verify_receipt(v,keys=opts["keys"],kind=opts["kind"],mandate_hash=opts.get("mandateHash"))
            case "engine":
                method=p.SandboxMethod()
                engine=p.PaymentsEngine(store,[method],ap2=ap2)
                out=await engine.pay(Principal("owner","owner",()),action=v["action"],merchant=v["merchant"],items=v["items"],
                    total=v["total"],idempotency_key=v["idempotencyKey"],tool=v["tool"],mandates=v["mandates"])
                return {"result":out["result"],"captures":method.captures}
        raise RuntimeError("invalid test command")
    except ValueError as exc:
        return {"refused":True,"code":getattr(exc,"code","invalid")}
