"""Exercise the native OAuth tutorial on loopback. No external network, redirects or real keys."""
import base64
import hashlib
from http.client import HTTPConnection
import json
import os
import secrets
from urllib.parse import parse_qs, urlencode, urlsplit


def exercise(port, local_key):
    """Use the isolated example issuer. Consume one grant and rotate it once."""
    if not local_key.startswith("local-") or len(local_key) < 40:
        raise SystemExit("Use a disposable local- key from the native OAuth guide.")
    host = "127.0.0.1"
    site = f"http://{host}:{port}"
    resource = site + "/mcp"
    callback = "https://client.example/return"
    scope = "stock:read"

    def call(path, *, body=None, form=None, bearer=None, status=200):
        headers = {"Accept": "application/json"}
        payload = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            payload = json.dumps(body).encode()
        elif form is not None:
            headers["Content-Type"] = "application/x-www-form-urlencoded"
            payload = urlencode(form).encode()
        if bearer:
            headers["Authorization"] = "Bearer " + bearer
        connection = HTTPConnection(host, port, timeout=5)
        try:
            connection.request("GET" if payload is None else "POST", path, payload, headers)
            response = connection.getresponse()
            if response.status != status:
                raise RuntimeError(f"{path.split('?')[0]} expected {status}, got {response.status}")
            if status in (302, 401):
                return response.headers
            data = response.read(65537)
            if len(data) > 65536:
                raise RuntimeError("Unexpectedly large response")
            return json.loads(data)
        finally:
            connection.close()

    metadata = call("/.well-known/oauth-authorization-server")
    protected = call("/.well-known/oauth-protected-resource")
    assert metadata["issuer"] == site
    assert metadata["code_challenge_methods_supported"] == ["S256"]
    assert protected["resource"] == resource
    assert protected["authorization_servers"] == [site]
    assert protected["scopes_supported"] == [scope]
    listing = {"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}
    challenge = call("/mcp", body=listing, status=401)
    assert 'resource_metadata="' + site + '/.well-known/oauth-protected-resource"' in challenge["WWW-Authenticate"]
    print("PASS metadata and anonymous refusal")

    client = call("/oauth/register", body={"client_name": "Local tutorial", "redirect_uris": [callback]}, status=201)
    client_id = client["client_id"]
    verifier = secrets.token_urlsafe(48)
    challenge_bytes = hashlib.sha256(verifier.encode("ascii")).digest()
    state = secrets.token_urlsafe(32)
    query = urlencode(dict(response_type="code", client_id=client_id, redirect_uri=callback,
                           code_challenge=base64.urlsafe_b64encode(challenge_bytes).decode().rstrip("="),
                           code_challenge_method="S256", scope=scope, resource=resource, state=state))
    headers = call("/oauth/authorize?" + query, bearer=local_key, status=302)
    # Parse the response locally. Never open the redirect destination.
    redirect = urlsplit(headers["Location"])
    params = parse_qs(redirect.query)
    if redirect._replace(query="").geturl() != callback or params.get("state") != [state]:
        raise RuntimeError("Unexpected callback or state")
    [code] = params["code"]
    tokens = call("/oauth/token", form=dict(grant_type="authorization_code", client_id=client_id, code=code,
                                             redirect_uri=callback, code_verifier=verifier, resource=resource))
    assert tokens["scope"] == scope
    names = [t["name"] for t in call("/mcp", bearer=tokens["access_token"], body=listing)["result"]["tools"]]
    assert names == ["sample_stock"]
    print("PASS PKCE and scoped tools/list")

    rotated = call("/oauth/token", form=dict(grant_type="refresh_token", client_id=client_id,
                                              refresh_token=tokens["refresh_token"], resource=resource))
    assert rotated["refresh_token"] != tokens["refresh_token"]
    request = dict(jsonrpc="2.0", id=2, method="tools/call", params=dict(name="sample_stock", arguments={}))
    data = call("/mcp", bearer=rotated["access_token"], body=request)
    assert data["result"]["structuredContent"] == {"available": 8}
    print("PASS refresh and sample_stock (8)")


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Run with standard Python assertions enabled.")
    exercise(int(os.environ.get("PORT", "8011")), os.environ.get("AGENTGATE_DEMO_KEY", ""))
