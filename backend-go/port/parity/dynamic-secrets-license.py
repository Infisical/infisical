#!/usr/bin/env python3
"""The user-federation parity License Server, also entitling orgs to dynamic secrets.

    python3 port/parity/dynamic-secrets-license.py &
    LICENSE_SERVER_URL=http://127.0.0.1:4300 LICENSE_KEY=parity-license port/shadowdiff/run.sh
"""
import importlib.util, os, sys
from http.server import ThreadingHTTPServer

spec = importlib.util.spec_from_file_location(
    "license", os.path.join(os.path.dirname(__file__), "user-federation-license.py"))
license = importlib.util.module_from_spec(spec)
spec.loader.exec_module(license)
license.FEATURES.append("dynamic_secret")

if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 4300
    ThreadingHTTPServer(("127.0.0.1", port), license.Handler).serve_forever()
