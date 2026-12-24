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

MERCHANT = {"id": "demo", "name": "Demo shop"}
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


class Example:
    def __init__(self,alg):
        self.m=Issuer(alg,"checkout")
        self.p=Issuer(ALGS[(ALGS.index(alg)+1)%3],"payment")
        self.h=Issuer("ES256","holder")
        self.r=Issuer(alg,"receipt")
        self.args=dict(merchant=MERCHANT,checkoutKeys=[self.m.jwk()],paymentKeys=[self.p.jwk()],
                       receiptKey=self.r.jwk(True),receiptDer=self.r.der(),clock=NOW*1000)
        self.terms=dict(LIVE,merchant=MERCHANT,currency="USD",revision=3,line_items=LINES,order_id="o_1",
                        totals=dict(total=725,currency="USD"))
        self.token=self.m.jwt(self.terms)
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

    for kind,issuer,closed,opts,aud in (
        ("checkout",x.m,x.checkout,x.co,MERCHANT["id"]),
        ("payment",x.p,x.payment,x.po,"credential-provider"),
    ):
        def opening(constraints,conceal=()):
            return issuer.sd(dict(vct=f"mandate.{kind}.open.1",cnf=dict(jwk=x.h.jwk()),constraints=constraints),conceal=conceal)
        valid=[dict(type="payment.amount_range",currency="USD",min=725,max=725),
               dict(type="payment.reference",conditional_transaction_id=x.hash),
               dict(type="payment.execution_date",not_before="2000-01-01",not_after="2099-01-01T00:00:00Z")]
        reject=[dict(valid[0],max=700),dict(valid[0],min=730),dict(valid[0],max="900"),
                dict(valid[0],currency="JPY"),dict(valid[1],conditional_transaction_id="other"),
                dict(valid[2],not_after="2001-01-01"),dict(valid[2],not_before="not-a-date"),dict(type="unsupported")]
        allow="checkout.allowed_merchants" if kind=="checkout" else "payment.allowed_payees"
        valid.append(dict(type=allow,allowed=[MERCHANT]))
        reject.append(dict(type=allow,allowed=[dict(id="other")]))
        if kind=="checkout":
            req=dict(quantity=2,acceptable_items=[dict(id="tea")])
            valid.append(dict(type="checkout.line_items",items=[req]))
            reject.extend([dict(type="checkout.line_items",items=[req,req]),dict(type="checkout.line_items",items=[])])
        options=dict(opts,openMandates=[opening(valid)],nonce="demo")
        child=x.h.sd(closed)
        bound=x.h.bind(child,aud)
        d=call(kind,bound,options)
        assert d["mode"]=="delegated"
        receipt(d["receipt"],kind,digest(child))
        call(kind,child,options,True)
        call(kind,bound,opts,True)
        call(kind,bound,dict(options,nonce="other"),True)
        call(kind,x.h.bind(child,"other"),options,True)
        call(kind,x.h.bind(child,aud,exp=NOW-5),options,True)
        call(kind,x.h.bind(child,aud,sd_hash="other"),options,True)
        call(kind,bound,dict(options,openMandates=[opening(valid,["constraints"])]),True)
        for bad in reject:
            call(kind,bound,dict(options,openMandates=[opening([bad])]),True)
        holder=issuer.sd(dict(closed,cnf=dict(jwk=x.h.jwk())))
        call(kind,x.h.bind(holder,aud),dict(opts,nonce="demo"))
        call(kind,holder,opts,True)
    for value,amount in ((dict(total_price=0.29,currency="USD"),29),(dict(total_price=1.002,currency="KWD"),1002),
                         (dict(totals=dict(total=45,currency="JPY")),45)):
        assert call("read",value)["minor"]==amount
    for bad in (dict(total_price=0.001,currency="USD"),dict(total_price=0.1,currency="JPY"),{},
                dict(currency="USD",totals=dict(total=5,currency="EUR")),dict(totals=dict(total=-5,currency="USD"))):
        call("read",bad,refuse=True)
    op=x.operation("checkout")
    payload=call("payload",dict(merchant=MERCHANT,items=op["items"],orderId="host"))
    assert payload["totals"]==x.terms["totals"] and payload["order_id"]=="host" and payload["exp"]-payload["iat"]==600
    for bad in (dict(currency="EUR"),dict(items=[]),dict(items=[dict(op["items"][0],quantity=0)])):
        call("payload",{**dict(merchant=MERCHANT,items=op["items"]),**bad},refuse=True)
    other_basket=dict(op,items=[dict(id="other",quantity=1,unit=TOTAL)])
    assert call("engine",other_basket)==dict(result="declined",captures=0)
    assert call("engine",op)==dict(result="paid",captures=1)
    assert call("engine",op)==dict(result="already-paid",captures=0)
    assert call("engine",x.operation("different"))==dict(result="declined",captures=0)
    client("clear")
    return num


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
                assert c("ap2",action="engine",value=x.operation(key+"-other"),**x.args)==dict(result="declined",captures=0)
            clients[0]("clear")
            print("PASS",len(clients),backend,"AP2 consent handoff",flush=True)
