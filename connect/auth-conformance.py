"""Compare installed authenticators against disposable signing keys and a loopback identity provider."""
import argparse
import base64
import hashlib
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from threading import Thread
import time
from urllib.parse import parse_qs

import jwt
from cryptography.hazmat.primitives.asymmetric import rsa, ec, ed25519
from consumer import COMMANDS, sessions

ISS = "https://issuer.example"
AUD = "https://review.example/mcp"
STANDARD = {"iss": ISS, "sub": "u-1", "aud": ["elsewhere", AUD], "name": "Alice",
            "scope": "order:read,  product:read", "exp": int(time.time()) + 3600}
UNAVAILABLE = {"error": "temporarily_unavailable", "status": 503}
IDENTITY = dict(id="jwt:" + ISS + "#u-1", name="Alice", scopes=["order:read", "product:read"], anonymous=False)


def pair(alg, kid, key=None):
    if key is None:
        if alg.startswith(("PS", "RS")):
            key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        elif alg == "EdDSA":
            key = ed25519.Ed25519PrivateKey.generate()
        else:
            curve = {"ES256": ec.SECP256R1, "ES384": ec.SECP384R1, "ES512": ec.SECP521R1}[alg]
            key = ec.generate_private_key(curve())
    public = json.loads(jwt.algorithms.get_default_algorithms()[alg].to_jwk(key.public_key()))
    public.update(alg=alg, use="sig", kid=kid)

    def issue(*, header=None, omit=(), **changes):
        claims = {**STANDARD, **changes}
        for field in omit:
            del claims[field]
        return jwt.encode(claims, key, algorithm=alg, headers={"kid": kid} if header is None else header)
    return public, issue


def authenticate(c, tokens, **opts):
    return c("auth", tokens=tokens, issuer=ISS, audience=[AUD, "urn:shop"], **opts)


@contextmanager
def provider(responses):
    seen = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            n = len(seen)
            seen.append((self.command, self.path, self.headers.get("Authorization"),
                         parse_qs(self.rfile.read(int(self.headers.get("content-length", 0))).decode())))
            spec = responses[min(n, len(responses)-1)]
            if spec.get("delay"):
                time.sleep(spec["delay"])
            self.send_response(spec.get("status", 200))
            body = json.dumps(spec.get("json", {})).encode()
            self.send_header("Content-Type", "application/json")
            if not spec.get("chunked"):
                self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            try:
                self.wfile.write(body)
            except OSError:
                pass
        do_POST = do_GET

    httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    httpd.request_queue_size = 32
    thread = Thread(target=httpd.serve_forever, kwargs={"poll_interval": .02}, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{httpd.server_port}/provider", seen
    finally:
        httpd.shutdown()
        httpd.server_close()
        thread.join(timeout=1)


def signatures(c, pairs):
    jwks = {"keys": [public for public, _ in pairs]}
    tokens = [issue() for _, issue in pairs]
    got = authenticate(c, tokens, jwks=jwks)
    for (pub, _), out in zip(pairs, got, strict=True):
        assert out == IDENTITY, (c.name, pub["alg"], out)
    # A key label by itself must never establish the signer's identity.
    different_signers = [pair(public["alg"], public["kid"])[1]() for public, _ in pairs]
    assert authenticate(c, different_signers, jwks=jwks) == [None] * len(pairs)
    a, token = pairs[0]
    assert authenticate(c, [tokens[0], tokens[-1]], jwks=jwks, algorithms=["EdDSA"]) == [None, IDENTITY]
    valid = [token(header={}), token(aud="urn:shop"),
             token(omit=("scope",), scp="read write"),
             token(omit=("scope", "name"), roles=["a", "b"], username="reader"),
             token(omit=("scope", "name"), permissions=["read"])]
    assert authenticate(c, valid, jwks=jwks) == [
        IDENTITY, IDENTITY, dict(IDENTITY, scopes=["read", "write"]),
        dict(IDENTITY, scopes=["a", "b"], name="reader"), dict(IDENTITY, scopes=["read"], name="u-1")]
    assert authenticate(c, [token(display="owner", rights="x,y")], jwks=jwks, scopesClaim="rights",
                        nameClaim="display") == [dict(IDENTITY, scopes=["x", "y"], name="owner")]
    assert authenticate(c, [token(exp=int(time.time())-20)], jwks=jwks, clockToleranceSeconds=60) == [IDENTITY]
    assert authenticate(c, [token(omit=("aud",))], jwks=jwks, allowAnyAudience=True) == [IDENTITY]
    denied = [token(iss=ISS+"/"), token(aud="urn:other"), token(exp=1), token(nbf=STANDARD["exp"]),
              token(omit=("exp",)), token(omit=("sub",)), token(sub=""), token(header={"kid": "old"}),
              token(header={"kid": ""}), token(omit=("aud",)), "bad.token", "", "no-token"]
    rejected = authenticate(c, denied, jwks=jwks)
    assert rejected == [None] * len(denied), (c.name, rejected)
    print("PASS", c.name, len(tokens), "signatures, restricted algorithms, issuer, audience, validity and scope mapping", flush=True)


def key_rotation(c, pairs):
    (old, first), (new, second) = pairs[:2]
    known = {"json": {"keys": [old]}}
    rotated = {"json": {"keys": [new]}}
    with provider([known, rotated]) as (url, seen):
        results = authenticate(c, [first(), second(), second(), first()], jwksUri=url)
        assert results == [IDENTITY, IDENTITY, IDENTITY, None], (c.name, results)
        assert seen == [("GET", "/provider", None, {})] * 2
    with provider([known, {"status": 503}]) as (url, seen):
        assert authenticate(c, [first(), second(), first(), second()], jwksUri=url) == [IDENTITY, None, IDENTITY, None]
        assert len(seen) == 2
    with provider([dict(known, delay=.08)]) as (url, seen):
        results = authenticate(c, [first()] * 12, jwksUri=url, parallel=True)
        assert results == [IDENTITY] * 12 and len(seen) == 1, (c.name, len(seen), results[:2])
    for fail in [{"status": 503}, {"json": {"keys": ["invalid"]}}, dict(known, delay=.65),
                 dict(known, chunked=True), known]:
        with provider([fail]) as (url, seen):
            small = "keys" in fail.get("json", {}) and fail["json"].get("keys") == [old] and not fail.get("delay")
            start = time.monotonic()
            rejected = authenticate(c, [first()] * 8, jwksUri=url,
                                    jwksTimeoutMs=150 if fail.get("delay") else 2000, jwksMaxBytes=45 if small else 4096)
            elapsed = time.monotonic()-start
            assert rejected == [UNAVAILABLE]*8 and len(seen) == 1, (c.name, len(seen), rejected[:1])
            if fail.get("delay"):
                assert elapsed < .6, (c.name, elapsed)
    print("PASS", c.name, "rotation, cold single-flight, bounded downloads, timeout, backoff and fresh cache fallback", flush=True)


def introspection(c):
    def identity(kind, subject, authority, name=None, scopes=None):
        digest = base64.urlsafe_b64encode(hashlib.sha256(authority.encode()).digest()).decode().rstrip("=")
        ident = f"introspect-{kind}:{digest}:{subject}"
        return dict(id=ident, name=name or ident, scopes=scopes or [], anonymous=False)

    alice = dict(active=True, sub="shared", scope="catalog", username="Alice", aud=AUD)
    app = dict(active=True, client_id="shared", aud=[AUD], permissions=["orders"])
    responses = [alice, app, dict(app, username="Alice"), dict(app, username="Bob"),
                 dict(alice, active=False), dict(alice, aud="wrong"),
                 dict(active=True, sub="shared"), dict(active=True, aud=AUD)]
    with provider([{"json": e} for e in responses] + [{"status": 502}, {"status": 429}, {"status": 401}]) as (url, seen):
        out = authenticate(c, ["opaque/one+two"]*11, endpoint=url)
        assert out == [identity("user", "shared", url, "Alice", ["catalog"]),
                       identity("client", "shared", url, scopes=["orders"]),
                       identity("username", "Alice", url, "Alice", ["orders"]),
                       identity("username", "Bob", url, "Bob", ["orders"])] + [None]*4 + [
                           UNAVAILABLE, UNAVAILABLE, None], (c.name, out)
        assert seen == [("POST", "/provider", "Basic YXBwOnNlY3JldA==",
                        {"token": ["opaque/one+two"], "token_type_hint": ["access_token"]})] * 11
    with provider([{"json": alice}]) as (url, seen):
        options = dict(endpoint=url, clientId="a:b+c", clientSecret="p %:&+")
        first = authenticate(c, ["one"], **options)
        explicit = authenticate(c, ["two"], namespace="team-2", **options)
        assert first != out[:1] and first == [identity("user", "shared", url, "Alice", ["catalog"])]
        assert explicit == [identity("user", "shared", "team-2", "Alice", ["catalog"])]
        basic = base64.b64encode(b"a%3Ab%2Bc:p+%25%3A%26%2B").decode()
        assert [r[2] for r in seen] == ["Basic " + basic] * 2
    print("PASS", c.name, "introspection provider isolation, username fallback, encoded credentials and service outages", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("languages", nargs="*")
    options = parser.parse_args()
    rsa_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    keys = [pair(alg, "test-" + alg, rsa_key if alg[:2] in ("RS", "PS") else None)
            for alg in ("RS256", "ES256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES384", "ES512", "EdDSA")]
    with sessions(options.languages or list(COMMANDS)) as clients:
        for client in clients:
            client("open", store="memory", namespace="identity")
            signatures(client, keys)
            key_rotation(client, keys)
            introspection(client)
