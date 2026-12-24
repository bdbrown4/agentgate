"""Opt-in ACP merchant checkout. The payment engine owns consent, limits and dispatch."""
from __future__ import annotations

import asyncio
from copy import deepcopy
from datetime import datetime
import os
from secrets import token_urlsafe
from typing import Protocol
from urllib.parse import quote
from uuid import uuid4

from starlette.responses import JSONResponse
from .._protocol import strict_json
from ..gateway import AgentGateway, invoke
from ..operations import hash_arguments
from ..state import StateStore
from .engine import PaymentsEngine
from .money import assert_money, money, money_format, now_ms, stamp

ACP_SNAPSHOT="2026-04-17"
ACP_SUPPORTED_VERSIONS=(ACP_SNAPSHOT,"2026-01-16")


class AcpMerchantHost(Protocol):
    """Merchant code owns product prices, shipping, instruments and order records.

    validate_token, fulfillment_options, sign_checkout and get_order are optional.
    Redemption and order creation must safely replay the same session on recovery.
    """
    name:str
    currency:str
    def line_items(self, items:list[dict]): ...
    def totals(self, line_items:list[dict]): ...
    def handlers(self): ...
    def redeem_token(self, payment:dict): ...
    def create_order(self, order:dict): ...


def _line(kind, text, amount):
    return {"type":kind,"display_text":text,"amount":amount}


class SandboxAcpMerchant:
    """Isolated demo merchant. Tokens and orders are process-local, never live credentials."""
    def __init__(self,catalog,*,name="AgentGate Sandbox Merchant",currency="USD",shipping=None,sign_checkout=None,token_secret=None):
        if os.getenv("NODE_ENV")=="production" and not token_secret:
            raise ValueError("The sandbox needs an explicit secret in production")
        self.name,self.currency,self.sign_checkout=name,currency,sign_checkout
        self.catalog,self.shipping=deepcopy(catalog),deepcopy(shipping)
        self._tokens,self._orders={},{}
        self._lock=asyncio.Lock()
        fmt=money_format(currency,2)
        for price in [v["price"] for v in self.catalog.values()]+([shipping] if shipping is not None else []):
            if assert_money(price,allow_zero=True)["format"]!=fmt:
                raise ValueError("Use one currency with two decimal places")

    def line_items(self, items):
        return [dict(i,name=self.catalog[i["id"]]["name"],unit_amount=self.catalog[i["id"]]["price"]["minor"]) for i in items]

    def totals(self,lines):
        subtotal=sum(i["unit_amount"]*i["quantity"] for i in lines)
        shipping=(self.shipping or {}).get("minor",0)
        return dict(currency=self.currency,subtotal=subtotal,shipping=shipping,total=subtotal+shipping)

    def handlers(self):
        return [dict(id="sandbox_token",name="dev.agentgate.sandbox.token",version=ACP_SNAPSHOT,
            spec="https://agentgate.dev/specs/sandbox-token",requires_delegate_payment=False,
            requires_pci_compliance=False,psp="agentgate-sandbox",
            config_schema="https://agentgate.dev/schemas/sandbox-config.json",
            instrument_schemas=["https://agentgate.dev/schemas/sandbox-instrument.json"],config={"mode":"test"})]

    def fulfillment_options(self):
        return [dict(type="digital",id="digital",title="Digital delivery",totals=[_line("fulfillment","Digital delivery",0)])]

    def issue_token(self,principal_id,session_id=None):
        token="spt_sbx_"+token_urlsafe(24)
        self._tokens[token]=(principal_id,session_id)
        return token

    def validate_token(self,payment):
        entry=self._tokens.get(payment["token"])
        if (payment["handlerId"]!="sandbox_token" or not entry or entry[0]!=payment["principalId"]
            or (entry[1] is not None and entry[1]!=payment["session"]["id"])):
            raise ValueError("Invalid sandbox token")

    async def redeem_token(self,payment):
        async with self._lock:
            self.validate_token(payment)
            del self._tokens[payment["token"]]
            return {"reference":"tok_ref_"+token_urlsafe(18)}

    async def create_order(self,order):
        async with self._lock:
            session=order["session"]
            for old in self._orders.values():
                if old["checkout_session_id"]==session["id"]: return deepcopy(old)
            n=len(self._orders)+1
            ident=f"ord_{n}"
            self._orders[ident]=dict(id=ident,checkout_session_id=session["id"],permalink_url=f"https://sandbox.example/orders/{ident}",
                order_number=str(1000+n),status="confirmed",totals=session["totals"],
                line_items=[dict(id=l["id"],title=l.get("name",l["id"]),quantity=dict(ordered=l["quantity"],current=l["quantity"])) for l in session["line_items"]])
            return deepcopy(self._orders[ident])

    def get_order(self,order_id):
        return deepcopy(self._orders.get(order_id))


def _err(status,code,message,param=None):
    obj=dict(type="processing_error" if status>=500 else "invalid_request",code=code,message=message)
    if param: obj["param"]=param
    return JSONResponse(obj,status,headers={"Retry-After":"1"} if code=="idempotency_in_flight" else None)


def _busy():
    return _err(409,"idempotency_in_flight","A request with this Idempotency-Key is currently being processed")


def _body(rec):
    v=dict(rec["session"])
    if rec.get("checkoutJwt"): v["ap2_checkout_jwt"]=rec["checkoutJwt"]
    if rec.get("order"): v["order"]=rec["order"]
    return v


def _total(lines):
    return next(v["amount"] for v in lines if v["type"]=="total")


def _quantity(item):
    if not isinstance(item,dict) or not isinstance(item.get("id"),str) or not item["id"]:
        raise ValueError("Missing line ID")
    n=item.get("quantity")
    if type(n) not in (int,float) or not 1<=n<=1000 or n!=int(n):
        raise ValueError("Expected integer quantity from 1 to 1000")
    return item["id"],int(n)


class AcpSurface:
    """Register only through mount_acp. Use a dedicated state namespace per merchant."""
    def __init__(self, engine:PaymentsEngine,merchant:AcpMerchantHost,store:StateStore,*,method=None,require_ap2=False,
                 now=now_ms,session_ttl_seconds=86400,idempotency_ttl_seconds=86400):
        if require_ap2 and not engine.requires_ap2: raise ValueError("AP2 verification required on the engine")
        if session_ttl_seconds<=0 or idempotency_ttl_seconds<=0: raise ValueError("Invalid checkout retention")
        self.engine,self.merchant,self.store=engine,merchant,store
        self.method,self.now=method,now
        self.ttl,self.retention=session_ttl_seconds,idempotency_ttl_seconds
        self.fmt=money_format(merchant.currency,2)

    async def load(self,ident):
        return await self.store.get("acp:session:"+ident)

    async def save(self,record):
        await self.store.set("acp:session:"+record["session"]["id"],record,self.ttl)

    async def _price(self, items):
        if not isinstance(items,list) or not items: raise ValueError("Missing items")
        wanted=[_quantity(i) for i in items]
        lines=await invoke(self.merchant.line_items,[dict(id=i,quantity=q) for i,q in wanted])
        if sorted(map(_quantity,lines))!=sorted(wanted): raise ValueError("Different basket")
        for line in lines: money(line["unit_amount"],self.fmt)
        totals=await invoke(self.merchant.totals,deepcopy(lines))
        subtotal=sum(l["unit_amount"]*l["quantity"] for l in lines)
        tax,ship,discount=[money(totals.get(k,0),self.fmt)["minor"] for k in ("tax","shipping","discount")]
        amount=assert_money(money(totals["total"],self.fmt))["minor"]
        if (totals["currency"]!=self.merchant.currency or money(subtotal,self.fmt)["minor"]!=totals["subtotal"]
            or subtotal+tax+ship-discount!=amount):
            raise ValueError("Inconsistent totals")
        priced=[]
        for line in lines:
            n=line["unit_amount"]*line["quantity"]
            p=dict(id=line["id"],item={"id":line["id"]},quantity=line["quantity"],unit_amount=line["unit_amount"],
                totals=[_line("items_base_amount","Item(s) total",n),_line("total","Total",n)])
            if "name" in line: p["name"]=line["name"]
            priced.append(p)
        amounts=[_line("items_base_amount","Item(s) total",subtotal)]
        if discount: amounts.append(_line("discount","Discount",-discount))
        amounts.append(_line("subtotal","Subtotal",subtotal-discount))
        if ship: amounts.append(_line("fulfillment","Fulfillment",ship))
        if tax: amounts.append(_line("tax","Tax",tax))
        amounts.append(_line("total","Total",amount))
        return priced,amounts

    async def _quote(self,rec,body,create):
        session=rec["session"]
        try:
            items=body.get("line_items")
            if items is None and not create: items=session["line_items"]
            lines,totals=await self._price(items)
            if not create and (session["line_items"]!=lines or _total(session["totals"])!=_total(totals)):
                rec["revision"]+=1
                rec.pop("order",None)
                session.update(links=[],messages=[dict(type="warning",code="price_change",content_type="plain",
                    content="The total changed: a previous approval or payment attempt no longer applies to these terms.")])
            for k in ("buyer","fulfillment_details"):
                if k in body and (not create or body[k] is not None): session[k]=body[k]
            if not create and isinstance(body.get("selected_fulfillment_options"),list):
                session["selected_fulfillment_options"]=body["selected_fulfillment_options"]
            session.update(line_items=lines,totals=totals,updated_at=stamp(rec["createdAt"] if create else self.now()),
                           status="ready_for_payment" if self.merchant.handlers() else "not_ready_for_payment")
            signer=getattr(self.merchant,"sign_checkout",None)
            rec.pop("checkoutJwt",None)
            if signer:
                terms=dict(id=session["id"],merchant=self.merchant.name,currency=session["currency"],revision=rec["revision"],
                           total=_total(totals),line_items=[dict(id=l["id"],quantity=l["quantity"],unit_amount=l["unit_amount"],
                           subtotal=l["quantity"]*l["unit_amount"]) for l in lines])
                rec["checkoutJwt"]=await invoke(signer,terms)
        except Exception:
            return _err(400,"invalid_checkout","The merchant could not price or sign the requested checkout")
        await self.save(rec)
        return None

    async def _create(self,owner,body):
        if not isinstance(body.get("line_items"),list):
            return _err(400,"missing_line_items","line_items is required","$.line_items")
        ts=self.now()
        session=dict(id="cs_"+str(uuid4()),protocol={"version":ACP_SNAPSHOT},currency=self.merchant.currency,
            fulfillment_options=getattr(self.merchant,"fulfillment_options",lambda:[])(),messages=[],links=[],
            capabilities={"payment":dict(handlers=self.merchant.handlers())},created_at=stamp(ts),expires_at=stamp(ts+self.ttl*1000))
        if body.get("metadata") is not None: session["metadata"]=body["metadata"]
        rec=dict(session=session,principalId=owner,revision=1,createdAt=ts)
        err=await self._quote(rec,body,True)
        return err or rec

    async def _complete(self,gateway,principal,rec,body):
        s=rec["session"]
        if s["status"]=="completed": return rec
        if s["status"]=="canceled": return _err(409,"session_canceled","The checkout was canceled")
        data=body.get("payment_data")
        if not isinstance(data,dict) or any(not isinstance(data.get(k),str) or not data[k] for k in ("handler_id","token")):
            return _err(400,"missing_payment_data","payment_data with handler_id and token is required","$.payment_data")
        handler=next((h for h in self.merchant.handlers() if h["id"]==data["handler_id"]),None)
        if handler is None: return _err(400,"unsupported_handler","Unknown payment handler")
        raw=body.get("mandates")
        mandates=None
        if isinstance(raw,dict) and all(isinstance(raw.get(k),str) for k in ("checkout","payment")):
            if not rec.get("checkoutJwt"): return _err(500,"checkout_not_signed","The merchant has no signed checkout")
            if raw.get("checkout_jwt",rec["checkoutJwt"])!=rec["checkoutJwt"]:
                return _err(400,"checkout_mismatch","The mandates are bound to a different checkout")
            mandates=dict(checkout=raw["checkout"],payment=raw["payment"],checkoutJwt=rec["checkoutJwt"])
            for k,key in (("open_checkout","openCheckout"),("open_payment","openPayment")):
                if isinstance(raw.get(k),list): mandates[key]=raw[k]
        elif self.engine.requires_ap2:
            return _err(400,"ap2_mandate_required","This merchant requires AP2 Checkout and Payment Mandates","$.mandates")
        total=money(_total(s["totals"]),self.fmt)
        def token_input():
            return dict(handlerId=handler["id"],token=data["token"],principalId=principal.id,
                        amount=deepcopy(total),session=deepcopy(s))
        if not rec.get("redemption") and getattr(self.merchant,"validate_token",None):
            try: await invoke(self.merchant.validate_token,token_input())
            except Exception: return _err(400,"invalid_payment_token","The payment token is invalid for this checkout")
        recovering=s["status"]=="complete_in_progress"
        s.update(status="complete_in_progress",updated_at=stamp(self.now()))
        await self.save(rec)

        async def mark(code,content,status="complete_in_progress",**details):
            s.update(status=status,updated_at=stamp(self.now()),messages=[dict(type="error",code=code,content_type="plain",content=content,**details)])
            await self.save(rec)

        try:
            out=await self.engine.pay(principal,action="checkout:complete",merchant=self.merchant.name,
                items=[dict(id=l["id"],quantity=l["quantity"],unit=money(l["unit_amount"],self.fmt)) for l in s["line_items"]],
                total=total,idempotency_key=f'acp:{s["id"]}:r{rec["revision"]}',tool="acp__checkout_complete",
                method=self.method(handler) if self.method else handler["id"],mandates=mandates,
                description=f'ACP checkout {s["id"]} revision {rec["revision"]}')
        except Exception:
            return _err(502,"payment_engine_error","The payment could not be processed")
        if out["result"]=="needs-approval":
            url=out["approvalUrl"]
            s["links"]=[dict(type="approval",url=url)]
            await mark("approval_required",f"A human must approve this payment at {url} - then retry complete with the same Idempotency-Key.",
                       "complete_in_progress" if recovering else "pending_approval",resolution="requires_buyer_review")
            return JSONResponse(_body(rec),202,headers={"Location":url})
        if out["result"]=="needs-reconcile":
            await mark("intervention_required",f'The payment outcome is unknown (operation {out["operationId"]}). It will be reconciled before any new payment; do not pay again.')
            return JSONResponse(dict(_body(rec),operation_id=out["operationId"]),409)
        if out["result"]=="declined":
            await mark("payment_declined",out["note"],"complete_in_progress" if recovering else "ready_for_payment")
            is_ap2=out["note"].startswith("AP2:")
            return _err(400 if is_ap2 else 402,"ap2_mandate_rejected" if is_ap2 else "payment_declined",out["note"])
        if out["result"]=="failed":
            await mark("invalid",out["note"],"ready_for_payment")
            return _err(502,"payment_failed",out["note"])
        op=out["receipt"]["operationId"]
        if not rec.get("redemption"):
            try:
                redemption=await invoke(self.merchant.redeem_token,token_input())
                if not isinstance(redemption.get("reference"),str) or not redemption["reference"]: raise ValueError()
                rec["redemption"]=dict(reference=redemption["reference"])
            except Exception:
                await mark("intervention_required",f"Payment succeeded ({op}) but the payment token could not be redeemed. Retry complete to recover.")
                return _err(500,"redemption_failed","The payment token could not be redeemed")
            await self.save(rec)
        if not rec.get("order"):
            try:
                order=await invoke(self.merchant.create_order,dict(session=deepcopy(s),payment=dict(reference=rec["redemption"]["reference"],operationId=op)))
                if not order.get("id"): raise ValueError()
                rec["order"]=order
            except Exception:
                await mark("intervention_required",f"Payment succeeded ({op}) but the order could not be created. Recover with the same Idempotency-Key.")
                return _err(500,"order_failed","The order could not be created")
        s.update(status="completed",messages=[],links=[],updated_at=stamp(self.now()))
        await self.save(rec)
        await gateway.emit("tool_call",tool="acp__checkout_complete",agent=principal.name,ok=True)
        return rec

    async def _change(self,gateway,principal,action,rec,body):
        s=rec["session"]
        if s["status"] not in ("completed","canceled") and self.now()>round(datetime.fromisoformat(s["expires_at"]).timestamp()*1000):
            s["status"]="expired"
            await self.save(rec)
            return _err(409,"session_expired",f"Checkout session '{s['id']}' expired")
        if action=="complete": return await self._complete(gateway,principal,rec,body)
        if s["status"]=="complete_in_progress":
            return _err(409,"payment_in_progress","A payment is in progress or awaiting reconciliation")
        if action=="cancel":
            if s["status"]=="completed":
                return _err(409,"session_completed","The checkout already completed; a refund is a separate operation")
            if s["status"]!="canceled":
                s.update(status="canceled",updated_at=stamp(self.now()))
                await self.save(rec)
            return rec
        if s["status"] in ("completed","canceled"):
            return _err(409,"session_closed","The checkout is closed")
        err=await self._quote(rec,body,False)
        return err or rec

    async def _owned(self,uid,ident):
        rec=await self.load(ident)
        return rec if rec and rec["principalId"]==uid else None

    async def handle(self,gateway,req,principal,prefix):
        version=req.headers.get("api-version")
        if not version: return _err(400,"api_version_required","API-Version header is required")
        if version not in ACP_SUPPORTED_VERSIONS: return _err(400,"unsupported_api_version","Unsupported API-Version")
        raw=req.scope.get("raw_path",b"")
        from urllib.parse import unquote
        try: unquote(raw.decode("ascii"),errors="strict")
        except UnicodeError: return _err(400,"invalid_session_id","Malformed session id")
        if b"%2f" in raw.lower(): return _err(400,"invalid_session_id","Malformed session id")
        route=req.scope["path"][len(gateway.path(prefix)):].lstrip("/")
        ident,sep,suffix=route.partition("/")
        action=suffix if sep else "update" if ident else "create"
        if req.method=="GET":
            if not ident or sep: return _err(400,"invalid_session_id","A single checkout session id is required")
            action="get"
        elif sep and suffix not in ("cancel","complete"): return _err(404,"unknown_endpoint","Unknown checkout session endpoint")
        if req.method=="POST":
            idem=req.headers.get("idempotency-key","").strip()
            if not idem: return _err(400,"idempotency_key_required","Idempotency-Key header is required")
            if len(idem)>255: return _err(400,"idempotency_key_invalid","Idempotency-Key is longer than 255 characters")
            try:
                body=strict_json(await req.body())
                if not isinstance(body,dict): raise ValueError()
            except (ValueError,RecursionError):
                return _err(400,"invalid_json","Expected a JSON body")
        if "payments:pay" not in principal.scopes and (action=="complete" or "payments:read" not in principal.scopes):
            return _err(403,"insufficient_scope","This payment scope is required")
        uid=principal.id
        missing=_err(404,"checkout_session_not_found",f"No checkout session '{ident}'")
        if action=="get":
            rec=await self._owned(uid,ident)
            return JSONResponse(_body(rec)) if rec else missing
        key="acp:v2:idem:"+hash_arguments([uid,action,ident])+":"+quote(idem,safe="~()*!.'-_")
        digest=hash_arguments(body)
        def replay(saved):
            if not saved or saved.get("processing"): return _busy()
            if saved.get("requestHash")!=digest:
                return _err(422,"idempotency_conflict","Idempotency-Key has already been used with a different request body")
            return JSONResponse(saved["body"],saved["status"],headers={**saved["headers"],"Idempotent-Replayed":"true"})
        prior=await self.store.get(key)
        if prior: return replay(prior)
        if await self.store.incr(key+":claim",self.retention)!=1: return replay(await self.store.get(key))
        prior=await self.store.get(key)
        if prior: return replay(prior)
        marker=dict(processing=True,requestHash=digest,at=self.now(),owner=str(uuid4()))
        await self.store.set(key,marker,self.retention)
        lock="acp:mutation:"+ident
        lease=dict(active=True,owner=str(uuid4()))
        claimed=False
        try:
            if action=="create": result=await self._create(uid,body)
            else:
                if not await self._owned(uid,ident): return missing
                old=await self.store.get(lock)
                if old is None: claimed=await self.store.add(lock,lease,self.ttl)
                elif old.get("active") is False: claimed=await self.store.compare_and_set(lock,old,lease,self.ttl)
                if not claimed: return _err(409,"payment_in_progress","Another operation on this checkout is in progress")
                rec=await self._owned(uid,ident)
                if not rec: return missing
                result=await self._change(gateway,principal,action,rec,body)
            headers={}
            if isinstance(result,JSONResponse):
                import json
                if result.status_code!=409: return result
                content=json.loads(result.body)
                if content.get("code")!="session_expired": return result
                status=409
            else:
                status=201 if action=="create" else 200
                content=_body(result)
                if status==201:
                    headers={"Idempotency-Key":idem}
                    if req.headers.get("request-id"): headers["Request-Id"]=req.headers["request-id"]
            row=dict(requestHash=digest,status=status,body=content,headers=headers,createdAt=self.now())
            if action!="create": row["revision"]=rec["revision"]
            await self.store.set(key,row,self.retention)
            return JSONResponse(content,status,headers=headers)
        finally:
            if claimed: await self.store.compare_and_set(lock,lease,dict(lease,active=False),1)
            if await self.store.get(key)==marker:
                await self.store.delete(key)
                await self.store.delete(key+":claim")


def mount_acp(gateway:AgentGateway,*,engine:PaymentsEngine,merchant:AcpMerchantHost,store:StateStore,prefix="/checkout_sessions",**options):
    """Mount create/get/update/cancel/complete on the native HTTP gateway."""
    surface=AcpSurface(engine,merchant,store,**options)
    async def handler(req,principal):
        return await surface.handle(gateway,req,principal,prefix)
    for verb,path in (("POST",prefix),("POST",prefix+"/*"),("GET",prefix+"/*")):
        gateway.route(verb,path,authenticated=True)(handler)
    return surface
