#!/usr/bin/env python3
"""A License Server that entitles every org to the features the user-federation routes gate on.

Both backends of port/shadowdiff read their plan from it, so the parity script can reach the
happy paths (SAML, OIDC, LDAP, SCIM, GitHub org sync). Start it before port/shadowdiff/run.sh:

    python3 port/parity/user-federation-license.py &
    LICENSE_SERVER_URL=http://127.0.0.1:4300 LICENSE_KEY=parity-license port/shadowdiff/run.sh
"""
import base64, json, sys, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

FEATURES = ["saml_sso", "oidc_sso", "ldap", "scim", "github_org_sync", "groups", "enforce_google_sso",
            "enforce_mfa", "sso_enforcement", "rbac", "audit_logs", "sub_organization"]
LIMITS = ["read_rate_limit", "write_rate_limit", "secrets_rate_limit", "max_identity_limit", "audit_retention_days"]


def b64(raw):
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


class Handler(BaseHTTPRequestHandler):
    def answer(self, body):
        raw = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_POST(self):
        self.rfile.read(int(self.headers.get("content-length") or 0))
        if self.path.startswith("/api/auth/v1/license-login"):
            # Unsigned: the instance only reads exp.
            claims = json.dumps({"lic": self.headers.get("X-API-KEY"), "exp": int(time.time()) + 3600}).encode()
            return self.answer({"token": b64(b'{"alg":"none","typ":"JWT"}') + "." + b64(claims) + ".fake"})
        self.answer({"accepted": 0, "results": []})

    def do_GET(self):
        if "/entitlements" in self.path:
            features = {name: {"value": True} for name in FEATURES}
            features.update({name: {"value": 1000000} for name in LIMITS})
            return self.answer({"slug": "enterprise", "features": features, "products": []})
        if self.path.startswith("/v1/cloud/blocklist"):
            return self.answer({"entries": [], "request_id": "parity"})
        self.answer({})

    def do_DELETE(self):
        self.answer({})

    def log_message(self, *_):
        pass


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 4300
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
