# The generated client

Read this when a test needs an endpoint the client does not have.

Every call goes through `clients/api`. A route the client cannot reach is missing an
`operationId`; fix the router, not the test.

`clients/api` is a Go module of its own, required from `tests/go.mod` through a `replace`
to the folder, so `./...` leaves it out; `make lint` and `make test-unit` name it
explicitly. A new import in it goes in `clients/api/go.mod` (`go mod tidy` there), at the
version `tests/go.mod` already uses.

## How the client is built

| File | What it is |
|---|---|
| `oapi-codegen.yaml` | The operations to generate, and the generator's options |
| `overlay.yaml` | Fixes applied to the spec before generation (see below) |
| `templates/client-with-responses.tmpl` | Per operation: the response type and the methods that return it |
| `templates/client.tmpl` | Emits nothing; replaces oapi-codegen's raw client |
| `templates/request-bodies.tmpl` | Declares each request body as an alias of its `…JSONBody` type |
| `runtime.go` | Hand-written. The client type, request assembly, sending, decoding, the shared `Response` |
| `api.gen.go` | Generated. Never edit it by hand |

The templates emit only what differs between operations: the path, its parameters and its
bodies. Anything every operation does the same way belongs in `runtime.go`, with a test in
`runtime_test.go`, rather than in a template, where it would be repeated for every
operation.

Every response type embeds `Response`, which carries `Body`, `HTTPResponse`,
`StatusCode()` and the error bodies all routes share: `JSON400`, `JSON401`, `JSON403`,
`JSON404` and `JSON500` as `*ApiError`, and `JSON422` as `*ApiValidationError`, whose
`message` is a list of issues rather than a string. `overlay.yaml` points every route's
error responses at those two schemas, so they are generated once rather than per
operation. If you add a status there, add the field to `Response`;
`TestResponseCoversOverlayStatuses` fails until the two agree.

If the spec uses something `runtime.go` cannot send or decode (a cookie parameter, a
`text/plain` body), the template emits a call to the undefined
`clientTemplateCannotGenerate("...")`. Generation still succeeds, and the build error
names what is missing. Support it in `runtime.go` and the template together.

## Adding an endpoint

1. Add the `operationId` to `include-operation-ids` in `clients/api/oapi-codegen.yaml`.
2. Regenerate from this checkout's backend:

```bash
make generate-client
```

That builds the spec from the backend's route definitions (`npm run generate:openapi-spec`
in `backend/`), so nothing has to be running; it needs only `backend/node_modules`
(`npm ci` there). It is the same spec a development-mode server serves, with every route.

To generate from a running instance or a spec file instead, set `INFISICAL_OPENAPI_SPEC`
(`make generate-client INFISICAL_OPENAPI_SPEC=http://localhost:8080/api/docs/json`). The
instance must not run in production mode: the full spec is served only when `NODE_ENV` is
not `production` and `OPENAPI_FULL_SPEC=true`, and the harness container runs in production
mode, so generating against it silently drops operations.

Every listed operation is generated whether or not a test calls it, so
`TestLayout_EveryGeneratedOperationIsUsed` (in `harness/`) fails on an id no test uses.
Remove an id when you remove its last caller.

Enum constants always carry their type's name (`api.UpdateManySecretsV4JSONBodyModeUpsert`,
not `api.Upsert`). Without `always-prefix-enum-values` the generator prefixes a constant
only when another collides with it, so adding an operation could rename constants it
never touched.

## Keeping the client current

The `Generated client is up to date` check (in `run-blackbox-tests.yml`) runs
`make generate-client` on the PR and fails when the result differs from the committed
`api.gen.go`, so a change to a route the suites call ships with the regenerated client in
the same PR. It runs no Infisical, Postgres or Redis.

When it fails, run `make generate-client` and commit the result, or download the run's
`blackbox-client-<run id>` artifact and commit the `api.gen.go` in it. The check prints the
start of the diff. If it changes a type a test uses, fix the test in the same PR.

## Streaming responses

A call normally reads the whole body before returning. For an endpoint that answers with a
stream, such as server-sent events, pass a context from `api.WithUnreadBody`: the call
returns once the headers arrive, and `res.HTTPResponse.Body` is left open for you to read
and close. The same option hands back the raw response when a helper decodes a body
itself (`rawGet` in `suites/pki/syncs`).

## A body that does not decode

When a JSON body does not match its generated type, the call returns an
`*api.DecodeError` holding the status and the raw body, which the typed response has no
room for. Get it with `errors.AsType[*api.DecodeError](err)`; `pki.ReadResponse` uses it
so a poll stops on a malformed 200 instead of retrying.

Every response type satisfies `api.Responder`: `res.Base()` returns the embedded
`*api.Response`, for a helper that handles any operation's response.

## Unions

- **Union request bodies.** Build the body with its `From…N()` method and pass it to the
  typed `...WithResponse` call. `templates/request-bodies.tmpl` declares every request body
  as an alias of its `…JSONBody` type, so a union body keeps its `MarshalJSON`; oapi-codegen's
  own template declares a new type instead, which would send `{}`.
- **Union responses.** A response that can take more than one shape is generated as a
  union with one `As…N()` method per branch. Those methods only `json.Unmarshal`, so
  every one of them succeeds whichever branch the server sent, and the wrong one hands
  back zero values instead of an error. After unwrapping, require a field that only the
  expected branch carries before trusting the result.

## When the generated code does not compile

Some valid specs trip oapi-codegen bugs. The project permission schema is one: each rule's
`action` is "one action or a list of actions", and v2.8.0 names the list type and its item
type the same, so `createProjectRole` generates duplicate declarations.

Patch the spec before generation in `clients/api/overlay.yaml`
([OpenAPI Overlay](https://spec.openapis.org/overlay/v1.0.0.html)), not the backend:
the spec is correct, and every Node API consumer reads it.

- Narrow the action to the schema that fails. The existing one replaces only the
  `createProjectRole` body's permission items with a plain object, and the suite sends
  rules as JSON (`fixture.Permission` in `fixture/role.go`).
- Overlays are strict: an action whose target matches nothing fails generation, so a
  renamed route shows up instead of silently undoing the patch.
- Remove the action once an oapi-codegen release fixes the bug.

## Redirects and unauthenticated routes

Clients follow redirects by default. When the redirect is the outcome, such as an SSO
start or a SAML ACS answer, opt in to receiving it:

```go
browser := tn.Anonymous(t, infisical.NoRedirects()) // no token, tenant's rate-limit bucket
res, _ := browser.RedirectSamlByOrgSlugWithResponse(ctx, tn.OrgSlug, nil)
res.HTTPResponse.Header.Get("Location")
res.HTTPResponse.Cookies()
```

`tn.Client(t, token, infisical.NoRedirects())` does the same for a principal. Send a
cookie back with a per-call request editor rather than a cookie jar.
