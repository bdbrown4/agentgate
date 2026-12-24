"""Check library behavior before the first HTTP request or child process."""
import asyncio

import pytest

from agentgate_connect import Doctor


@pytest.mark.parametrize("url", [
    "https://user@host/", "https://host/?query=1", "file:///data", "/relative",
])
def test_refuse_unsafe_target(url):
    with pytest.raises(ValueError):
        asyncio.run(Doctor().check(url))


@pytest.mark.parametrize(("url", "headers"), [
    ("http://127.0.0.1/", {"Cookie": "a"}),
    ("http://localhost/", {"X-API-Key": "a"}),
    ("https://host/", {"Authorization": " "}),
    ("https://host/", {"Authorization": "a", "authorization": "b"}),
])
def test_refuse_unsafe_credentials(url, headers):
    with pytest.raises(ValueError):
        asyncio.run(Doctor().check(url, headers=headers))


def test_allowlist_requires_a_case_file():
    with pytest.raises(ValueError):
        asyncio.run(Doctor().check_stdio(["no-such-program"], allow_tools=("lookup",)))


def test_origin_normalized():
    assert Doctor(origin="https://READER.example:443/").origin == "https://reader.example"
    with pytest.raises(ValueError):
        Doctor(origin="https://reader.example/path")
