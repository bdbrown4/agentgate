"""Validate imported MCP parameter annotations before the first call."""
from base64 import b64encode

import pytest

from agentgate_connect._federation_http import _parse
from agentgate_connect._federation_params import compile_param_headers, field_value
from agentgate_connect.gateway import ConfigurationError

REGION = {"type": "string", "x-mcp-header": "Region"}
COUNT = {"type": "integer", "x-mcp-header": "Count"}


def test_nested_bindings_and_missing_optional_arguments():
    bind = compile_param_headers({"properties": {
        "region": REGION, "delivery": {"properties": {
            "count": COUNT, "confirmed": {"type": "boolean", "x-mcp-header": "Confirmed"},
        }},
    }})
    assert bind({"delivery": {"count": 0, "confirmed": False}}) == {
        "mcp-param-count": "0", "mcp-param-confirmed": "false"}
    assert bind({"region": "West"}) == {"mcp-param-region": "West"}
    for value in [False, None, 1.1, 2 ** 53, "1"]:
        with pytest.raises(ConfigurationError):
            bind({"delivery": {"count": value}})
    for value in ["Zürich", " east", "west ", "=?base64?dg==?=", "one\r\ntwo"]:
        assert field_value(value) == "=?base64?" + b64encode(value.encode()).decode() + "?="


def test_invalid_annotations_fail_import():
    for schema in [
        REGION, {"items": REGION}, {"anyOf": [{"properties": {"region": REGION}}]}, {"$defs": {"region": REGION}},
        {"properties": {"region": REGION, "x": {**COUNT, "x-mcp-header": "REGION"}}},
        {"properties": {"x": {**REGION, "type": "array"}}},
        *[{"properties": {"x": {**REGION, "x-mcp-header": name}}} for name in ["", "a b", "x\n", "x:", True]],
    ]:
        with pytest.raises(ConfigurationError):
            compile_param_headers(schema)


def test_remote_schemas_must_be_safe_for_the_local_wire_encoding():
    for fragment in [br'"\ud800"', br'1e400']:
        with pytest.raises(ValueError):
            _parse(b'{"inputSchema":{"default":' + fragment + b'}}', repair_text=False)
