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

## Domain modeling

The TS backend is the spec for **behavior** (routes, wire shapes, status codes, messages, side effects, SQL
effects). It is not the spec for how the Go code is shaped. Much of the TS code is legacy (`src/services/`,
`*-fns.ts`, bare `T<Thing>` row types); `backend/src/domains/AGENTS.md` describes where it is heading, and the Go
code starts there. There is no single right model: decide what makes the capability easiest to read and hardest to
misuse, and write the reasoning in the capability's package doc comment when it is not obvious. For what a
feature means to a user, read the product docs in `docs/` (published at https://infisical.com/docs).

- **Model the concept, not the table.** One model per entity even when it spans several tables; several small
  value types when one row mixes concepts (a secret's key, its value reference, its reminder). A read-only shape
  with no rules (a count, a list row) stays a plain struct.
- **Rich models.** The model is the only code that reads its own fields to decide something. Fields are
  unexported; construct with `New<Entity>(...)` (validates, returns an error) and `Restore<Entity>(record)`
  (trusts stored data, used only by stores). Expose getters for data with no rule attached and one method per
  change named for the intent (`membership.Deactivate()`), never a setter or a generic `Update(patch)`.
  A service that branches on a model's field is a missing model method.
- **Where a rule goes.** Needs only the entity's own fields: a model method. Needs other rows of this domain:
  the service loads them through the store, then asks the model. Needs another domain's value: the service reads
  it first and passes it in.
- **One owner for every rule, type and limit.** Import it from its owner; never restate a shape or a number.
  Checks that always run together are one method.
- **States are types.** A fixed set is a named string type with constants and an exhaustive `switch`; transitions
  are model methods that refuse illegal moves.
- Models never see a store, a cache, a transaction, `context.Context` or HTTP.

## Idiomatic Go, not translated TypeScript

Port the behavior; write the code the way a Go reader expects it.

- **Errors are values.** Return `error` last and handle it where it happens; no panics for expected failures, no
  sentinel "result" structs that mimic thrown exceptions. Wrap with `%w` and add what was being done.
- **Small interfaces, declared by the consumer.** One to three methods, named for what the consumer needs. Do not
  mirror a TS `TFooService` type with an interface listing every method of the implementation.
- **Zero values and plain structs first.** No builder chains, no options objects with twenty optional fields;
  a struct literal for inputs, functional options only where a constructor really has optional knobs.
- **No generics or reflection where a concrete type reads better.** Generics are for containers and helpers
  used by many types (`pgtx.Runner[S]`, `route.Route[Req, Res]`), not for a single call site.
- **`context.Context` is the first parameter of anything that does I/O** and carries cancellation and request
  values only, never dependencies or optional arguments.
- **Concurrency is explicit.** A TS `Promise.all` becomes `errgroup` with a bound on parallelism; a fire-and-forget
  promise becomes a queue job or a goroutine whose lifetime something owns. Never leak a goroutine.
- **Enumerations** are a named type with constants (and an exhaustive `switch`), not a map of strings.
- **Getters only where a rule needs the field hidden.** `tag.Slug()`, not `tag.GetSlug()`; a rule-free shape is a
  struct with exported fields.
- **Names**: short package names without underscores, no stutter (`secrettag.Service`, not
  `secrettag.SecretTagService`), receivers of one or two letters, acronyms upper-case (`ID`, `URL`, `KMS`).
- **Nullable columns** are pointers or `pgtype`/`sql.Null*` at the store boundary; decide per field whether the
  model needs to tell "absent" from "empty" and do not carry `null | undefined` distinctions the API never shows.
- **JSON wire shapes** live in the handler and match the TS response byte for byte where clients can tell
  (field names, `null` vs omitted, empty array vs `null`, timestamp format). That is the one place TS shape wins.
- Prefer the standard library; add a dependency only when it replaces real work.

## Data access

- **Stores take a connection, not the database**: `NewPostgres(conn pgtx.Conn)`. Fetches (`Find*`, `List*`,
  `Count*`) query `conn.Reader(pgtx.Replica)`; writes, deletes and lock-taking reads query `conn.Writer()`.
  A read that must see a write just made, or that guards a write, uses `conn.Reader(pgtx.Primary)` or runs in
  the transaction. Say why in a one-line comment.
- **Stores return models** built with `Restore<Entity>`, never rows. Row structs stay private to the store.
- **A store never opens a transaction and never returns an error for a missing row** (`(nil, nil)`); the service
  turns that into `errutil.NotFound` naming the resource and id.
- **The service decides the transaction.** A use case that writes more than one row takes a
  `pgtx.Runner[Stores]` in its `Deps` and calls `Run` once; the work receives stores bound to that transaction.
  Helpers shared between use cases take the stores, never the runner, so they cannot open a second transaction.

  ```go
  type Stores struct { Tags store.Store; Links store.LinkStore }

  err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
      if err := st.Tags.Delete(ctx, id); err != nil { return err }
      tx.AfterCommit(func(ctx context.Context) { s.deps.Cache.Invalidate(ctx, projectID) })
      return st.Links.DeleteByTag(ctx, id)
  })
  ```

  The composition root builds it with `pgtx.NewRunner(db, func(c pgtx.Conn) Stores {...})`; unit tests use
  `pgtx.NewInMemoryRunner` over the fakes, which restores their state when the work fails.
- **Inside `Run`**: no call to another service's public method (it would take a second connection), no network
  or HSM call, no call into another domain. Read what you need from other domains before `Run`; notify them, write
  audit logs, and touch caches or process state in `tx.AfterCommit`.
- **Across domains**: a domain writes only its own tables and reaches another domain only through that
  domain's service interface. Domains do not share a transaction unless the TS spec does so for that exact case
  (KMS key creation with a project, events, approvals); then pass the `*pgtx.Tx` and use `Within(tx)`.
- Take locks in one order (org, project, then resource) and only inside `Run`.
- Never bind a list that grows with an org one parameter per item: pass it as one array (`= ANY(@ids)`) or
  select it in a subquery.
- Replacing a value others may change: compare and swap (`UPDATE ... WHERE value = @expected`; no row is a
  conflict). Create-on-first-use: `INSERT ... ON CONFLICT DO NOTHING`, and the loser reads the winner's row.

## Outbound connections (SSRF)

Any address a user or admin configured (webhook URL, app connection host, database or LDAP server, OIDC issuer,
JWKS URL, ACME directory, log stream endpoint) is untrusted. The TS backend defends each call site by validating
the URL and then pinning the resolved IP into the client. The Go backend does not validate URLs at call sites at
all: it connects through `internal/platform/egress`, whose dialer checks the IP **the socket is about to connect
to**, on every connection. DNS rebinding, redirects, odd IP spellings and libraries that resolve the host
themselves all end at that same check, so there is no validate-then-connect gap.

- Build one `egress.Policy` per feature in the composition root from the instance settings
  (`ALLOW_INTERNAL_IP_CONNECTIONS`, the per-feature `*_ALLOW_INTERNAL_IP` flags, development mode) and pass it in
  `Deps`. `AllowInternal` never comes from request input.
- HTTP: `policy.HTTPClient(timeout)`. It ignores proxy env vars, refuses `user:pass@` URLs, limits redirects and
  caps the response body (`egress.ErrResponseTooLarge`).
- Everything else: give the client `policy.DialContext` (pgx `ConnConfig.DialFunc`, go-ldap `DialWithDialer`,
  `ssh.NewClientConn` over a dialed conn, redis `Dialer`, gRPC `WithContextDialer`, `tls.Client` over a dialed
  conn). A vendor SDK gets the policy's `*http.Client`; if an SDK cannot take a client or a dialer, do not use
  it for user-configured hosts.
- A connection that goes through an Infisical gateway or relay dials the gateway, not the target, and is exempt:
  the gateway enforces its own rules.
- Map `errors.Is(err, egress.ErrBlocked)` to the message the TS backend sends ("Local IPs not allowed as URL")
  where a client can see it.
- Domain code must not use `http.Get`, `http.DefaultClient`, `net.Dial` or `tls.Dial`; `forbidigo` enforces it
  under `internal/domain/`. Fixed first-party or vendor endpoints (the license server, a cloud API at its
  public hostname) also go through a policy client so there is one rule to remember.
- Shape checks that are about the API contract, not safety (an Azure Key Vault URL must be
  `https://<name>.vault.azure.net`), stay as plain validation in the model.

## Domain package rules

- **models**: see "Domain modeling". No pgx, no HTTP, no JSON tags.
- **store**: one `Store` interface per capability. Lookups return `(nil, nil)` when absent. The
  Postgres implementation uses raw SQL with `pgx.NamedArgs` through a `pgtx.Conn` (see "Data access"); columns are the existing camelCase names, quoted.
  Wrap errors with `errutil.DatabaseErr`. No business rules in SQL beyond what the TS DAL does.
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
6. **Prove parity with shadowdiff** (required before reporting a unit complete). Start both backends and
   the differential proxy with `PG_ADMIN_URI=... REDIS_URL=... port/shadowdiff/run.sh`, then send
   every route your unit owns through `http://127.0.0.1:8080`: the happy path, each rejection (missing
   token, wrong actor, invalid body, not found), and the reads that show the write took effect. The proxy
   returns the TS response and diffs Go against it (status, content type, cookies, every JSON field;
   generated IDs, tokens and timestamps are matched, not ignored). Drive it with a script committed
   under your capability's `testing/` dir or `backend-go/port/parity/<unit>.sh`, so it can be re-run.
   Done means `.shadow/diffs.jsonl` has no entry for your routes, or each remaining one is a deliberate
   difference listed in your summary with the reason. `python3 port/routediff.py` against both
   `/api/docs/json` documents (`OPENAPI_FULL_SPEC=true`) must also show none of your TS routes missing.
