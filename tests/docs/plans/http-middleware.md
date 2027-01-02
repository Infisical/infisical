# Blackbox test plan: HTTP middleware

Behaviour of the shared request pipeline (`backend/src/server/plugins/`, `backend/src/server/app.ts`) that
a client can observe. Each entry names the actor, the claim, and the rejection case. Tests that exist are
marked; the rest are to be written. Nothing here needs Postgres or Redis access.

## `suites/responseheaders` (harness.Shared)

| Test | Actor | Claim | Rejection / negative case |
|---|---|---|---|
| `TestResponseHeaders_BrowserPolicy` (exists) | anonymous | API and UI responses carry the browser policy headers | an API response carries no UI-only header |
| `TestResponseHeaders_SecurityHeaders` (exists) | anonymous | `GET /api/status` carries the helmet set: `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy: no-referrer`, `X-DNS-Prefetch-Control: off` and `Strict-Transport-Security` (sent over plain HTTP too) | no `X-Powered-By` |
| `TestResponseHeaders_RequestID` (exists) | anonymous | an error body carries a server-generated `reqId` (`req-` plus 14 alphanumerics); no `x-request-id` response header is sent | a client-sent `x-request-id` or `request-id` is not adopted |
| `TestCORS_AllowedOrigin` (exists for simple requests; preflight to be written) | browser on `SITE_URL` | a response carries `Access-Control-Allow-Origin: <SITE_URL>` and `Access-Control-Allow-Credentials: true`; preflight `OPTIONS /api/v1/auth/token` answers 204 with `Access-Control-Allow-Methods: GET,HEAD,POST` | another origin is never named in `Access-Control-Allow-Origin` (the header stays `SITE_URL`) |
| `TestETag_ConditionalGet` (exists) | org member (JWT) | a GET with a JSON body returns a strong `ETag`; repeating it with `If-None-Match` returns 304 with an empty body | a stale `If-None-Match` returns 200 with the body and an `ETag` |
| `TestTrailingSlash_Ignored` | org member | `GET /api/v1/organization/` answers exactly as `GET /api/v1/organization` | an unknown path returns the 404 error body (`error: "Not Found"`, with `documentationUrl`) |

## `suites/apidocs` (harness.Shared, new)

| Test | Actor | Claim | Rejection / negative case |
|---|---|---|---|
| `TestDocs_SwaggerUI` | anonymous | `GET /api/docs` returns the Swagger UI HTML; `/api/docs/static/swagger-ui-bundle.js`, `swagger-ui.css` and `swagger-initializer.js` return 200 with their content types; the initializer points at `./json` | `/api/docs/static/missing.js` is 404; `/api/docs/static/index.html` redirects (302) to `/api/docs/` |
| `TestDocs_SpecFormats` | anonymous | `/api/docs/json` is a valid OpenAPI 3 document and `/api/docs/yaml` parses to the same paths; both carry `ETag` and `Cache-Control`, and answer 304 to `If-None-Match` | `HEAD` returns headers and no body |
| `TestDocs_TagFilter` | anonymous | `/api/docs/json?tag=<slug>` contains only operations with that tag | an unknown tag returns 400 and the unfiltered spec is unaffected |
| `TestDocs_Compression` | anonymous | `Accept-Encoding: br` and `gzip` return the matching `Content-Encoding` and `Vary: Accept-Encoding` | `Accept-Encoding: identity` returns the plain body |
| `TestDocs_DefaultErrorResponses` | anonymous | an operation with a response schema documents 400, 401, 403, 404, 422 and 500 with `{reqId, statusCode, message, error}` | `/api/v1/scim/Users`, `/api/v1/cert-manager/acme/*` and `/api/v1/oauth/token` document none of them |
| `TestDocs_OperationIDs` | anonymous | every `operationId` the generated client in `tests/clients/api` calls is present in `/api/docs/json` | hidden routes are absent |

## `suites/requestparsing` (harness.Shared, new)

| Test | Actor | Claim | Rejection / negative case |
|---|---|---|---|
| `TestBody_FormURLEncoded` | anonymous | `POST /api/v1/oauth/token` accepts `application/x-www-form-urlencoded` | a form body missing a required field is a 422 `ValidationFailure`, and no token is issued |
| `TestBody_EmptyJSON` | org member | a POST with `Content-Type: application/json` and no body is read as `{}` | malformed JSON is a 400 and creates nothing |
| `TestBody_SCIMJSON` | SCIM token | `application/scim+json` is accepted on `/api/v1/scim/Users` | `text/plain` is a 415 and creates no user |
| `TestClientIP_TrustedProxy` | org member | with `TRUSTED_PROXY_CIDRS` covering the caller, the audit log of a request records the leftmost untrusted `X-Forwarded-For` address | from an untrusted peer the header is ignored and the socket address is recorded |

## `suitesisolated/ratelimit` (harness.Isolated, new: needs cloud production mode and changes instance config)

| Test | Actor | Claim | Rejection / negative case |
|---|---|---|---|
| `TestRateLimit_Headers` | org member | a read route returns `x-ratelimit-limit`, `x-ratelimit-remaining` and `x-ratelimit-reset` for its bucket (read 60 per minute by default) | an instance without the rate limiter sends none |
| `TestRateLimit_Exceeded` | org member | the request past the limit is a 429 `RateLimitExceeded` with `Retry-After` | another organization's member is not limited by it |
| `TestRateLimit_IdentityLogin` | machine identity | repeated universal-auth logins for one identity past the per-identity limit are refused with 429 | a different identity from the same IP still logs in |
| `TestSecretRead_OrgBudgetEnforce` | machine identity | with `SECRET_READ_ORG_BUDGET_MODE=enforce` and a budget of one credit, the list after the one that spends it is a 429 with `Retry-After` | `observe` mode refuses nothing; a single-secret read by name in its own folder is never refused |
| `TestSecretRead_ConcurrencyEnforce` | machine identity | with `SECRET_READ_CONCURRENCY_LIMIT_MODE=enforce` and a budget smaller than a second concurrent list, that list is a 503 `ServerBusy` with `Retry-After: 1` | a 304 (matching `If-None-Match`) is served while the budget is full |

## `suitesisolated/maintenance` (harness.Isolated, new: `MAINTENANCE_MODE=true`)

| Test | Actor | Claim | Rejection / negative case |
|---|---|---|---|
| `TestMaintenance_WritesRefused` | org member | a POST is a 400 with the maintenance message, and the resource is not created | GETs, `POST /api/v1/auth/universal-auth/login` and `/api/v1/auth/token/renew` still work |

## `suitesisolated/primaryforwarding` (harness.Isolated, new: two instances, one a read replica)

| Test | Actor | Claim | Rejection / negative case |
|---|---|---|---|
| `TestPrimaryForwarding_WritesReachPrimary` | org member | a POST sent to the secondary creates the resource, visible through the primary | a GET is served by the secondary (no forwarding header); with the primary down a write is a 5xx and nothing is created |

## Long-lived connections (`suites/requestparsing`)

| Test | Actor | Claim | Rejection / negative case |
|---|---|---|---|
| `TestTimeout_SSEOutlivesConnectionTimeout` | org member | an SSE subscription (`Accept: text/event-stream`) is still open after the 100 s request timeout | marked slow; an ordinary request is unaffected |
