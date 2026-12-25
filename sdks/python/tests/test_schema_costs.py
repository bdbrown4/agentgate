"""Regression coverage for bounded uniqueItems and error-path construction."""
import pytest

from agentgate_connect import schema as validator
from agentgate_connect import validate_json_schema


@pytest.mark.parametrize("left,right,equal", [
    (1, 1.0, True),
    (0, -0.0, True),
    (2**65, float(2**65), True),
    (2**65 + 1, float(2**65), False),
    (2**53 + 1, 2**53, False),
    (1.25, 1.2500000000000002, False),
    (True, 1, False),
    (False, -0.0, False),
    ("1", 1, False),
    ("null", None, False),
    ([], {}, False),
    ([1, 2], [2, 1], False),
    ({"n": [True, 1.0], "x": "🍞"}, {"x": "🍞", "n": [True, 1]}, True),
    ({"value": [{"n": 1}]}, {"value": [{"n": True}]}, False),
    (["a,b", "c"], ["a", "b,c"], False),
])
def test_unique_items_agrees_with_const_and_enum(left, right, equal):
    assert (validate_json_schema({"const": left}, right) is None) == equal
    assert (validate_json_schema({"enum": [left]}, right) is None) == equal
    assert validate_json_schema({"uniqueItems": True}, [left, right]) == ("$: duplicate items" if equal else None)


def test_unique_items_hashes_text_even_for_nested_numbers(monkeypatch):
    # Assert the work invariant directly, without depending on machine speed
    # or constructing a pathological input in a test worker.
    keys = []

    class TextSet(set):
        def __contains__(self, value):
            assert isinstance(value, str)
            return super().__contains__(value)

        def add(self, value):
            assert isinstance(value, str)
            keys.append(value)
            super().add(value)

    monkeypatch.setattr(validator, "set", TextSet, raising=False)
    rows = [2**66, [1.0, -0.0], {"a": [2**65, True]}]
    assert validate_json_schema({"uniqueItems": True}, rows) is None
    assert len(keys) == len(rows)
    assert type(rows[1][0]) is float  # canonicalization never changes the input


def test_unique_items_retains_the_shared_depth_and_step_limits():
    schema = {"uniqueItems": True}
    assert validate_json_schema(schema, [list(range(50_000))]) == "schema validation exceeds the work limit"
    assert validate_json_schema(schema, [list(range(50_000))], output=True) is None
    nested = []
    nested.append(nested)
    assert validate_json_schema(schema, nested) == "schema nesting exceeds the depth limit"


def test_large_path_components_are_rendered_only_for_the_selected_failure():
    renders = []

    class Key(str):
        def __format__(self, spec):
            renders.append(spec)
            return super().__format__(spec)

    key = Key("p" * 4096)
    schema = {"additionalProperties": {"items": {"anyOf": [{"type": "string"}, {"type": "integer"}]}}}
    items = [1] * 512
    assert validate_json_schema(schema, {key: items}) is None
    assert renders == []
    assert validate_json_schema(schema, {key: [*items, None]}) == "$." + key + "[512]: anyOf"
    assert renders == [""]


@pytest.mark.parametrize("item,problem", [
    ({}, "required"),
    ({"qty": -1}, "minimum"),
    ({"qty": 1.5}, "expected integer"),
    ({"qty": 1, "x": 1}, "not allowed"),
])
def test_deferred_path_preserves_order_through_refs_and_indices(item, problem):
    schema = {
        "$defs": {"row": {"required": ["qty"], "additionalProperties": False,
                          "properties": {"qty": {"type": "integer", "minimum": 1}}}},
        "properties": {"orders": {"items": {"$ref": "#/$defs/row"}}},
    }
    field = "x" if problem == "not allowed" else "qty"
    assert validate_json_schema(schema, {"orders": [{"qty": 1}, item]}) == f"$.orders[1].{field}: {problem}"
