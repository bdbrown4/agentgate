"""The OpenAPI source, ASGI gateway and upstream transport all stay in process."""

import asyncio
from copy import deepcopy
import json
import threading
from types import SimpleNamespace

import httpx
import pytest

from agentgate_connect import AgentGateway, import_openapi_tools, validate_json_schema


def api(*, operation=None, version="3.1.0", components=None, path="/items"):
    return {"openapi": version, "components": components or {}, "paths": {path: {"post": operation or {}}}}


def imported(document, requests=None, *, respond=None, **options):
    async def receive(request):
        if requests is not None:
            requests.append(request)
        if respond:
            return respond(request)
        return httpx.Response(201, json={"ok": True})

    tool, = import_openapi_tools(document, base_url="https://api.example/v1",
                                 transport=httpx.MockTransport(receive), public=lambda _: True, **options)
    return tool


def run_direct(tool, args):
    async def run():
        try:
            return await tool.handler(args, None)
        finally:
            await tool.aclose()

    return asyncio.run(run())


def body(schema):
    return {"required": True, "content": {"application/json": {"schema": schema}}}


@pytest.mark.parametrize("value", ['{"title":"tea"}', "bread", False, None, 0, [4], {"id": 8}])
def test_json_body_keeps_value_and_type_on_the_wire(value):
    requests = []
    media = "application/merge-patch+json; charset=UTF-8"
    declaration = {"content": {"text/plain": {}, media: {"schema": True}}}
    tool = imported(api(operation={"requestBody": declaration}), requests)
    run_direct(tool, {"body": value})
    req, = requests
    assert req.headers["content-type"] == media
    assert json.loads(req.content) == value
    assert type(json.loads(req.content)) is type(value)


def test_exact_ids_header_ownership_and_default_json_media():
    params = [{"in": "path", "name": "id", "schema": {"type": "integer"}},
              {"in": "query", "name": "after", "schema": {"type": "integer"}},
              {"in": "header", "name": "X-ID", "schema": {"type": "integer"}}]
    reserved = ["Host", "CONTENT-LENGTH", "Transfer-Encoding", "connection", "Content-Encoding",
                "Upgrade", "Content-Type", "TE", "Trailer"]
    params.extend({"in": "header", "name": name} for name in reserved)
    params.append({"in": "header", "name": "Authorization"})
    content = {"application/problem+json": {"schema": False}, "application/json": {"schema": True}}
    doc = api(path="/items/{id}", operation={"parameters": params, "requestBody": {"content": content}})
    requests = []
    tool = imported(doc, requests, include_sensitive_headers=True, upstream_auth="service-only")
    props = tool.descriptor["inputSchema"]["properties"]
    assert all(name not in props for name in reserved)
    number = 123456789012345678
    run_direct(tool, {**dict.fromkeys(reserved, "ignored"), "Authorization": "client", "id": number,
                      "after": number, "X-ID": number, "body": {}})
    req, = requests
    assert req.url.raw_path == f"/v1/items/{number}?after={number}".encode()
    assert req.headers["x-id"] == str(number)
    assert req.headers["host"] == "api.example"
    assert req.headers["content-type"] == "application/json"
    assert req.headers["content-length"] == str(len(req.content))
    assert req.headers["authorization"] == "service-only"


@pytest.mark.parametrize("additional", [True, False])
def test_nested_readonly_fields_are_hidden_optional_and_forbidden(additional):
    record = {"type": "object", "required": ["id", "name"], "additionalProperties": additional,
              "properties": {"id": {"$ref": "#/components/schemas/Generated"}, "name": {"type": "string"}}}
    components = {
        "schemas": {"Generated": {"readOnly": True}, "Item": record},
        "parameters": {"{tenant}": {"in": "query", "name": "tenant", "required": True, "schema": True}},
        "requestBodies": {"Items/Batch~": body({"type": "array", "items": {"$ref": "#/components/schemas/Item"}})},
    }
    op = {"operationId": "save", "parameters": [{"$ref": "#/components/parameters/%7Btenant%7D"}],
          "requestBody": {"$ref": "#%2Fcomponents/requestBodies/Items~1Batch~0"}}
    doc = api(operation=op, components=components)
    original = deepcopy(doc)
    requests = []
    tool = imported(doc, requests)
    incoming = tool.descriptor["inputSchema"]
    item = incoming["properties"]["body"]["items"]
    assert incoming["required"] == ["tenant", "body"]
    assert item["required"] == ["name"] and "id" not in item["properties"]
    assert doc == original

    async def run():
        gateway = AgentGateway(name="Catalog", url="https://store.example")
        tool.register(gateway)
        try:
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=gateway),
                                         base_url="https://store.example") as client:
                async def call(row):
                    args = {"tenant": "day", "body": [row]}
                    message = dict(id=1, jsonrpc="2.0", method="tools/call", params=dict(name="save", arguments=args))
                    return (await client.post("/mcp", json=message)).json()

                for row in ({"name": "Tea", "id": None}, {"name": "Tea", "id": 7}, {}):
                    assert (await call(row))["error"]["code"] == -32602
                assert not requests
                assert (await call({"name": "Tea"}))["result"]["content"][0]["type"] == "text"
        finally:
            await gateway.aclose()

    asyncio.run(run())
    req, = requests
    assert req.url.query == b"tenant=day" and json.loads(req.content) == [{"name": "Tea"}]


def test_request_guards_cover_ref_siblings_and_direct_calls_before_auth():
    components = {"schemas": {"Row": {"type": "object", "properties": {
        "id": {"readOnly": True}, "name": {"type": "string"},
    }}}}
    item = {"$ref": "#/components/schemas/Row", "required": ["id", "name"]}
    doc = api(operation={"requestBody": body({"type": "array", "items": item})}, components=components)
    requests, credentials = [], []
    tool = imported(doc, requests, upstream_auth=lambda: credentials.append(True) or "host")
    schema = tool.descriptor["inputSchema"]
    valid = {"body": [{"name": "Tea"}]}
    forged = {"body": [{"name": "Tea", "id": None}]}
    assert validate_json_schema(schema, valid) is None
    assert validate_json_schema(schema, forged)
    # The dispatch guard is independent of subsequent host descriptor edits.
    tool.descriptor["inputSchema"] = {}
    with pytest.raises(ValueError, match="read-only"):
        run_direct(tool, forged)
    assert not requests and not credentials


@pytest.mark.parametrize("version", ["3.0.3", "3.1.1"])
def test_schema_siblings_are_additive_only_in_31_and_literals_stay_data(version):
    literal = {"$ref": "#/never-resolve-this"}
    components = {"schemas": {"Small": {"type": "integer", "minimum": 1, "maximum": 10},
                              "Enabled": True, "Disabled": False}}
    schema = {"properties": {"size": {"$ref": "#/components/schemas/Small", "minimum": 3, "maximum": 30}},
              "example": literal, "required": ["size"]}
    params = [{"in": "query", "name": key, "description": "Flag", "schema": {"$ref": "#/components/schemas/" + key}}
              for key in ("Enabled", "Disabled")]
    tool = imported(api(version=version, operation={"requestBody": body(schema), "parameters": params},
                        components=components))
    contract = tool.descriptor["inputSchema"]
    fields = contract["properties"]
    assert fields["Enabled"] is True and fields["Disabled"] is False
    assert fields["body"]["example"] == literal
    assert validate_json_schema(contract, {"body": {"size": 5}, "Enabled": "yes"}) is None
    assert validate_json_schema(contract, {"body": {"size": 5}, "Disabled": False})
    assert validate_json_schema(contract, {"body": {"size": 11}})
    assert bool(validate_json_schema(contract, {"body": {"size": 2}})) == version.startswith("3.1")


def test_ref_siblings_cannot_reintroduce_required_generated_fields():
    row = {"type": "object", "properties": {"id": {"readOnly": True}, "title": {"type": "string"}}}
    doc = api(operation={"requestBody": body({"$ref": "#/components/row", "required": ["id", "title"]})},
              components={"row": row})
    tool = imported(doc)
    assert validate_json_schema(tool.descriptor["inputSchema"], {"body": {"title": "Tea"}}) is None
    with pytest.raises(ValueError, match="Invalid OpenAPI arguments"):
        run_direct(tool, {"body": {"id": 3, "title": "Tea"}})


@pytest.mark.parametrize("media", ["text/plain", "multipart/form-data", "application/x-www-form-urlencoded",
                                    "application/+json", "application/*+json", "application/json; charset=latin-1",
                                    "application/json\n"])
def test_unsupported_request_types_are_rejected_at_import(media):
    with pytest.raises(ValueError, match="JSON"):
        imported(api(operation={"requestBody": {"content": {media: {}}}}))


@pytest.mark.parametrize("declaration", [
    {"parameters": [{"$ref": "#/missing"}]},
    {"requestBody": {"$ref": "#/missing"}},
    {"requestBody": {"$ref": "https://external.example/body"}},
    {"requestBody": body({"$ref": "#/%zz"})},
    {"parameters": [{"in": "query", "name": "a", "schema": {"$ref": "#/wrong~2key"}}]},
    {"parameters": [{"in": "formData", "name": "size"}]},
    {"parameters": [{"in": "query", "name": "id", "required": "no"}]},
    {"parameters": [{"in": "query", "name": "ids", "schema": {"type": "array",
                                                            "items": {"allOf": [{"type": "object"}]}}}]},
    {"requestBody": {**body({}), "required": "yes"}},
    {"parameters": [{"in": "header", "name": "X Field"}]},
    {"parameters": [{"in": "query", "name": "body"}], "requestBody": body(True)},
    {"parameters": [{"in": "query", "name": "n"}, {"in": "header", "name": "n"}]},
    {"requestBody": body({"enum": ["\ud800"]})},
    {"requestBody": body({"maximum": float("inf")})},
])
def test_invalid_references_ambiguous_parameters_and_non_json_descriptors_stop_import(declaration):
    with pytest.raises(ValueError):
        imported(api(operation=declaration))


def test_swagger_is_refused_and_empty_optional_fields_use_defaults():
    with pytest.raises(ValueError, match="Swagger"):
        imported({"swagger": "2.0", "paths": {}})
    doc = api(operation={"summary": None, "operationId": None, "parameters": None})
    tool = imported(doc)
    assert tool.descriptor["name"] == "post_items" and tool.descriptor["description"] == "POST /items"
    doc = api(operation={"summary": " ", "description": "Save", "operationId": "", "parameters": ""})
    assert imported(doc).descriptor["description"] == "Save"


@pytest.mark.parametrize("sync_auth", [True, False])
def test_header_callbacks_do_not_block_the_event_loop(sync_auth):
    async def run():
        main = threading.get_ident()
        requests = []

        def sync(*_):
            assert threading.get_ident() != main
            return "key" if sync_auth else {"x-host": "service"}

        async def asynchronous(*_):
            assert threading.get_ident() == main
            return {"x-host": "service"} if sync_auth else "key"

        tool = imported(api(), requests, headers=asynchronous if sync_auth else sync,
                        upstream_auth=sync if sync_auth else asynchronous)
        try:
            await tool.handler({})
            req, = requests
            assert req.headers["authorization"] == "key" and req.headers["x-host"] == "service"
            assert all(v is None for v in req.extensions["timeout"].values())
        finally:
            await tool.aclose()

    asyncio.run(run())


class ReplyStream(httpx.AsyncByteStream):
    def __init__(self, parts):
        self.parts = parts
        self.closed = False
        self.read = 0

    async def __aiter__(self):
        for part in self.parts:
            self.read += 1
            if part is None:
                await asyncio.Event().wait()
            yield part

    async def aclose(self):
        self.closed = True


@pytest.mark.parametrize("status,headers,reads", [
    (307, {"Location": "/other"}, 0),
    (200, {"Content-Length": "5000000"}, 0),
    (200, {"Content-Encoding": "gzip"}, 0),
    (200, {}, 2),
])
def test_response_cap_and_no_redirects_close_streams(monkeypatch, status, headers, reads):
    monkeypatch.setattr("agentgate_connect.openapi._RESPONSE_LIMIT", 10)
    requests = []
    stream = ReplyStream([b"chunk A", b"chunk B", b"never reached"])
    tool = imported(api(), requests, respond=lambda _: httpx.Response(status, headers=headers, stream=stream))
    with pytest.raises(ValueError):
        run_direct(tool, {})
    assert len(requests) == 1 and stream.closed and stream.read == reads


def test_direct_deadline_cancels_read_and_does_not_dispatch_expired_work():
    async def run():
        stream = ReplyStream([b"begin", None])
        requests = []
        tool = imported(api(), requests, respond=lambda _: httpx.Response(200, stream=stream))
        try:
            with pytest.raises(TimeoutError):
                await tool.handler({}, SimpleNamespace(deadline=asyncio.get_running_loop().time() - 1))
            assert not requests
            tool.descriptor["timeoutMs"] = 200
            with pytest.raises(TimeoutError):
                await tool.handler({})
            assert len(requests) == 1 and stream.closed and stream.read == 2
        finally:
            await tool.aclose()

    asyncio.run(run())


def test_shared_client_isolates_cookies_and_decodes_server_errors():
    async def run():
        requests = []

        def respond(_):
            return httpx.Response(409, headers={"Content-Type": "text/plain; charset=iso-8859-1",
                                                "Set-Cookie": "sample=1"},
                                  stream=ReplyStream([b"Caf\xe9"]))

        tool = imported(api(), requests, respond=respond)
        try:
            for _ in range(2):
                result = await tool.handler({})
                assert result["isError"] and result["content"][0]["text"] == "HTTP 409 Conflict\n\nCafé"
            assert all("cookie" not in req.headers for req in requests)
        finally:
            await tool.aclose()

    asyncio.run(run())
