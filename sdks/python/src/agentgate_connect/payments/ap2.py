"""AP2 v0.2 merchant verification and signed receipts with PyJWT.

No network lookups. Keys, issuer policy, time and any credential-provider
decision come from the application, never from a mandate header or URL.
"""
from __future__ import annotations
from base64 import urlsafe_b64decode,urlsafe_b64encode
from collections import Counter
from copy import deepcopy
from datetime import datetime,timezone
import hashlib
import re
from typing import Protocol
import jwt

from .._protocol import strict_json
from .money import Money,assert_money,money,money_format,now_ms,parse_money

AP2_VERSIONS=dict(checkoutClosed="mandate.checkout.1",checkoutOpen="mandate.checkout.open.1",
                  paymentClosed="mandate.payment.1",paymentOpen="mandate.payment.open.1")
AP2_HASH_ALG="sha-256"


class Ap2Error(ValueError):
    """Verifier refusal with a machine-readable error code."""
    def __init__(self,code,reason):
        super().__init__(reason)
        self.code=code


class MandateVerifier(Protocol):
    """Optional provider consulted only after local mandate verification."""
    name:str
    modes:tuple[str,...]
    async def verify_payment_mandate(self,*,mandate:dict,checkout_hash:str,payee:dict,amount:Money): ...


def _expect(ok,reason="Invalid credential",code="invalid_credential"):
    if not ok: raise Ap2Error(code,reason)


def _amount(ok,reason="Mismatched terms"):
    _expect(ok,reason,"mismatched_terms")


def _b64(raw):
    return urlsafe_b64encode(raw).decode().rstrip("=")


def _decode(v):
    _expect(isinstance(v,str) and re.fullmatch(r"[A-Za-z0-9_-]+",v))
    raw=urlsafe_b64decode(v+"="*(-len(v)%4))
    _expect(_b64(raw)==v)
    return raw


def _hash(text):
    return _b64(hashlib.sha256(text.encode()).digest())


def _alg(jwk,operation):
    if not isinstance(jwk,dict): return None
    kind=jwk.get("kty")
    alg={("EC","P-256"):"ES256",("OKP","Ed25519"):"EdDSA"}.get((kind,jwk.get("crv"))) if kind!="RSA" else "RS256"
    ops=jwk.get("key_ops",[operation])
    if jwk.get("use","sig")=="sig" and alg==jwk.get("alg",alg) and isinstance(ops,list) and operation in ops: return alg
    return None


def _number(n):
    return type(n) in (int,float)


def _valid_time(claims,clock,skew,expire):
    _expect(all(_number(claims[k]) for k in ("iat","exp","nbf") if k in claims),"Invalid token time")
    _expect(not expire or "exp" in claims,"Expiration is required")
    _expect("exp" not in claims or claims["exp"]+skew>=clock,"Expired mandate","expired")
    _expect(all(claims.get(k,clock)<=clock+skew for k in ("iat","nbf")),"Not yet valid")


def _checked_jws(compact,keys,clock,skew,expiry=True,binding=False):
    _expect(isinstance(compact,str) and len(compact)<=1048576)
    parts=compact.split(".")
    _expect(len(parts)==3)
    header,payload,_sig=map(_decode,parts)
    header=strict_json(header)
    payload=strict_json(payload)
    _expect(isinstance(header,dict) and isinstance(payload,dict) and "crit" not in header and header.get("b64",True) is True)
    if binding: _expect(header.get("typ")=="kb+jwt","Expected key-binding proof")
    if "kid" in header: _expect(isinstance(header["kid"],str) and header["kid"])
    for key in keys:
        alg=_alg(key,"verify")
        if not alg or alg!=header.get("alg") or (key.get("kid") and header.get("kid") and header["kid"]!=key["kid"]): continue
        try:
            pub=jwt.PyJWK.from_dict(key,algorithm=alg).key
            if hasattr(pub,"public_key"): pub=pub.public_key()
            jwt.api_jws.decode_complete(compact,pub,algorithms=[alg])
        except (ValueError,KeyError,TypeError,jwt.PyJWTError):
            continue
        _valid_time(payload,clock,skew,expiry)
        return payload
    raise Ap2Error("invalid_credential","No trusted key verifies this signature")


def _expand(payload,disclosures):
    _expect(payload.get("_sd_alg","sha-256")==AP2_HASH_ALG)
    seen,used=set(),{}
    for encoded in disclosures:
        digest=_hash(encoded)
        _expect(digest not in used)
        triple=strict_json(_decode(encoded))
        _expect(isinstance(triple,list) and len(triple) in (2,3) and isinstance(triple[0],str))
        used[digest]=triple
    undisclosed=False

    def take(slot,n):
        nonlocal undisclosed
        _expect(isinstance(slot,str) and re.fullmatch(r"[A-Za-z0-9_-]{43}",slot) and slot not in seen)
        seen.add(slot)
        item=used.pop(slot,None)
        if item is None: undisclosed=True
        else: _expect(len(item)==n)
        return item

    def expand(obj,depth):
        _expect(depth<=48)
        if isinstance(obj,list):
            out=[]
            for x in obj:
                if isinstance(x,dict) and "..." in x:
                    _expect(len(x)==1)
                    if d:=take(x["..."],2): out.append(expand(d[1],depth+1))
                else: out.append(expand(x,depth+1))
            return out
        if not isinstance(obj,dict): return obj
        _expect("..." not in obj and (depth==0 or "_sd_alg" not in obj))
        output={k:expand(v,depth+1) for k,v in obj.items() if k not in ("_sd","_sd_alg")}
        _expect(isinstance(obj.get("_sd",[]),list))
        for slot in obj.get("_sd",[]):
            if d:=take(slot,3):
                key=d[1]
                _expect(isinstance(key,str) and key not in output and key not in ("_sd","_sd_alg","...","__proto__"))
                output[key]=expand(d[2],depth+1)
        return output

    claims=expand(payload,0)
    _expect(not used,"Unexpected disclosure")
    return claims,undisclosed


def _presentation(text,keys,clock,skew):
    _expect(isinstance(text,str) and len(text)<=1048576)
    parts=text.split("~")
    _expect(2<=len(parts)<=258 and all(parts[:-1]))
    token=parts[0]
    signature=parts[-1]
    _expect(not signature or signature.count(".")==2)
    payload=_checked_jws(token,keys,clock,skew)
    claims,missing=_expand(payload,parts[1:-1])
    return claims,missing,signature,_hash("~".join(parts[:-1])+"~")


def _format(code):
    upper=code.upper()
    return money_format(upper,0 if upper in ("JPY","KRW","VND","CLP","ISK") else
                        3 if upper in ("BHD","KWD","JOD","OMR","TND") else 2)


def read_checkout_total(checkout):
    """Read integer totals or an exactly representable major-unit total_price."""
    totals=checkout.get("totals")
    if isinstance(totals,dict) and "total" in totals and isinstance(totals.get("currency"),str):
        code=totals["currency"]
        _amount(checkout.get("currency",code)==code)
        return assert_money(money(totals["total"],_format(code)))
    major=checkout.get("total_price")
    _amount(_number(major) and isinstance(checkout.get("currency"),str))
    return assert_money(parse_money(str(int(major) if int(major)==major else major),_format(checkout["currency"])))


def _basket(lines):
    _amount(isinstance(lines,list) and lines,"Missing checkout line items")
    counts=Counter()
    for i in lines:
        _amount(isinstance(i,dict) and isinstance(i.get("id"),str) and i["id"] and
                type(i.get("quantity")) is int and 0<i["quantity"]<=9007199254740991,"Invalid line items")
        counts[(i["id"],i["quantity"])]+=1
    return counts


def checkout_payload(merchant,items,*,order_id=None,currency=None,now=now_ms):
    """Produce the unsigned checkout claims. Sign them in the merchant's key store."""
    _basket(items)
    code=currency if currency is not None else items[0]["unit"]["format"]["code"]
    fmt=_format(code)
    _amount(code==fmt["code"])
    total=0
    lines=[]
    for i in items:
        price=assert_money(i["unit"],allow_zero=True)
        _amount(price["format"]==fmt)
        total+=price["minor"]*i["quantity"]
        lines.append(dict(id=i["id"],quantity=i["quantity"],product=dict(id=i["id"],title=i.get("title",i["id"]))))
    assert_money(money(total,fmt))
    ts=now()//1000
    out=dict(merchant=merchant,line_items=lines,totals=dict(currency=code,total=total),currency=code,iat=ts,exp=ts+600)
    if order_id is not None: out["order_id"]=order_id
    return out


def _same(a,b):
    return isinstance(a,dict) and isinstance(b,dict) and (a["id"]==b.get("id") if "id" in a else
        isinstance(a.get("name"),str) and a["name"]==b.get("name"))


def _time(v):
    if not isinstance(v,str) or not re.fullmatch(r"\d{4}-\d\d-\d\d(?:T\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d))?",v):
        raise Ap2Error("unresolved_constraint","Invalid execution date")
    d=datetime.fromisoformat(v)
    return int((d if d.tzinfo else d.replace(tzinfo=timezone.utc)).timestamp()*1000)


def _check_constraints(kind,entries,claims,checkout_hash,now):
    def check(ok):
        _expect(ok,"Unresolved mandate constraint","unresolved_constraint")
    for item in entries:
        check(isinstance(item,dict))
        match item.get("type"):
            case "payment.amount_range":
                if kind=="checkout":
                    total=read_checkout_total(claims)
                    amount,code=total["minor"],total["format"]["code"]
                else:
                    amount,code=claims["payment_amount"]["amount"],claims["payment_amount"]["currency"]
                check(item.get("currency")==code and ("min" in item or "max" in item))
                check(all(type(item[k]) is int and 0<=item[k]<=9007199254740991 for k in ("min","max") if k in item))
                check(item.get("min",0)<=amount<=item.get("max",9007199254740991))
            case "payment.allowed_payees"|"checkout.allowed_merchants":
                target="payee" if item["type"].startswith("payment.") else "merchant"
                check(isinstance(item.get("allowed"),list) and any(_same(c,claims.get(target)) for c in item["allowed"]))
            case "payment.reference": check(item.get("conditional_transaction_id")==checkout_hash)
            case "payment.execution_date":
                event=_time(claims["execution_date"]) if "execution_date" in claims else now
                check("not_before" in item or "not_after" in item)
                if "not_before" in item: check(event>=_time(item["not_before"]))
                if "not_after" in item: check(event<=_time(item["not_after"]))
            case "checkout.line_items":
                pool=Counter()
                check(isinstance(item.get("items"),list) and item["items"])
                for line in claims["line_items"]:
                    n=line.get("quantity",1)
                    check(line.get("id") and type(n) is int and n>0)
                    pool[line["id"]]+=n
                for req in item["items"]:
                    need=req.get("quantity",1)
                    check(type(need) is int and need>0 and isinstance(req.get("acceptable_items"),list))
                    for candidate in req["acceptable_items"]:
                        key=candidate["id"]
                        check(isinstance(key,str) and key)
                        n=min(pool[key],need)
                        pool[key]-=n
                        need-=n
                        if not need: break
                    check(need==0)
            case _: check(False)


class Ap2Verifier:
    """Merchant-role verifier for linked checkout and payment presentations.

    Configure local issuer keys and a private receipt key explicitly. Supplying a
    provider adds a separate policy decision after the signature and terms checks.
    """
    def __init__(self,merchant,trusted_checkout_keys,*,trusted_payment_keys=None,receipt_key=None,
                 receipt_issuer=None,credential_provider=None,now=now_ms,clock_skew_seconds=60):
        _expect(isinstance(merchant.get("id"),str) and merchant["id"] and clock_skew_seconds>=0)
        self.merchant=deepcopy(merchant)
        self._keys=deepcopy({"checkout":trusted_checkout_keys,"payment":trusted_checkout_keys if trusted_payment_keys is None else trusted_payment_keys})
        self._receipt=deepcopy(receipt_key)
        self._issuer=receipt_issuer or merchant["id"]
        self.provider=credential_provider
        self.now,self.skew=now,clock_skew_seconds

    def _evidence(self,kind,text,open_mandates,nonce):
        current=self.now()//1000
        args=(current,self.skew)
        keys=self._keys[kind]
        chain,limits=[],[]
        if open_mandates is not None: _expect(isinstance(open_mandates,(list,tuple)))
        for signed in open_mandates or ():
            data,missing,_,_digest=_presentation(signed,keys,*args)
            _expect(data.get("vct")==AP2_VERSIONS[kind+"Open"],"Wrong mandate type","invalid_mandate")
            _expect(not missing and isinstance(data.get("constraints",[]),list),"Missing constraints","unresolved_constraint")
            pub=data.get("cnf",{}).get("jwk")
            _expect(_alg(pub,"verify"))
            chain.append(pub)
            limits.extend(data.get("constraints",[]))
        claims,_,binding,digest=_presentation(text,[*keys,*chain],*args)
        _expect(claims.get("vct")==AP2_VERSIONS[kind+"Closed"],"Wrong mandate type","invalid_mandate")
        if not binding:
            _expect(not chain and "cnf" not in claims and nonce is None,"Key binding required")
            _expect("aud" not in claims,"Open mandate required","unsupported_mode")
        else:
            holder=chain[-1] if chain else claims.get("cnf",{}).get("jwk")
            proof=_checked_jws(binding,[holder],*args,binding=True)
            _expect(proof.get("sd_hash")==digest and "iat" in proof)
            _expect(proof.get("aud")==("credential-provider" if kind=="payment" else self.merchant["id"]))
            _expect(isinstance(proof.get("nonce"),str) and proof["nonce"] and (nonce is None or proof["nonce"]==nonce))
        return claims,limits,"delegated" if chain else "direct",digest

    async def verify_checkout_mandate(self,presentation,*,checkout_jwt,expected,open_mandates=None,nonce=None):
        """Bind a presentation to the exact signed checkout and the merchant's current view."""
        try:
            claims,limits,mode,digest=self._evidence("checkout",presentation,open_mandates,nonce)
            identifier=_hash(checkout_jwt)
            _amount(claims.get("checkout_jwt")==checkout_jwt and claims.get("checkout_hash")==identifier)
            doc=_checked_jws(checkout_jwt,self._keys["checkout"],self.now()//1000,self.skew)
            _amount(_same(doc.get("merchant"),self.merchant) and expected["merchantId"]==self.merchant["id"])
            _amount(read_checkout_total(doc)==assert_money(expected["total"]))
            if "revision" in expected:
                _amount(doc.get("revision") is not None and str(doc["revision"])==expected["revision"])
            if "lineItems" in expected: _amount(_basket(doc.get("line_items"))==_basket(expected["lineItems"]))
            _check_constraints("checkout",limits,doc,identifier,self.now())
            receipt=dict(status="Success",reference=digest)
            if isinstance(doc.get("order_id"),str): receipt["order_id"]=doc["order_id"]
            return dict(checkoutJwt=checkout_jwt,checkoutHash=identifier,checkout=doc,mode=mode,
                        receipt=self.issue_receipt("checkout",receipt))
        except Ap2Error: raise
        except Exception as exc: raise Ap2Error("invalid_credential","Invalid checkout mandate") from exc

    async def verify_payment_mandate(self,presentation,*,checkout_hash,payee,amount,open_mandates=None,nonce=None):
        """Check payment consent against the authenticated checkout hash and exact amount."""
        try:
            total=assert_money(amount)
            code=total["format"]["code"]
            _amount(_same(payee,self.merchant) and total["format"]==_format(code) and checkout_hash)
            claims,limits,mode,digest=self._evidence("payment",presentation,open_mandates,nonce)
            _amount(claims.get("transaction_id")==checkout_hash and _same(claims.get("payee"),payee))
            stated=claims["payment_amount"]
            _amount(_number(stated.get("amount")) and stated["amount"]==total["minor"] and stated["currency"]==code)
            _check_constraints("payment",limits,claims,checkout_hash,self.now())
            authority,reference="local-crypto",digest
            if self.provider:
                _expect(mode in self.provider.modes,"Mode unavailable","unsupported_mode")
                result=await self.provider.verify_payment_mandate(mandate=deepcopy(claims),checkout_hash=checkout_hash,
                    payee=deepcopy(payee),amount=deepcopy(total))
                _expect(result.get("ok") is True and isinstance(result.get("reference"),str) and result["reference"],
                        "Provider refused payment mandate","invalid_mandate")
                authority,reference=self.provider.name,result["reference"]
            receipt=self.issue_receipt("payment",dict(status="Success",reference=digest,payment_id=reference))
            return dict(checkoutHash=checkout_hash,payee=payee,amount=total,mode=mode,verifiedBy=authority,reference=reference,receipt=receipt)
        except Ap2Error: raise
        except Exception as exc: raise Ap2Error("invalid_credential","Invalid payment mandate") from exc

    async def verify_pair(self,mandates,total,items):
        view=dict(merchantId=self.merchant["id"],total=total,lineItems=items)
        checkout=await self.verify_checkout_mandate(mandates.get("checkout"),checkout_jwt=mandates.get("checkoutJwt"),
            expected=view,open_mandates=mandates.get("openCheckout"))
        payment=await self.verify_payment_mandate(mandates.get("payment"),checkout_hash=checkout["checkoutHash"],
            payee=self.merchant,amount=total,open_mandates=mandates.get("openPayment"))
        return dict(checkoutReceipt=checkout["receipt"],paymentReceipt=payment["receipt"],checkoutHash=checkout["checkoutHash"])

    def _check_fields(self,kind,claims,mandate_hash=None):
        _expect(kind in ("payment","checkout") and claims.get("status") in ("Success","Error") and
                isinstance(claims.get("reference"),str) and claims["reference"] and
                (mandate_hash is None or claims["reference"]==mandate_hash) and
                ((isinstance(claims.get("payment_id"),str) and claims["payment_id"]) if kind=="payment" else "payment_id" not in claims),
                "Invalid receipt fields","invalid_receipt")

    def issue_receipt(self,kind,claims):
        """Sign a merchant receipt with the configured asymmetric key."""
        self._check_fields(kind,claims)
        alg=_alg(self._receipt,"sign")
        _expect(alg,"Missing signing key","invalid_receipt")
        try:
            payload={k:claims[k] for k in ("status","reference","payment_id","order_id","error","error_description","psp_confirmation_id") if k in claims}
            payload.update(iss=self._issuer,iat=self.now()//1000)
            key=jwt.PyJWK.from_dict(self._receipt,algorithm=alg).key
            headers={"kid":self._receipt["kid"]} if self._receipt.get("kid") else {}
            return jwt.encode(payload,key,algorithm=alg,headers=headers)
        except Exception as exc: raise Ap2Error("invalid_receipt","Receipt signing failed") from exc

    def verify_receipt(self,receipt,*,keys,kind,mandate_hash=None):
        try:
            claims=_checked_jws(receipt,keys,self.now()//1000,self.skew,False)
            _expect(claims.get("iss")==self._issuer and "iat" in claims,"Invalid receipt issuer","invalid_receipt")
            self._check_fields(kind,claims,mandate_hash)
            return claims
        except Ap2Error: raise
        except Exception as exc: raise Ap2Error("invalid_receipt","Invalid receipt") from exc
