"""All evidence here uses disposable local test keys and a simulated processor.

The fixture creates signed mandates with PyJWT. It independently checks the
receipts issued by every implementation and hands them to another verifier.
No key or disclosure is written to disk or sent to a network service.
"""
import argparse
from base64 import urlsafe_b64encode
import hashlib
import json
import secrets
from time import time

import jwt
from cryptography.hazmat.primitives import serialization as ser
from cryptography.hazmat.primitives.asymmetric import rsa, ec, ed25519
from consumer import COMMANDS, sessions

MERCHANT = {"id": "demo", "name": "Demo shop", "website": "https://demo.example"}
USD = {"code":"USD","decimals":2}
TOTAL = {"minor":725,"format":USD}
NOW = int(time())
LIVE = {"iat":NOW,"exp":NOW+7200}
LINES = [dict(id="tea",quantity=2),dict(id="bread",quantity=1)]
ALGS = ["ES256","EdDSA","RS256"]


def b64(b):
    return urlsafe_b64encode(b).decode().rstrip("=")


def digest(text):
    return b64(hashlib.sha256(text.encode()).digest())


def encode(obj):
    return b64(json.dumps(obj,ensure_ascii=False,separators=(",",":")).encode())


class Issuer:
    def __init__(self,alg,kid):
        self.alg=alg
        if alg=="RS256": self.key=rsa.generate_private_key(public_exponent=65537,key_size=2048)
        elif alg=="ES256": self.key=ec.generate_private_key(ec.SECP256R1())
        else: self.key=ed25519.Ed25519PrivateKey.generate()
        self.kid=kid

    def jwk(self,private=False):
        key=self.key if private else self.key.public_key()
        return dict(json.loads(jwt.algorithms.get_default_algorithms()[self.alg].to_jwk(key)),kid=self.kid,alg=self.alg,use="sig")

    def der(self):
        fmt=ser.PrivateFormat.TraditionalOpenSSL if self.alg=="RS256" else ser.PrivateFormat.PKCS8
        return b64(self.key.private_bytes(ser.Encoding.DER,fmt,ser.NoEncryption()))

    def jwt(self,claims,typ="JWT",**fields):
        return jwt.encode(claims,self.key,algorithm=self.alg,headers=dict(typ=typ,kid=self.kid,**fields))

    def sd(self,values,clear=LIVE,conceal=()):
        disclosures={k:encode([secrets.token_hex(16),k,v]) for k,v in values.items()}
        token=self.jwt(dict(clear,_sd_alg="sha-256",_sd=list(map(digest,disclosures.values()))),"dc+sd-jwt")
        return "~".join([token]+[v for k,v in disclosures.items() if k not in conceal]+[""])

    def bind(self,closed,aud,nonce="demo",**kw):
        return closed+self.jwt({**LIVE,"nonce":nonce,"aud":aud,"sd_hash":digest(closed),**kw},"kb+jwt")


def receipt_issuer(alg):
    # Require coverage of the minimal-width JWK import path on every run.
    # Use disposable keys and the standard serializer, never a committed secret.
    for _ in range(1024):
        signer = Issuer(alg, "receipt")
        if alg != "RS256":
            return signer
        fields = signer.jwk(True)
        widths = {"d":256, "p":128, "q":128, "dp":128, "dq":128, "qi":128}
        if any(len(fields[k]) < (8*n + 5)//6 for k,n in widths.items()):
            return signer
    raise AssertionError("Cannot construct a minimal-width test JWK")


class Example:
    def __init__(self,alg):
        self.shop=Issuer(alg,"merchant")
        self.m=Issuer(alg,"checkout")
        self.p=Issuer(ALGS[(ALGS.index(alg)+1)%3],"payment")
        self.h=Issuer("ES256","holder")
        self.r=receipt_issuer(alg)
        self.args=dict(merchant=MERCHANT,merchantKeys=[self.shop.jwk()],checkoutKeys=[self.m.jwk()],paymentKeys=[self.p.jwk()],
                       receiptKey=self.r.jwk(True),receiptDer=self.r.der(),clock=NOW*1000)
        self.terms=dict(LIVE,merchant=MERCHANT,currency="USD",revision=3,line_items=LINES,order_id="o_1",
                        totals=dict(total=725,currency="USD"))
        self.token=self.shop.jwt(self.terms)
        self.hash=digest(self.token)
        self.checkout=dict(vct="mandate.checkout.1",checkout_jwt=self.token,checkout_hash=self.hash)
        self.payment=dict(vct="mandate.payment.1",transaction_id=self.hash,payee=MERCHANT,
                          payment_amount=dict(amount=725,currency="USD"))
        self.view=dict(merchantId=MERCHANT["id"],revision="3",lineItems=LINES,total=TOTAL)
        self.co=dict(checkoutJwt=self.token,expected=self.view)
        self.po=dict(checkoutHash=self.hash,payee=MERCHANT,amount=TOTAL)
        self.dc=self.m.sd(self.checkout)
        self.dp=self.p.sd(self.payment)

    def operation(self,key):
        return dict(merchant=MERCHANT["name"],action="cart:pay",tool="test__pay",total=TOTAL,
              items=[dict(i,unit=dict(format=USD,minor=n)) for i,n in zip(LINES,[125,475],strict=True)],
              idempotencyKey=key,mandates=dict(checkoutJwt=self.token,checkout=self.dc,payment=self.dp))


def check(client,x,other):
    num=0
    def call(action,value,opts=None,refuse=False,**kwargs):
        nonlocal num
        num+=1
        result=client("ap2",**{**x.args,"action":action,"value":value,"options":opts or {},**kwargs})
        failed=isinstance(result,dict) and result.get("refused") is True
        assert failed==refuse,(client.name,x.m.alg,num,action,"wanted refusal" if refuse else "unexpected refusal")
        return result
    def receipt(token,kind,reference):
        opts=dict(keys=[x.r.jwk()],kind=kind,mandateHash=reference)
        claims=jwt.decode(token,x.r.key.public_key(),algorithms=[x.r.alg],issuer=MERCHANT["id"],
            options={"require":["iss","reference","iat","status"]})
        assert claims["reference"]==reference and claims["iat"]==NOW and claims["status"]=="Success"
        assert claims==call("receipt",token,opts)
        # Also verify the receipt with a different implementation, no private key.
        assert claims==other("ap2",action="receipt",merchant=MERCHANT,checkoutKeys=[],paymentKeys=[],
                             clock=NOW*1000,value=token,options=opts)
        call("receipt",token,dict(opts,mandateHash="unrelated"),True)
        call("receipt",token,dict(opts,kind="checkout" if kind=="payment" else "payment"),True)
        return claims

    v=call("checkout",x.dc,x.co)
    assert v["checkoutJwt"]==x.token and v["checkoutHash"]==x.hash and v["checkout"]==x.terms and v["mode"]=="direct"
    assert receipt(v["receipt"],"checkout",digest(x.dc))["order_id"]=="o_1"
    v=call("payment",x.dp,x.po)
    assert v["amount"]==TOTAL and v["payee"]==MERCHANT and v["mode"]=="direct"
    assert v["verifiedBy"]=="local-crypto" and v["reference"]==digest(x.dp)
    assert receipt(v["receipt"],"payment",digest(x.dp))["payment_id"]==digest(x.dp)
    for fields in (dict(payment_id="abc",status="Success",reference="ok"),dict(status="Success",reference="ok",order_id="order")):
        kind="payment" if "payment_id" in fields else "checkout"
        signed=call("issue",fields,kind=kind)
        receipt(signed,kind,"ok")
    signed=call("issue",dict(status="Success",reference="ok",iat=1,iss="caller",unknown="drop"),kind="checkout")
    assert "unknown" not in receipt(signed,"checkout","ok")
    for f in (dict(reference=23),dict(reference=""),dict(payment_id=3),dict(payment_id="")):
        call("issue",{**dict(status="Success",reference="ok",payment_id="p"),**f},refuse=True,kind="payment")
    for pid in ("",42,None):
        token=x.r.jwt(dict(iat=NOW,iss=MERCHANT["id"],reference="ok",status="Success",payment_id=pid))
        call("receipt",token,dict(keys=[x.r.jwk()],kind="payment"),True)
    call("issue",dict(status="Success",reference="ok"),refuse=True,kind="payment")
    call("issue",dict(status="Success",reference="ok"),refuse=True,kind="checkout",receiptKey=None,receiptDer=None)

    # Public fields and selectively disclosed fields produce the same view.
    call("checkout",x.m.sd({},clear=dict(LIVE,**x.checkout)),x.co)
    call("checkout",x.dc,dict(x.co,expected=dict(x.view,lineItems=list(reversed(LINES)))))
    for fields in (dict(merchantId="other"),dict(revision="4"),dict(total=dict(TOTAL,minor=724)),
                   dict(total=dict(TOTAL,format=dict(code="USD",decimals=3))),dict(lineItems=LINES[:1]),
                   dict(lineItems=[LINES[0],LINES[0]])):
        call("checkout",x.dc,dict(x.co,expected=dict(x.view,**fields)),True)
    for fields in (dict(vct="mandate.checkout.open.1"),dict(checkout_hash="other"),dict(checkout_jwt="other")):
        call("checkout",x.m.sd(dict(x.checkout,**fields)),x.co,True)
    for hide in (["vct"],["checkout_jwt"],["checkout_hash"]):
        call("checkout",x.m.sd(x.checkout,conceal=hide),x.co,True)
    for changes in (dict(payee=dict(id="wrong",name="Demo shop")),dict(payment_amount=dict(amount=720,currency="USD")),
                    dict(payment_amount=dict(amount=725,currency="EUR")),dict(transaction_id="other"),dict(vct="unknown")):
        call("payment",x.p.sd(dict(x.payment,**changes)),x.po,True)
    for timing in (dict(iat=NOW),dict(iat=NOW+200,exp=NOW+300),dict(nbf=NOW+1,exp=NOW+500),dict(exp=NOW-1)):
        call("payment",x.p.sd(x.payment,timing),x.po,True)
    for key in (dict(x.p.jwk(),key_ops=["sign"]),dict(x.p.jwk(),use="enc"),x.h.jwk(),
                dict(x.p.jwk(),kid="retired"),dict(x.p.jwk(),alg="other")):
        call("payment",x.dp,x.po,True,paymentKeys=[key])
    for issue in (x.p.jwt(dict(LIVE,**x.payment,_sd_alg="other"))+"~",
                  x.p.sd(x.payment,clear=dict(LIVE,vct="mandate.payment.1")),x.dp+x.dc.split("~")[1]+"~",
                  x.dp+x.dp.split("~")[1]+"~"):
        call("payment",issue,x.po,True)
    call("payment",x.dp,dict(x.po,nonce="demo"),True)
    call("payment",x.dp,x.po,True,provider="no")
    call("payment",x.dp,x.po,True,provider="yes",providerModes=["delegated"])
    outsourced=call("payment",x.dp,x.po,provider="yes")
    assert outsourced["verifiedBy"]=="fixture" and outsourced["reference"]=="approved"

    # The shop's signed terms, the wallet consent and the delegate are
    # independent identities. All keys here are disposable local fixtures.
    call("checkout",x.dc,x.co,True,merchantKeys=[])
    call("checkout",x.dc,x.co,True,merchantKeys=[x.m.jwk()])
    call("checkout",Issuer(x.m.alg,x.m.kid).sd(x.checkout),x.co,True)
    call("payment",Issuer(x.p.alg,x.p.kid).sd(x.payment),x.po,True)
    call("payment",x.p.sd(dict(x.payment,execution_date="2099-01-01")),x.po,True)
    call("payment",x.p.sd(dict(x.payment,execution_date="2001-02-29")),x.po,True)
    call("payment",x.p.sd(dict(x.payment,execution_date="2000-02-29T01:02:03+03:00")),x.po)
    call("payment",x.p.sd(dict(x.payment,payment_amount=dict(currency="USD",amount=725.0))),x.po)
    for kind,issuer,closed,opts,aud in (
        ("checkout",x.m,x.checkout,x.co,MERCHANT["id"]),
        ("payment",x.p,x.payment,x.po,"credential-provider"),
    ):
        def opening(constraints,conceal=(),**fixed):
            values=dict(vct=f"mandate.{kind}.open.1",cnf=dict(jwk=x.h.jwk()),constraints=constraints,**fixed)
            return issuer.sd(values,conceal=conceal)
        def delegated(parent, signer=x.h, **kw):
            presented=signer.sd(dict(closed,sd_hash=digest(parent),**kw))
            return presented,x.h.bind(presented,aud)

        valid=[dict(type="payment.amount_range",currency="USD",min=725,max=725),
               dict(type="payment.execution_date",not_before="2000-01-01",not_after="2099-01-01T00:00:00Z")]
        reject=[dict(valid[0],max=700),dict(valid[0],min=730),dict(valid[0],max="900"),
                dict(valid[0],currency="JPY"),dict(type="payment.reference",conditional_transaction_id=x.hash),
                dict(valid[1],not_after="2001-01-01"),dict(valid[1],not_before="not-a-date"),
                dict(valid[1],not_before="2000-01-01T10:00:00"),dict(type="unsupported")]
        allow="checkout.allowed_merchants" if kind=="checkout" else "payment.allowed_payees"
        valid.append(dict(type=allow,allowed=[MERCHANT]))
        reject.append(dict(type=allow,allowed=[dict(id="other")]))
        reject.append(dict(type=allow,allowed=[dict(name=MERCHANT["name"], website="https://other.example")]))
        reject.append(dict(type=allow,allowed=[dict(name=MERCHANT["name"])]))
        reject.extend(dict(valid[1],not_after="2099-01-01"+tail) for tail in
                      ("T00:00:00.123456Z","T00:00:00"," 00:00:00Z","T24:00:00Z","T00:00:00+24:00","T00:00:00+01:60"))
        # Undisclosed extra alternatives may only narrow an allowlist.
        extra={"...":digest(encode([secrets.token_hex(16),dict(id="another")]))}
        selected=dict(name=MERCHANT["name"], website=MERCHANT["website"])
        rule=opening([dict(type=allow,allowed=[extra,selected])])
        call(kind,delegated(rule)[1],dict(opts,openMandates=[rule],nonce="demo"))
        hidden_rule=opening([extra,*valid])
        call(kind,delegated(hidden_rule)[1],dict(opts,openMandates=[hidden_rule],nonce="demo"),True)
        call(kind,issuer.sd(dict(closed,aud=aud)),opts,True)
        call(kind,issuer.sd(closed),dict(opts,nonce=None),True)
        if kind=="checkout":
            req=dict(quantity=2,acceptable_items=[dict(id="tea")])
            bread=dict(quantity=1,acceptable_items=[dict(id="bread")])
            valid.append(dict(type="checkout.line_items",items=[req,bread]))
            reject.extend(dict(type="checkout.line_items",items=items) for items in ([req],[req,req],[]))
            narrowed=dict(req,acceptable_items=[extra,dict(id="tea")])
            rule=opening([dict(type="checkout.line_items",items=[narrowed,bread])])
            call(kind,delegated(rule)[1],dict(opts,openMandates=[rule],nonce="demo"))
            # A greedy tea-first match strands the second requirement.
            alt=dict(quantity=1,acceptable_items=[dict(id="tea"),dict(id="bread")])
            for choices in ([alt,req],[req,alt]):
                rule=opening([dict(type="checkout.line_items",items=choices)])
                call(kind,delegated(rule)[1],dict(opts,openMandates=[rule],nonce="demo"))
        else:
            opts=dict(opts,openCheckoutHashes=verified_open_checkout)
            valid.append(dict(type="payment.reference",conditional_transaction_id=verified_open_checkout[0]))
            for fixed in (dict(payee=dict(MERCHANT,id="another")), dict(payment_amount=dict(amount=1,currency="USD")),
                          dict(execution_date="2001-01-10"),dict(payment_instrument="fixed"),dict(pisp="fixed")):
                only=opening([],**fixed)
                call(kind,delegated(only)[1],dict(opts,openMandates=[only],nonce="demo"),True)
        parent=opening(valid)
        options=dict(opts,openMandates=[parent],nonce="demo")
        child,bound=delegated(parent)
        d=call(kind,bound,options)
        assert d["mode"]=="delegated"
        if kind=="checkout":
            verified_open_checkout=d["openCheckoutHashes"]
            assert verified_open_checkout==[digest(parent)]
        receipt(d["receipt"],kind,digest(child))
        # A second delegation is signed by the first holder. Its own
        # delegate must sign both the final presentation and its binding.
        last=Issuer("ES256","final")
        sub=dict(vct=f"mandate.{kind}.open.1",cnf=dict(jwk=last.jwk()),constraints=[],
                 sd_hash=digest(parent))
        second=x.h.sd(sub)
        def chain(leaf,signer=last):
            return last.bind(signer.sd(dict(closed,sd_hash=digest(leaf))),aud)
        multi=dict(options,openMandates=[parent,second])
        call(kind,chain(second),multi)
        call(kind,chain(second,x.h),multi,True)
        changed=issuer.sd(sub)
        call(kind,chain(changed),dict(options,openMandates=[parent,changed]),True)
        call(kind,child,options,True)
        call(kind,bound,opts,True)
        call(kind,bound,dict(options,nonce="other"),True)
        call(kind,bound,dict(options,nonce=None),True)
        call(kind,delegated(parent,issuer)[1],options,True)
        call(kind,x.h.bind(x.h.sd(closed),aud),options,True)
        call(kind,x.h.bind(child,"other"),options,True)
        call(kind,x.h.bind(child,aud,exp=NOW-5),options,True)
        call(kind,x.h.bind(child,aud,sd_hash="other"),options,True)
        hidden=opening(valid,["constraints"])
        call(kind,delegated(hidden)[1],dict(options,openMandates=[hidden]),True)
        call(kind,bound,dict(options,openMandates=[opening(valid)]),True)
        for bad in reject:
            # Sign an internally consistent chain for every rejected constraint.
            denied=opening([bad])
            call(kind,delegated(denied)[1],dict(options,openMandates=[denied]),True)
        holder=issuer.sd(dict(closed,cnf=dict(jwk=x.h.jwk())))
        call(kind,x.h.bind(holder,aud),dict(opts,nonce="demo"))
        call(kind,holder,opts,True)
        call(kind,issuer.sd(dict(closed,cnf=dict(jwk=x.h.jwk())),conceal=["cnf"]),opts,True)
        call(kind,issuer.sd(dict(closed,aud="other")),opts,True)
        call(kind,issuer.sd(dict(closed,nbf=NOW+1)),opts,True)
        if kind=="payment":
            past=opening([dict(type="payment.execution_date",not_after="2001-01-01")])
            call(kind,delegated(past,execution_date="2000-01-01")[1],dict(options,openMandates=[past]),True)
    for value,amount in ((dict(total_price=0.29,currency="USD"),29),(dict(total_price=1.002,currency="KWD"),1002),
                         (dict(totals=dict(total=45,currency="JPY")),45),
                         (dict(total_price=100.0,currency="JPY"),100),
                         (dict(totals=dict(total=725.0,currency="USD")),725),
                         (dict(total_price=1.2345,currency="CLF"),12345),
                         (dict(total_price=1.234,currency="IQD"),1234)):
        assert call("read",value)["minor"]==amount
    for bad in (dict(total_price=1,currency="ZZZ"),dict(total_price=0.001,currency="USD"),dict(total_price=0.1,currency="JPY"),{},
                dict(currency="USD",totals=dict(total=5,currency="EUR")),dict(totals=dict(total=-5,currency="USD"))):
        call("read",bad,refuse=True)
    op=x.operation("checkout")
    payload=call("payload",dict(merchant=MERCHANT,items=op["items"],orderId="host"))
    assert payload["totals"]==x.terms["totals"] and payload["order_id"]=="host" and payload["exp"]-payload["iat"]==600
    another=call("payload",dict(merchant=MERCHANT,items=op["items"],orderId="host"))
    assert payload["jti"] and payload["jti"] != another["jti"]
    for bad in (dict(currency="EUR"),dict(items=[]),dict(items=[dict(op["items"][0],quantity=0)])):
        call("payload",{**dict(merchant=MERCHANT,items=op["items"]),**bad},refuse=True)
    other_basket=dict(op,items=[dict(id="other",quantity=1,unit=TOTAL)])
    assert call("engine",other_basket)==dict(result="declined",captures=0)
    assert call("engine",op)==dict(result="paid",captures=1)
    assert call("engine",op)==dict(result="already-paid",captures=0)
    assert call("engine",x.operation("different"))==dict(result="declined",captures=0)
    # A fresh signed checkout and a distinct payment issuer cannot spend an
    # open mandate twice, even if its optional disclosures are reordered.
    client("clear")
    def grant(kind, signer):
        return signer.sd(dict(vct=f"mandate.{kind}.open.1",cnf=dict(jwk=x.h.jwk()),constraints=[]))
    def spend(key, checkout, payment):
        op=x.operation(key)
        ticket=x.shop.jwt(dict(x.terms,jti=key))
        cd=x.h.sd(dict(x.checkout,checkout_jwt=ticket,checkout_hash=digest(ticket),sd_hash=digest(checkout)))
        pd=x.h.sd(dict(x.payment,transaction_id=digest(ticket),sd_hash=digest(payment)))
        op["mandates"]=dict(checkoutJwt=ticket,checkout=x.h.bind(cd,MERCHANT["id"]),
                            payment=x.h.bind(pd,"credential-provider"),
                            openCheckout=[checkout],openPayment=[payment])
        return call("engine",op)
    def reordered(presentation):
        token,*disclosures=presentation.removesuffix("~").split("~")
        return "~".join([token,*reversed(disclosures),""])
    order,charge=grant("checkout",x.m),grant("payment",x.p)
    assert spend("first",order,charge)==dict(result="paid",captures=1)
    fresh_order,fresh_charge=grant("checkout",x.m),grant("payment",x.p)
    assert spend("next",reordered(order),fresh_charge)==dict(result="declined",captures=0)
    # Refusing the reused open mandate unwinds the fresh checkout claim.
    # Every released marker must be durable and uniquely identifiable.
    markers = [client("get", key=key) for key in client("list", key="payments:ap2:")]
    released = [row for row in markers if row.get("status") == "released"]
    assert released and all(row.get("owner") for row in released), (client.name, "release marker")
    assert len({row["owner"] for row in released}) == len(released)
    assert spend("third",fresh_order,reordered(charge))==dict(result="declined",captures=0)
    assert spend("last",fresh_order,fresh_charge)==dict(result="paid",captures=1)
    client("clear")
    return num


def check_consent_expiry(client, sample):
    """A successful claim must never inherit a legacy release deadline."""
    import sqlite3
    from contextlib import closing

    client("open", store="sqlite", namespace="ap2_expiry")
    client("clear")
    key = "payments:ap2:consent:" + sample.hash

    def spend(name):
        return client("ap2", action="engine", value=sample.operation(name), **sample.args)

    # Older release markers expired after one minute. CAS with no new TTL
    # preserves that deadline, so leave the old marker alone until it expires.
    client("set", key=key, value={"status": "released"}, ttlMs=60_000)
    assert spend("legacy") == dict(result="declined", captures=0), client.name
    assert client("get", key=key) == {"status": "released"}
    with closing(sqlite3.connect(client.folder / "test.sqlite3")) as db:
        db.execute("UPDATE ap2_expiry SET expires_at = 1 WHERE key = ?", (key,))
        db.commit()
        assert spend("after-expiry") == dict(result="paid", captures=1), client.name
        assert db.execute("SELECT expires_at FROM ap2_expiry WHERE key = ?", (key,)).fetchone() == (None,)
        assert spend("replay") == dict(result="declined", captures=0), client.name
    client("clear")


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("languages",nargs="*")
    parser.add_argument("--external",action="store_true")
    opts=parser.parse_args()
    samples=[Example(alg) for alg in ALGS]
    with sessions(opts.languages or list(COMMANDS)) as clients:
        for i,c in enumerate(clients):
            c("open",store="memory",namespace="ap2")
            n=sum(check(c,x,clients[(i+1)%len(clients)]) for x in samples)
            check_consent_expiry(c, samples[0])
            print("PASS",c.name,n,"AP2 merchant checks across",*ALGS,flush=True)
        for backend in ["sqlite"]+(["postgres","redis"] if opts.external else []):
            name="ap2_"+secrets.token_hex(6)
            for c in clients:
                c("open",store=backend,namespace=name)
            x=samples[0]
            for i,c in enumerate(clients):
                key="transaction"
                got=c("ap2",action="engine",value=x.operation(key),**x.args)
                assert got==dict(result="already-paid" if i else "paid",captures=0 if i else 1),(c.name,got)
                # Each client must independently refuse a fresh operation.
                # A replay of an existing definitive refusal may say failed.
                alternate=x.operation(key+"-other-"+c.name)
                other=c("ap2",action="engine",value=alternate,**x.args)
                assert other==dict(result="declined",captures=0),(c.name,other)
                replay=c("ap2",action="engine",value=alternate,**x.args)
                assert replay["captures"]==0 and replay["result"] in ("failed","declined"),(c.name,replay)
            clients[0]("clear")
            print("PASS",len(clients),backend,"AP2 consent handoff",flush=True)
