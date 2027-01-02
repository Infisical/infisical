#!/usr/bin/env python3
"""Diff the TS backend's route table against the Go backend's.

Inputs are the two /api/docs/json documents (OPENAPI_FULL_SPEC=true, development mode, so TS
includes hidden routes). Path params are normalized ({id}, :id -> {}), trailing slashes dropped.
Caveat: a TS route registered without a `schema` never reaches the spec; grep the source for those.

usage: routediff.py ts.json go.json [--out report.md]
"""
import json, re, sys
from collections import defaultdict

METHODS = {"get", "post", "put", "patch", "delete", "head", "options"}

def ops(path):
    spec = json.load(open(path))
    out = {}
    for p, item in spec.get("paths", {}).items():
        norm = re.sub(r"\{[^}]+\}|:[A-Za-z0-9_]+", "{}", p).rstrip("/") or "/"
        for m in item:
            if m.lower() in METHODS:
                out[(m.upper(), norm)] = p
    return out

def area(path):
    parts = [x for x in path.split("/") if x and x != "{}"]
    # /api/v1/<area>/...
    return "/".join(parts[1:3]) if len(parts) >= 3 else "/".join(parts)

def main():
    ts, go = ops(sys.argv[1]), ops(sys.argv[2])
    out = sys.argv[sys.argv.index("--out") + 1] if "--out" in sys.argv else None
    missing = sorted(set(ts) - set(go), key=lambda k: (k[1], k[0]))
    extra = sorted(set(go) - set(ts), key=lambda k: (k[1], k[0]))
    by_area = defaultdict(list)
    for k in missing:
        by_area[area(k[1])].append(k)
    lines = [f"# Route coverage: {len(set(ts) & set(go))}/{len(ts)} TS operations present in Go "
             f"({100 * len(set(ts) & set(go)) / max(len(ts), 1):.1f}%)", "",
             f"- TS operations: {len(ts)}", f"- Go operations: {len(go)}",
             f"- Missing in Go: {len(missing)}", f"- In Go but not TS: {len(extra)}", "",
             "## Missing by area", "", "| Area | Missing |", "|---|---:|"]
    for a, ks in sorted(by_area.items(), key=lambda x: -len(x[1])):
        lines.append(f"| {a} | {len(ks)} |")
    lines += ["", "## Missing operations", ""] + [f"- {m} {ts[(m, p)]}" for m, p in missing]
    lines += ["", "## In Go but not in TS", ""] + [f"- {m} {go[(m, p)]}" for m, p in extra]
    text = "\n".join(lines) + "\n"
    if out:
        open(out, "w").write(text)
    print("\n".join(lines[:8]))

if __name__ == "__main__":
    main()
