import asyncio
import json
import os

ROOT = "/home/ubuntu/repos/infisical"
REPO = "Infisical/infisical"
BASE = "go-backend-rewrite"
MAX_ROUNDS = 3

UNITS = json.load(open(os.path.join(ROOT, "backend-go/port/units.json")))
SUITES = sorted(
    [f"suites/{d}" for d in os.listdir(os.path.join(ROOT, "tests/suites")) if os.path.isdir(os.path.join(ROOT, "tests/suites", d))]
    + [f"suitesisolated/{d}" for d in os.listdir(os.path.join(ROOT, "tests/suitesisolated")) if os.path.isdir(os.path.join(ROOT, "tests/suitesisolated", d))]
)
WAVES = [(0, "foundation"), (1, "platform"), (2, "product")]

COMMON = f"""You are one of many parallel agents rewriting the Infisical backend from TypeScript to Go.
Repository: {REPO}. Base branch: `{BASE}` (fetch and start from its latest commit). The Go code lives in `backend-go/`;
the TypeScript backend under `backend/` is the behavioral specification and must not be modified.

Read `backend-go/AGENTS.md` first and follow it exactly: chi + the typed-route helper (`internal/platform/httpx/route`),
domain packages `internal/domain/<product>/<capability>/{{models,store,service,handler,testing}}`, shared infrastructure in
`internal/platform/`, one self-registering `internal/server/wire_<capability>.go` per capability. The reference
implementation is `internal/domain/secretsmanager/secrettag` + `internal/server/wire_secrettag.go`. Older Go code under
`internal/services`, `internal/ee/services` and `internal/server/api` predates these conventions: reuse its logic, but new
code uses the new layout (move code rather than duplicating it when your unit owns it). `backend-go/port/units.json` lists
every unit and the TS paths each owns, so you can see who owns something you depend on.

Hard requirements:
- Observable behavior must match the TS backend: same URL paths (v1-v4, including deprecated aliases), methods, auth modes,
  request/response JSON field names and shapes, status codes, error names/messages, permission checks (same subject and
  action, same order relative to lookups), audit log events, rate-limit bucket, queue/cron side effects, resource limits.
  Use the same OpenAPI operationId as the TS route so the generated client in `tests/clients/api` keeps working.
- Reuse the existing Postgres schema (`internal/platform/pg/schema/baseline.sql`); never change the schema.
- Crypto uses the Go standard library; `golang.org/x/crypto` only where stdlib lacks the primitive.
- Every capability gets: models with invariants, a store interface + Postgres implementation + in-memory fake, a store
  contract test run against both (Postgres under the `integration` build tag via `internal/platform/pg/pgtest`), a service
  with an explicit `Deps` struct of small consumer-defined interfaces, typed-route handlers, and unit tests porting the TS
  `*.test.ts` cases plus rejection cases that assert state is unchanged.
- Developer experience matters: code a backend engineer can read top to bottom, no clever generics, no dead scaffolding,
  no stubs that return fake success. Anything you cannot finish must return a clear 501/`NotImplemented` error and be listed
  in `remaining`.
- To avoid merge conflicts with the other agents: only create or edit files inside the packages your unit owns and your
  own `wire_*.go` files. If you must touch a shared file (another unit's package, `internal/server/server.go`, `go.mod`),
  keep the edit minimal and additive and list it in `shared_changes`.
- `go build ./...`, `go vet ./...` and `go test ./internal/...` must pass in `backend-go/` before every push, and the store
  contract tests must pass with `-tags integration` (Docker is available for testcontainers).
- Commit in small steps and push to your branch frequently so work survives interruptions. The pre-commit hook runs a
  secret scan; never commit credentials. Do not open a pull request, do not merge, do not push to `{BASE}`, and do not
  touch `backend/package-lock.json` or `frontend/package-lock.json`.
- Nobody is available to answer questions: never stop to ask or wait for a reply. Make the decision that best preserves
  TS behavior, note it in your summary, and always finish by submitting the structured output.
- Email templates stay simple: plain Go `html/template` files, no React or Node pre-render step.
"""

PORT_SCHEMA = {
    "type": "object",
    "properties": {
        "branch": {"type": "string"},
        "complete": {"type": "boolean", "description": "true only if every route and behavior the unit owns is ported and tested"},
        "remaining": {"type": "array", "items": {"type": "string"}, "description": "concrete things not yet ported; empty when complete"},
        "shared_changes": {"type": "array", "items": {"type": "string"}},
        "summary": {"type": "string"},
    },
    "required": ["branch", "complete", "remaining", "summary"],
}

INTEGRATE_SCHEMA = {
    "type": "object",
    "properties": {
        "head": {"type": "string", "description": f"commit SHA of {BASE} after pushing"},
        "merged": {"type": "array", "items": {"type": "string"}},
        "not_merged": {"type": "array", "items": {"type": "string"}, "description": "branch: reason"},
        "summary": {"type": "string"},
    },
    "required": ["head", "merged", "not_merged", "summary"],
}


def unit_prompt(unit, round_index, remaining):
    branch = f"go-port/{unit['name']}"
    if round_index == 0:
        start = f"Create branch `{branch}` from the latest `{BASE}`."
    else:
        start = (
            f"This is continuation round {round_index + 1}. Branch `{branch}` already holds earlier work on this unit: check it "
            f"out, merge the latest `{BASE}` into it, and finish what is left. The previous agent reported these as remaining:\n"
            + json.dumps(remaining, indent=1, sort_keys=True)
            + "\nVerify that list against the code rather than trusting it."
        )
    return (
        COMMON
        + f"\nYour unit: `{unit['name']}`.\nTS specification paths you own (read all of them, including their tests):\n"
        + "\n".join(f"- {p}" for p in unit["spec"])
        + (f"\nScope notes: {unit['note']}" if unit["note"] else "")
        + f"\n\n{start}\n\n"
        "Work in priority order: the pieces other units depend on first, then the most-used routes, then the long tail "
        "(providers, deprecated aliases). When the unit depends on something another unit owns that is not on the base "
        "branch yet, declare the small interface you need in your service package, and in your wire file satisfy it with an "
        "adapter that either calls the existing Go code or queries the tables directly, marked `TODO(port): <unit>`.\n\n"
        f"When done (or when you cannot make further progress), push `{branch}` and report: the branch, whether the unit is "
        "complete, a precise `remaining` list (route or behavior per entry; empty only if truly complete), any "
        "`shared_changes`, and a short summary."
    )


async def port_unit(unit, phase):
    remaining, last = [], None
    for round_index in range(MAX_ROUNDS):
        try:
            # No soft time limit: a unit is many hours of work, well past the 60 minute maximum.
            last = await agent(
                unit_prompt(unit, round_index, remaining),
                phase=phase,
                schema=PORT_SCHEMA,
                label=f"{unit['name']}#{round_index + 1}",
                repos=[REPO],
            )
        except WorkflowAgentError as err:
            log(f"{unit['name']} round {round_index + 1} failed: {err}")
            if "usage_limit" in str(err):
                # Retrying cannot help; stop the run so it can be resumed once the limit is raised.
                raise
            continue
        if last["complete"] and not last["remaining"]:
            break
        if round_index > 0 and last["remaining"] == remaining:
            log(f"{unit['name']}: no progress between rounds, stopping")
            break
        remaining = last["remaining"]
    result = {"unit": unit["name"], "branch": f"go-port/{unit['name']}", "complete": False, "remaining": ["agent failed"], "shared_changes": []}
    if last:
        result.update({k: last.get(k, result.get(k)) for k in ("complete", "remaining", "shared_changes")})
    log(f"{unit['name']}: complete={result['complete']} remaining={len(result['remaining'])}")
    return result


async def integrate(stage, results):
    branches = sorted(r["branch"] for r in results)
    notes = {r["branch"]: r.get("shared_changes") or [] for r in results}
    return await agent(
        f"You are the integrator for the Go rewrite of the Infisical backend. Repository: {REPO}. Read `backend-go/AGENTS.md`.\n"
        f"Stage: {stage}. Merge each of these branches into `{BASE}` (git merge, keep history; skip a branch that does not "
        "exist on the remote):\n"
        + json.dumps(branches, indent=1)
        + "\nShared-file edits each branch declared:\n"
        + json.dumps(notes, indent=1, sort_keys=True)
        + "\nResolve conflicts by keeping both sides' behavior; when two branches define the same helper or package, keep "
        "one implementation, move callers to it and delete the duplicate. Where a branch left a `TODO(port): <unit>` adapter "
        "and that unit's real service is now present, replace the adapter with a `Resolve` of the real service. After each "
        "merge run `go mod tidy`, `go build ./...`, `go vet ./...` and `go test ./internal/...` in `backend-go/`, and fix what "
        "broke. Do not delete tests to get green and do not modify `backend/`. At the end also run the integration-tagged "
        f"store contract tests and boot the binary against a fresh Postgres + Redis to confirm it starts and serves "
        f"`/api/status` and `/api/docs/json`. Push `{BASE}` after every successful merge (normal push, never force). Do not "
        "open a pull request. Report the final head SHA, the merged branches, and each branch not merged with the reason.",
        phase="integrate",
        schema=INTEGRATE_SCHEMA,
        label=f"integrate-{stage}",
        repos=[REPO],
    )


VERIFY_SCHEMA = {
    "type": "object",
    "properties": {
        "branch": {"type": "string"},
        "passed": {"type": "integer"},
        "failed": {"type": "integer"},
        "failing": {"type": "array", "items": {"type": "string"}, "description": "test name: cause, for tests still failing"},
        "summary": {"type": "string"},
    },
    "required": ["branch", "passed", "failed", "failing", "summary"],
}


def verify_prompt(suite, round_index):
    branch = "go-fix/" + suite.replace("/", "-")
    return (
        COMMON
        + f"\nYour job is verification, round {round_index + 1}: make the blackbox suite `tests/{suite}` pass against the Go "
        "backend. Read `tests/AGENTS.md` and `tests/docs/debugging.md`. Build the Go image with `make image` in `backend-go/` "
        "and run the suite with `INFISICAL_TEST_IMAGE=<that image>` (`make up`, then `go test ./"
        + suite
        + "/... -count=1` in `tests/`). For every failure, find the difference from the TS behavior and fix the Go code (any "
        "package; keep edits minimal). Never edit the tests, the harness or `backend/` to get green; a test that also fails "
        "against the TS image is reported, not fixed. "
        f"Work on branch `{branch}` created from the latest `{BASE}` (if the branch exists, check it out and merge `{BASE}`). "
        "Push it and report pass/fail counts from your final run and each still-failing test with its cause."
    )


async def verify_suite(suite, round_index):
    try:
        res = await agent(verify_prompt(suite, round_index), phase="verify", schema=VERIFY_SCHEMA, label=f"{suite}#{round_index + 1}", repos=[REPO])
    except WorkflowAgentError as err:
        log(f"verify {suite} failed: {err}")
        if "usage_limit" in str(err):
            raise
        return {"suite": suite, "branch": "go-fix/" + suite.replace("/", "-"), "failed": -1, "failing": [str(err)], "shared_changes": []}
    res.update({"suite": suite, "shared_changes": []})
    log(f"verify {suite}: passed={res['passed']} failed={res['failed']}")
    return res


async def main():
    phases = [
        {"title": title, "detail": f"port wave {wave} units, up to {MAX_ROUNDS} rounds each",
         "labels": [f"{u['name']}#1" for u in UNITS if u["wave"] == wave]}
        for wave, title in WAVES
    ]
    phases.append({"title": "integrate", "detail": f"merge unit branches into {BASE} and keep it green"})
    phases.append({"title": "verify", "detail": "run each tests/ blackbox suite against the Go image and fix failures"})
    await register_workflow({
        "name": "infisical-go-rewrite",
        "description": "Port the Infisical TypeScript backend to Go in waves, integrating and verifying after each",
        "product": "Infisical backend (backend-go/)",
        "subscribe": "refresh",
        "phases": phases,
    })

    report = {}
    for wave, title in WAVES:
        units = [u for u in UNITS if u["wave"] == wave]
        log(f"wave {wave} ({title}): {len(units)} units")
        results = await parallel([(lambda u=u: port_unit(u, title)) for u in units])
        report[title] = results
        merged = await integrate(title, results)
        log(f"wave {wave} integrated at {merged['head']}; not merged: {merged['not_merged']}")

    for round_index in range(2):
        pending = SUITES if round_index == 0 else [r["suite"] for r in results if r["failed"] != 0]
        if not pending:
            break
        results = await parallel([(lambda s=s: verify_suite(s, round_index)) for s in pending])
        merged = await integrate(f"verify-{round_index + 1}", results)
        log(f"verify round {round_index + 1} integrated at {merged['head']}")
        report[f"verify-{round_index + 1}"] = results

    incomplete = {r["unit"]: r["remaining"] for t in ("foundation", "platform", "product") for r in report[t] if not r["complete"]}
    failing = {r["suite"]: r["failing"] for r in results if r.get("failed")}
    log("FINAL incomplete units: " + json.dumps(incomplete, sort_keys=True))
    log("FINAL failing suites: " + json.dumps(failing, sort_keys=True))


asyncio.run(main())
