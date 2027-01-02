"""Small typed consumers. Both pytest and mypy check this file."""

import pytest

from agentgate_connect import PluginApi


def test_plugin_can_register_with_a_partial_host() -> None:
    class SkillCatalog:
        def __init__(self) -> None:
            self.entries: list[tuple[str, dict]] = []

        def skill(self, descriptor: dict, *, _owner: str) -> None:
            self.entries.append((_owner, descriptor))

    catalog = SkillCatalog()
    plugin = PluginApi(catalog, "bakery", namespace="shop")
    descriptor = {"id": "pickup"}
    plugin.skill(descriptor)

    assert catalog.entries == [("bakery", {"id": "shop__pickup"})]
    assert descriptor == {"id": "pickup"}


def test_plugin_forwards_options_and_keeps_registration_ownership() -> None:
    class Tools:
        def tool(self, name: str, *, public: bool, _owner: str) -> tuple[str, bool, str]:
            return name, public, _owner

    plugin = PluginApi(Tools(), "bakery", namespace="shop")
    assert plugin.tool("quote", public=True) == ("shop__quote", True, "bakery")
    with pytest.raises(TypeError):
        plugin.tool("quote", public=True, _owner="other")
