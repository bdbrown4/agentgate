"""Keep package, gateway and diagnostic identities independent of protocol versions."""
from pathlib import Path
import tomllib

from starlette.testclient import TestClient

from agentgate_connect import AgentGateway, Connect, DoctorReport, __version__, build_governance_report


def test_distribution_and_reports_use_the_same_sdk_version():
    project = Path(__file__).resolve().parents[1] / "pyproject.toml"
    metadata = tomllib.loads(project.read_text(encoding="utf-8"))["project"]
    assert metadata["name"] == "agentgate-connect"
    assert metadata["version"] == __version__
    assert metadata["scripts"]["agentgate-doctor-py"] == "agentgate_connect.__main__:main"
    assert DoctorReport("http").to_dict()["agentgate"] == __version__


def test_gateway_version_is_overridable_without_relabeling_the_sdk():
    for custom in (None, {"name": "bakery", "version": "42"}):
        gateway = AgentGateway(name="store", url="https://shop.example", server_info=custom)
        with TestClient(gateway, base_url="https://shop.example") as client:
            result = client.post("/mcp", json=initialize()).json()["result"]
            assert result["protocolVersion"] == "2025-11-25"
            assert result["serverInfo"] == (custom or {"name": "agentgate", "version": __version__})
            report = build_governance_report(gateway, deployment="bakery", release="test")
            assert report["agentgate"] == __version__


def initialize():
    return {"jsonrpc": "2.0", "method": "initialize", "id": 1, "params": {
        "protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "test", "version": "1"},
    }}


def test_private_server_reports_the_connect_sdk_version(monkeypatch):
    key = "s" * 40
    monkeypatch.setenv("AGENTGATE_TEST_TOKEN", key)
    service = Connect("bakery", token_env="AGENTGATE_TEST_TOKEN")

    @service.tool(public=True)
    def ping() -> dict[str, bool]:
        """Return a test value."""
        return {"ok": True}

    headers = {"Authorization": "Bearer " + key, "Accept": "application/json, text/event-stream"}
    with TestClient(service.asgi(), base_url="http://127.0.0.1:9000") as client:
        result = client.post("/mcp", json=initialize(), headers=headers).json()["result"]
    assert result["serverInfo"]["version"] == __version__
