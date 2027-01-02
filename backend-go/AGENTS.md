# backend-go

Go rewrite of the Infisical backend. The TypeScript backend under `backend/` is the behavioural
spec: routes (v1-v4), auth headers, status codes, error bodies and JSON field names must match it
exactly, because the existing frontend, CLI, SDKs and the blackbox suite in `tests/` are the clients.

Decisions that are settled: chi on `net/http` with the typed-route helper below (no oapi-codegen for
new code); stdlib crypto (`golang.org/x/crypto` only where stdlib lacks a primitive); one binary that
embeds the Vite frontend; the existing Postgres schema, unchanged.

## Commands

```
make build             # build ./infisical
make test-unit         # go test ./internal/... (no Docker)
make test-integration  # -tags integration: store contract tests + ./tests (Postgres via testcontainers,
                       # or TEST_DB_CONNECTION_URI to reuse a running one)
make lint              # must pass
make schema-dump PG_CONTAINER=<name>   # refresh internal/platform/pg/schema after TS migrations change
```

## Layout

```
cmd/infisical/                 entry point
internal/platform/             shared infrastructure, no business rules
  httpx/route/                 typed-route helper + OpenAPI generation
  httpx/ (errors.go)           error body writer      httpx/middleware/  CORS, security headers, ...
  auth/ auth/apiauth/          actor model, token validation
  permission/                  CASL rule engine and permission resolution
  pg/ (qb, sqln, pglock)       pgx pools and query helpers
  pg/schema/                   embedded baseline schema     pg/pgtest/  Postgres for tests
  errutil/ config/ keystore/ queue/ audit/ crypto/ requestid/ logutil/
internal/domain/<product>/<capability>/
  models/    types + invariants (pure, no I/O)
  store/     Store interface + Postgres implementation
  service/   business rules, explicit Deps
  handler/   HTTP routes (typed-route declarations) + wire types
  testing/   package <capability>test: in-memory FakeStore + RunStoreContract
internal/server/               composition root: builds stores, services, handlers, mounts routes
```

`<product>` mirrors `backend/src/domains/`: `platform`, `kms`, `secretsmanager`, `certificates`,
`pam`, `agentvault`, `iac`. `internal/domain/secretsmanager/secrettag` is the reference
implementation; copy its shape. `internal/services/` and `internal/server/api/` are the older
oapi-codegen code being migrated; do not add to them.

## Typed routes (`internal/platform/httpx/route`)

A route is a value, read top to bottom like a Fastify route object:

```go
type createReq struct {
	ProjectID string `path:"projectId"`
	Limit     int    `query:"limit" default:"20" validate:"max=100"`
	Body      struct {
		Slug  string `json:"slug" validate:"required,max=64" doc:"The slug of the tag to create."`
		Color string `json:"color"`
	}
}
type tagRes struct {
	Tag Tag `json:"tag"`
}

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[createReq, tagRes]{
		Method:      http.MethodPost,
		Path:        "/{projectId}/tags",            // chi pattern, relative to the mount prefix
		OperationID: "createSecretTag",              // same operationId as the TS route
		Tags:        []string{"Folders"},
		RateLimit:   route.WriteLimit,               // readLimit/writeLimit/secretsLimit/... in TS
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken), // verifyAuth([...])
		Handler: func(ctx context.Context, req *createReq) (*tagRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			...
		},
	})
}
```

- **Request struct tags**: `path:"x"`, `query:"x"`, `header:"X"`, and a field named `Body` for the JSON
  body. `default:"..."` fills an absent query/header. Pointer fields are optional. Slices in the query
  accept repeated keys and comma lists. Every field needs one of these tags; a missing one panics at boot.
- **Validation**: `validate:"..."` (go-playground/validator) for shape; `Route.Validate` for rules tags
  cannot express. Both produce `422 {"error":"ValidationFailure","message":[{code,message,path}]}`, the
  Zod issue shape clients already parse. From your own code return `errutil.Invalid("msg", "field")`.
- **Response**: returned struct is JSON-encoded with `Status` (default 200). json tags are the API
  contract: copy names and nullability from the TS Zod response schema (`*T` without `omitempty` for a
  nullable field, `omitempty` only where TS omits the key). `route.Empty` for no input/no body.
  Implement `route.Responder` on the response type for redirects, files, or non-JSON bodies.
- **Auth**: `route.Auth(modes...)`; `route.AuthNoOrg(...)` for `verifyAuth(..., { requireOrg: false })`;
  leave `Auth` zero for a public route. The actor is read with `auth.IdentityFromContext(ctx)`.
- **Escape hatches**: `route.Request(ctx)` / `route.ResponseWriter(ctx)` for cookies and headers;
  `r.Mux()` for WebSocket and streaming handlers (`github.com/coder/websocket`).
- **Mounting**: `r.Route("/api/v1/projects", func(r *route.Router) { h.Register(r) })`.
- **OpenAPI** is generated from the declarations (`Spec.Document`): `doc:"..."` is the description,
  `enum:"a,b"` the allowed values, `Hidden: true` mirrors `schema.hide`. Never hand-write a spec.
- Empty bodies decode as `{}`, and `application/scim+json` is accepted, matching the Fastify parsers.

## Errors

Return `*errutil.Error` (`errutil.BadRequest`, `NotFound`, `Forbidden`, `Unauthorized`, `Conflict`,
`RateLimit`, ...). The body is `{reqId, statusCode, message, error, details?}`; the `error` name and
message text must match the TS error (clients and tests assert on them). 5xx messages are masked as
"Something went wrong". Wrap causes for the log, never for the client:
`errutil.DatabaseErr("Failed to load").WithErrf("pkg.Func(arg=%s): %w", arg, err)`.

## Domain package rules

- **models**: plain structs and invariant functions. No pgx, no HTTP, no JSON tags.
- **store**: one `Store` interface per capability. Lookups return `(nil, nil)` when absent. The
  Postgres implementation uses raw SQL with `pgx.NamedArgs` through `pg.DB` (`Primary()` for writes and
  read-your-write checks, `Replica()` for reads); columns are the existing camelCase names, quoted.
  Wrap errors with `errutil.DatabaseErr`. No business rules in SQL beyond what the TS DAL does.
  Multi-statement writes take a `pgx.Tx` via a `WithTx`-style method on the store.
- **service**: `New(ctx, logger, *Deps)`. `Deps` lists every dependency; dependencies owned by another
  domain are small interfaces declared here (consumer-defined), so tests pass fakes and the composition
  root passes the real service. Every method takes `ctx` and the actor first. Permission checks live
  here, in the same order as the TS service (the order decides 403 vs 404).
- **handler**: wire types + route declarations only. Convert models to wire types explicitly.
- **testing** (package `<capability>test`): `FakeStore` (in-memory, mutex-guarded) and
  `RunStoreContract(t, store, fixtures)`. The contract runs against the fake in a unit test and against
  Postgres in `store/postgres_test.go` (`//go:build integration`, `pgtest.New(t)`). Service tests use
  the fake and assert rejections leave state unchanged.
- Port the TS test suite for the capability alongside (unit tests next to the code).
- Logger via constructor, never `slog.Default()`. No `//nolint` without a reason. Test names
  `Test<Function>_<Scenario>`. Comments only where the code cannot say it.

## Wiring (`internal/server`)

Each capability owns one file, `internal/server/wire_<capability>.go`, which registers itself in
`init()`. Nothing shared is edited to add a domain, so parallel work does not conflict.
`wire_secrettag.go` is the reference.

```go
func init() {
    var handler *tagshandler.Handler
    RegisterDomain(Domain{
        Name: "secretsmanager/secrettag",
        Build: func(ctx context.Context, w *Wiring) error { // construct store + service
            svc := tagsservice.New(ctx, w.Logger, &tagsservice.Deps{...})
            Provide(w, "secretsmanager/secrettag", svc)     // optional: share with other domains
            handler = tagshandler.New(svc)
            return nil
        },
        Mount: func(w *Wiring) { w.Router.Route("/api/v1/projects", handler.Register) },
    })
}
```

- Every `Build` runs before any `Mount`; `Build` order is undefined.
- Adapters that satisfy a service's `Deps` interfaces (permission, limits, cache) live in the wire file.
- To use another domain's service, declare a small interface in your service package and fill it
  with an adapter that calls `Resolve[T](w, "<name>")` lazily (at `Mount` or request time, never in
  `Build`). If the other domain is not ported yet, query its tables from your own store instead and
  leave a `TODO(port): <domain>` comment.

## Porting a capability (checklist)

1. Read the TS spec: `backend/src/domains/<product>/<capability>/` and the legacy
   `backend/src/services/`, `backend/src/ee/services/` dirs, plus its router(s) under
   `backend/src/server/routes/` and `backend/src/ee/routes/`.
2. models → store (+ fake + contract) → service (+ tests) → handler.
3. Wire it in its own `internal/server/wire_<capability>.go` (see Wiring), mounting at the same URL
   prefix as the TS router. Do not edit shared server files.
4. `make test-unit lint`, then the store contract with `-tags integration`.
5. Run the matching `tests/suites/<area>` blackbox tests against the Go image when they exist.
