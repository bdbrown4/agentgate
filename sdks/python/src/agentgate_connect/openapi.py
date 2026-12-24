"""Import a reviewed OpenAPI 3 document into the local MCP tool registry."""
from __future__ import annotations

from dataclasses import dataclass
import inspect
import re
from typing import Any, Callable, Iterable
from urllib.parse import quote, quote_plus, unquote, urlsplit

import httpx

from .baseline import _number
from .guides import clean_metadata
from .schema import dumps, _is_number

_METHODS = ("get", "post", "put", "patch", "delete")
_SENSITIVE = {"authorization", "proxy-authorization", "cookie", "set-cookie"}


@dataclass(frozen=True)
class OpenApiOperation:
    method: str
    path: str
    operation_id: str | None


@dataclass(frozen=True)
class ImportedTool:
    """An unmounted tool. The gateway validates access when register is called."""
    descriptor: dict
    handler: Callable

    def register(self, gateway):
        cfg = dict(self.descriptor)
        for field, target in [("inputSchema","input_schema"),("outputSchema","output_schema"),
                              ("requiresApproval","requires_approval"),("timeoutMs","timeout_ms")]:
            if field in cfg:
                cfg[target] = cfg.pop(field)
        gateway.tool(**cfg)(self.handler)
        return gateway


def _inline(value, root):
    left = 100_000

    def walk(v, stack, depth):
        nonlocal left
        left -= 1
        if depth > 64 or left < 0:
            raise ValueError("OpenAPI reference expansion exceeds the import limit")
        if isinstance(v, list):
            return [walk(item, stack, depth+1) for item in v]
        if not isinstance(v, dict):
            return v
        ref = v.get("$ref")
        if isinstance(ref, str) and ref.startswith("#/"):
            if ref in stack:
                return {}
            item = root
            for raw in ref[2:].split("/"):
                key = raw.replace("~1","/").replace("~0","~")
                if isinstance(item, list) and re.fullmatch("[0-9]{1,9}", key) and int(key)<len(item):
                    item=item[int(key)]
                elif isinstance(item,dict) and key in item:
                    item = item[key]
                else:
                    return dict(v)
            if not isinstance(item,dict):
                raise ValueError("Unsupported parameter reference")
            return walk({**item, **{k:x for k,x in v.items() if k!="$ref"}}, (*stack,ref), depth+1)
        return {k:walk(item,stack,depth+1) for k,item in v.items()}

    return walk(value, (), 0)


def _normalize(schema, legacy):
    if not isinstance(schema, dict):
        return schema
    result = schema.copy()
    for field, limit in [("title",256),("description",2048)]:
        if isinstance(schema.get(field),str):
            result[field] = clean_metadata(schema[field],limit)
        else:
            result.pop(field,None)
    if legacy:
        if result.pop("nullable",None) is True and isinstance(schema.get("type"), str) and schema["type"]!="null":
            result["type"] = [schema["type"],"null"]
        for key in ("minimum","maximum"):
            exclusive = "exclusive"+key.capitalize()
            if result.get(exclusive) is False:
                del result[exclusive]
            elif result.get(exclusive) is True:
                if not _is_number(result.get(key)):
                    raise ValueError("OpenAPI 3.0 exclusive bounds require a numeric limit")
                result[exclusive] = result.pop(key)
    if isinstance(schema.get("properties"),dict):
        result["properties"] = {k:_normalize(v,legacy) for k,v in schema["properties"].items()}
    for key in ("items","additionalProperties","not"):
        if key in schema:
            result[key]=_normalize(schema[key],legacy)
    for key in ("allOf","anyOf","oneOf"):
        if isinstance(schema.get(key),list):
            result[key]=[_normalize(val,legacy) for val in schema[key]]
    return result


def _kind(schema, kind):
    t = schema.get("type") if isinstance(schema,dict) else None
    return t == kind or isinstance(t,list) and kind in t


def _check(p):
    query = p.get("in")=="query"
    schema=p.get("schema")
    if ("content" in p or ("style" in p and p["style"]!=("form" if query else "simple"))
            or not isinstance(p.get("explode",True),bool) or p.get("allowReserved",False) is not False
            or _kind(schema,"object") or (_kind(schema,"array") and
                (not query or not p.get("explode",True) or _kind(schema.get("items"),"array")
                 or _kind(schema.get("items"),"object")))):
        raise ValueError("Use scalar parameters or exploded form query arrays")


def _parts(path):
    if re.search("%(?![a-fA-F0-9]{2})",path):
        raise ValueError("Invalid path encoding")
    return [unquote(s,errors="strict").lower() for s in path.split("/") if s]


def _match(pattern, s):
    if "{" not in pattern:
        return s == pattern
    return s.startswith(pattern.partition("{")[0]) and s.endswith(pattern.rpartition("}")[2])


def _string(v):
    if isinstance(v,str):
        return v
    if isinstance(v,bool):
        return str(v).lower()
    if _is_number(v):
        return _number(v)
    raise ValueError("Unsupported parameter value")


def _form(v):
    return quote_plus(v,safe="*").replace("~","%7E")


def _request(operation, parameters, args, routes):
    path, query, headers = operation.path, [], {}
    for p in parameters:
        key, loc = p["name"], p.get("in")
        value = args.get(key)
        if value is None:
            continue
        if loc == "query" and isinstance(value,list) and p.get("explode",True):
            query.extend(_form(key)+"="+_form(_string(v)) for v in value)
            continue
        s = _string(value)
        if loc == "path":
            if not s or s in (".","..") or re.search(r"[/\\\x00-\x1f\x7f]|%[0-9A-Fa-f]{2}",s):
                raise ValueError("Expected a single unencoded path segment")
            path = path.replace("{"+key+"}",quote(s,safe="!'()*"),1)
        elif loc == "query":
            query.append(_form(key)+"="+_form(s))
        elif loc == "header":
            headers[key.lower()]=s
    if "{" in path:
        raise ValueError("Unresolved OpenAPI path")
    parts=_parts(path)
    for route, methods, pattern in routes:
        if (route!=operation.path and len(pattern)==len(parts)
                and (operation.method in methods or "$ref" in methods)
                and ("{" in operation.path or "{" not in route)
                and all(_match(x,y) for x,y in zip(pattern,parts))):
            raise ValueError("Request must resolve to a unique OpenAPI operation")
    return path+("?"+"&".join(query) if query else ""),headers


def _handler(base, routes, operation, parameters, accepts_body, headers, upstream_auth, auth_header, transport):
    async def handle(args, _context):
        path, values = _request(operation, parameters, args, routes)
        target=urlsplit(base)
        if target.scheme not in ("http","https") or not target.hostname or target.username is not None or target.query or target.fragment:
            raise ValueError("Configure a fixed upstream HTTP base URL")
        configured = headers(operation) if callable(headers) else headers
        for key,value in (configured or {}).items():
            values[key.lower()]=value
        if upstream_auth is not None:
            secret = upstream_auth() if callable(upstream_auth) else upstream_auth
            values[auth_header.lower()] = await secret if inspect.isawaitable(secret) else secret
        body = None
        if accepts_body and "body" in args:
            values.setdefault("content-type","application/json")
            body=args["body"] if isinstance(args["body"],str) else dumps(args["body"])
        async with httpx.AsyncClient(follow_redirects=False, trust_env=False, transport=transport) as client:
            response=await client.request(operation.method.upper(),base+path,headers=values,content=body)
        if response.is_redirect:
            raise ValueError("Unexpected upstream redirect")
        result={"content":[{"type":"text","text":response.text}]}
        if not response.is_success:
            result["isError"]=True
            result["content"][0]["text"]=f"HTTP {response.status_code} {response.reason_phrase}\n\n"+response.text
        return result
    return handle


def import_openapi_tools(document: dict | str, *, parse_document=None, base_url: str | None=None,
                         filter: Callable[[OpenApiOperation],bool] | None=None, name=None, headers=None,
                         include_sensitive_headers=False, upstream_auth=None, auth_header="authorization",
                         transport: httpx.AsyncBaseTransport | None=None, require_approval=None,
                         scopes: Callable[[OpenApiOperation],Iterable[str]] | None=None,
                         public: Callable[[OpenApiOperation],bool] | None=None) -> list[ImportedTool]:
    """Read a host-selected document. Importing never executes an operation or fetches a remote ref."""
    if isinstance(document,str):
        if parse_document is None:
            raise ValueError("A text document requires a parser")
        document=parse_document(document)
    if not isinstance(document,dict):
        raise ValueError("Expected an OpenAPI object")
    legacy = bool(re.match(r"3\.0(?:\.|$)",document.get("openapi","")))
    servers = document.get("servers") or [{}]
    base = (base_url if base_url is not None else servers[0].get("url","")).rstrip("/")
    routes = [(path,item,_parts(path)) for path,item in document.get("paths",{}).items()
              if path.startswith("/") and isinstance(item,dict)]
    names, tools = set(), []
    for path, item, _ in routes:
        for method in _METHODS:
            op=item.get(method)
            if not isinstance(op,dict):
                continue
            operation=OpenApiOperation(method,path,op.get("operationId"))
            if filter and not filter(operation):
                continue
            raw=name(operation) if name else op.get("operationId",method+"_"+path)
            key=re.sub(r"[^A-Za-z0-9-]+","_",raw).strip("_")[:64] or "tool"
            if key in names:
                raise ValueError("Duplicate imported tool name")
            names.add(key)
            unique={}
            for p in [*item.get("parameters",[]),*op.get("parameters",[])]:
                p=_inline(p,document)
                if not isinstance(p,dict) or not isinstance(p.get("name"),str):
                    continue
                loc, field=p.get("in"),p["name"]
                if loc=="cookie" or (loc=="header" and field.lower() in _SENSITIVE and not include_sensitive_headers):
                    continue
                unique[loc,field.lower() if loc=="header" else field] = p
            required, properties = [], {}
            for p in unique.values():
                _check(p)
                field = p["name"]
                properties[field] = dict(p.get("schema",{"type":"string"}))
                if p.get("description"):
                    properties[field]["description"]=p["description"]
                if p.get("required") or p.get("in")=="path":
                    required.append(field)
            body = _inline(op.get("requestBody") or {}, document)
            media = body.get("content",{})
            if media:
                part=media.get("application/json",next(iter(media.values())))
                properties["body"]=part.get("schema",{"type":"object"})
                if body.get("required"):
                    required.append("body")
            schema: dict[str, Any]={"type":"object","properties":properties}
            if required:
                schema["required"]=required
            desc=op.get("summary",op.get("description",method.upper()+" "+path))
            tool=dict(name=key,description=clean_metadata(desc),inputSchema=_normalize(schema,legacy))
            permissions=list(scopes(operation)) if scopes else []
            if permissions:
                tool["scopes"]=permissions
            elif public and public(operation) is True:
                tool["public"]=True
            if require_approval and require_approval(operation):
                tool["requiresApproval"]=True
            tools.append(ImportedTool(tool,_handler(base,routes,operation,list(unique.values()),bool(media),headers,
                                                    upstream_auth,auth_header,transport)))
    return tools
