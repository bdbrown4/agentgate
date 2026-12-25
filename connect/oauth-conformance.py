"""Public-client OAuth behavior, using only synthetic identities and isolated SDK stores."""
import argparse
from base64 import urlsafe_b64encode
from hashlib import sha256
import json
import secrets
import time
from urllib.parse import parse_qs, urlencode, urlsplit

from consumer import COMMANDS, sessions, race

SITE = "https://review.example"
ISSUER = SITE + "/api"
MCP, AGENT = ISSUER + "/mcp", ISSUER + "/a2a"
REDIRECT = "https://app.example/return"
VERIFIER = secrets.token_urlsafe(48)
GRANTS = ["authorization_code", "refresh_token"]
SCOPES = ["quote", "stock", "*"]
METADATA = "/.well-known/oauth-authorization-server"
PROTECTED = "/.well-known/oauth-protected-resource"


def digest(raw):
    return urlsafe_b64encode(sha256(raw.encode()).digest()).decode().rstrip("=")


def send(c, path, *, bearer=None, body=None, form=None, expected=200, **options):
    headers = {}
    if bearer:
        headers["authorization"] = "Bearer " + bearer
    if form is not None:
        headers["content-type"] = "application/x-www-form-urlencoded"
        body = urlencode(form, doseq=True)
    elif body is not None:
        headers["content-type"] = "application/json"
        body = json.dumps(body)
    res = c("oauth", path=path, method="POST" if body is not None else "GET", headers=headers, body=body, **options)
    assert res["status"] == expected, (c.name, path.split("?")[0], res["status"], expected, res["body"][:160])
    return res


def contents(res):
    return json.loads(res["body"])


def register(c, uris=None, expected=201, **options):
    response = send(c, "/api/oauth/register",
                    body={"client_name": "Portable", "redirect_uris": [REDIRECT] if uris is None else uris},
                    expected=expected, **options)
    doc = contents(response)
    if expected != 201:
        return doc
    ident = doc["client_id"]
    assert ident.startswith("agc_")
    assert doc == dict(client_id=ident, client_name="Portable", redirect_uris=uris or [REDIRECT],
                       token_endpoint_auth_method="none", grant_types=GRANTS if options.get("refreshMs") != 0 else GRANTS[:1],
                       response_types=["code"]), doc
    return ident


def authorize(c, client, *, user="alice", expected=302, fields=None, error=None, **options):
    q = dict(response_type="code", client_id=client, redirect_uri=REDIRECT, code_challenge=digest(VERIFIER),
             code_challenge_method="S256", scope="quote", state="hello & bye", resource=MCP)
    q.update(fields or {})
    res = send(c, "/api/oauth/authorize?" + urlencode(q, doseq=True), bearer=user, expected=expected, **options)
    if expected != 302:
        assert "location" not in res["headers"]
        return res
    dest = urlsplit(res["headers"]["location"])
    data = parse_qs(dest.query)
    assert dest.geturl().split("?")[0] == REDIRECT and data["state"] == ["hello & bye"]
    if error:
        assert data["error"] == [error] and "code" not in data, data
        return
    code = data["code"][0]
    assert code.startswith("agcode_")
    return code


def form(client, code=None, refresh=None):
    if refresh:
        return dict(grant_type="refresh_token", refresh_token=refresh, client_id=client)
    return dict(grant_type="authorization_code", code=code, code_verifier=VERIFIER,
                client_id=client, redirect_uri=REDIRECT)


def redeem(c, client, code=None, *, refresh=None, fields=None, error=None, scope="quote", **options):
    request = form(client, code, refresh)
    request.update(fields or {})
    res = send(c, "/api/oauth/token", form=request, expected=400 if error else 200, **options)
    assert res["headers"].get("cache-control") == "no-store"
    doc = contents(res)
    if error:
        assert doc["error"] == error, doc
        return
    assert res["headers"]["pragma"] == "no-cache" and doc["token_type"] == "Bearer"
    assert doc["scope"] == scope and doc["access_token"].startswith("agt_") and 0 <= doc["expires_in"] <= 3600
    if options.get("consent") == "once" or options.get("refreshMs") == 0:
        assert "refresh_token" not in doc
    else:
        assert doc["refresh_token"].startswith("agr_")
    return doc


def verify(c, tokens, **options):
    return c("oauth", verify=tokens["access_token"], **options)


def metadata(c):
    for suffix in (True, False):
        def path(doc):
            return "/api"+doc if suffix else doc+"/api"
        assert contents(send(c, path(METADATA))) == dict(
            issuer=ISSUER, authorization_endpoint=ISSUER+"/oauth/authorize", token_endpoint=ISSUER+"/oauth/token",
            registration_endpoint=ISSUER+"/oauth/register", response_types_supported=["code"],
            grant_types_supported=GRANTS, code_challenge_methods_supported=["S256"],
            token_endpoint_auth_methods_supported=["none"], scopes_supported=SCOPES)
        assert contents(send(c, path(PROTECTED))) == dict(resource=MCP, authorization_servers=[ISSUER],
                    bearer_methods_supported=["header"], scopes_supported=SCOPES)
        assert contents(send(c, path(PROTECTED), external=True)) == dict(
            resource=MCP, authorization_servers=["https://id.example"], bearer_methods_supported=["header"])
    for external in (True, False):
        res = send(c, "/api/mcp", external=external, expected=401)
        assert 'resource_metadata="' + ISSUER + PROTECTED + '"' in res["headers"]["www-authenticate"]


def exercise(c):
    metadata(c)
    for redirects in [[], ["http://app.example"], [REDIRECT + "#oops"], [REDIRECT] * 6]:
        assert register(c, redirects, 400)["error"] == "invalid_redirect_uri"
    register(c, ["http://127.0.0.1:8808/cb", "http://[::1]/cb", "http://localhost/cb"])
    for oversized in ({"client_name": "n"*201}, {"padding": "n"*65536}):
        send(c, "/api/oauth/register", expected=400, body={"redirect_uris":[REDIRECT], **oversized})
    client = register(c)
    authorize(c, client, expected=400, fields={"code_challenge_method": "plain"})
    authorize(c, client, expected=400, fields={"redirect_uri": REDIRECT+"/other"})
    authorize(c, client, expected=401, user=None)
    authorize(c, client, expected=403, consent="login")
    authorize(c, client, expected=400, consent="deny")
    authorize(c, client)
    for fields, error in [({"code_challenge_method": "plain"}, "invalid_request"),
                          ({"resource": "https://wrong.example/"}, "invalid_target"),
                          ({"scope": "none"}, "invalid_scope"), ({"scope": "*"}, "invalid_scope"),
                          ({"response_type": "token"}, "unsupported_response_type")]:
        authorize(c, client, fields=fields, error=error)
    authorize(c, client, fields={"scope": "stock"}, user="bob", error="invalid_scope")
    authorize(c, client, consent="deny", error="access_denied")
    for field, value in [("code_verifier", "bad"), ("code_verifier", "x" * 64),
                         ("client_id", "unknown"), ("redirect_uri", REDIRECT+"/")]:
        code = authorize(c, client)
        redeem(c, client, code, fields={field: value}, error="invalid_grant")
        redeem(c, client, code, error="invalid_grant")
    code = authorize(c, client)
    redeem(c, client, code, fields={"resource": AGENT}, error="invalid_target")
    code = authorize(c, client, fields={"resource": [AGENT, MCP], "scope": "quote stock"})
    tokens = redeem(c, client, code, fields={"resource": MCP+"/"}, scope="quote stock")
    assert verify(c, tokens, resources=[AGENT]) is None
    assert verify(c, tokens)["scopes"] == ["quote", "stock"]
    refresh = tokens["refresh_token"]
    redeem(c, client, refresh=refresh, removed="alice", error="invalid_grant")
    assert verify(c, tokens) is None
    # A wrong client revokes the family. Correcting the target must still work.
    other = register(c)
    for fields, error in (({"client_id": other}, "invalid_grant"), ({"resource": AGENT}, "invalid_target")):
        grant = redeem(c, client, authorize(c, client, fields={"resource": MCP}))
        redeem(c, client, refresh=grant["refresh_token"], fields=fields, error=error)
        if error == "invalid_target":
            corrected = redeem(c, client, refresh=grant["refresh_token"], fields={"resource": MCP})
            assert verify(c, corrected) and corrected["refresh_token"] != grant["refresh_token"]
    for opts in ({"consent":"once"}, {"refreshMs":0}):
        code = authorize(c, client, **opts)
        assert verify(c, redeem(c, client, code, **opts))
    code = authorize(c, client, fields={"scope":"*"}, user="all", wildcard=True)
    redeem(c, client, code, scope="*", wildcard=True)
    code = authorize(c, client, codeMs=30)
    time.sleep(.06)
    redeem(c, client, code, error="invalid_grant")
    code = authorize(c, client)
    short = redeem(c, client, code, familyMs=180)
    time.sleep(.23)
    assert verify(c, short) is None
    redeem(c, client, refresh=short["refresh_token"], error="invalid_grant")
    # Opt-in metadata runs against host-injected in-memory documents only.
    doc_id = "https://app.example/metadata.json"
    authorize(c, doc_id, expected=401)
    authorize(c, "https://other.example/meta", expected=401, cimd=True)
    code = authorize(c, doc_id, cimd=True)
    tokens = redeem(c, doc_id, code, cimd=True)
    assert verify(c, tokens)
    slot = int.from_bytes(sha256(doc_id.encode()).digest()[:4], "big") % 1000
    c("delete", key="oauth:" + digest(ISSUER) + ":metadata:" + str(slot))
    unavailable = send(c, "/api/oauth/token", form=form(doc_id, refresh=tokens["refresh_token"]),
                       cimd=True, metadataOffline=True, expected=503)
    assert contents(unavailable)["error"] == "temporarily_unavailable"
    assert verify(c, tokens)
    assert verify(c, redeem(c, doc_id, refresh=tokens["refresh_token"], cimd=True))
    authorize(c, doc_id, expected=401)
    # A still-live registration is never overwritten when its slot comes round.
    next_id = register(c)
    prefix = "oauth:" + digest(ISSUER) + ":"
    c("set", key=prefix+"registrations", value=1000+int(next_id.split("_")[1])-1)
    assert register(c, expected=429)["error"] == "temporarily_unavailable"
    authorize(c, next_id)
    c("clear")


def distributed(clients, offset):
    count = len(clients)
    start, login, exchange, validate, renew = (clients[(offset+i) % count] for i in range(5))
    client = register(start)
    ids = set()
    for owner in ("alice", "bob", "user"):
        options = {"consent":"user"} if owner == "user" else {}
        code = authorize(login, client, user=owner, **options)
        tokens = redeem(exchange, client, code, **options)
        identity = verify(validate, tokens)
        assert identity and identity["id"].startswith("oauth:") and identity["id"] not in ids
        ids.add(identity["id"])
        assert identity == dict(id=identity["id"], name=identity["id"], scopes=["quote"], anonymous=False)
        send(validate, "/api/.well-known/mcp-server-card.json", bearer=tokens["access_token"])
        renewed = redeem(renew, client, refresh=tokens["refresh_token"], **options)
        assert verify(start, renewed) == identity
        assert renewed["refresh_token"] != tokens["refresh_token"]
        redeem(start, client, refresh=tokens["refresh_token"], error="invalid_grant", **options)
        assert not verify(login, renewed) and not verify(exchange, tokens)
    code = authorize(login, client, consent="user")
    tokens = redeem(exchange, client, code, consent="user")
    redeem(validate, client, refresh=tokens["refresh_token"], consent="deny", error="invalid_grant")
    assert verify(start, tokens) is None
    start("clear")


def compete(clients):
    c = clients[0]
    client = register(c)
    code = authorize(c, client)
    params = form(client, code)
    for refresh in (False, True):
        replies = race(clients, dict(op="oauth", path="/api/oauth/token", method="POST", body=urlencode(params),
                                      headers={"content-type":"application/x-www-form-urlencoded"}), 2)
        success = [contents(r) for r in replies if r["status"] == 200]
        assert len(success) == 1, [(c.name, r["status"]) for r in replies]
        assert all(r["status"] == 200 or contents(r)["error"] == "invalid_grant" for r in replies)
        assert bool(verify(c, success[0])) != refresh
        params = form(client, refresh=success[0]["refresh_token"])
    c("clear")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("languages", nargs="*")
    parser.add_argument("--external", action="store_true")
    opts = parser.parse_args()
    with sessions(opts.languages or list(COMMANDS)) as clients:
        for c in clients:
            c("open", store="memory", namespace="oauth")
            exercise(c)
            distributed([c], 0)
            compete([c])
            print("PASS", c.name, "metadata, registration, PKCE, consent, resource binding, rotation, replay and expiry", flush=True)
        for backend in ["sqlite"] + (["postgres", "redis"] if opts.external else []):
            ns = "grants_" + secrets.token_hex(5)
            for c in clients:
                c("open", store=backend, namespace=ns)
            for i in range(len(clients)):
                distributed(clients, i)
            compete(clients)
            print("PASS", backend, len(clients), "OAuth issuers sharing single-use grants and revocation", flush=True)
