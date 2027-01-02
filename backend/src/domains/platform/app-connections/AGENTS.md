# App Connections

Owns stored creds for external services: `app_connections`, their rotation schedules
(`app_connection_credential_rotations`), bring-your-own GitHub Apps (`github_apps`,
`/api/v1/github-apps`) and their link rows (`github_app_connections`), the provider catalog, and the code that talks
to each provider. The instance's default GitHub App is env config (Instance Config Core), not a row.

`appConnectionsInstanceCountService` gives instance-wide connection totals.

## Rules for code outside this domain

- Import from `@app/domains/platform/app-connections/ce/module` only (Chef, OCI and OracleDB come from
  `@app/domains/domains`, which re-exports `ee/module`). Never reach into a file inside the domain. Stores, the
  cipher, the decrypt helpers, the rotation workers and the routes are internal and not exported.
- Use a connection through `connectionAccessService: TConnectionAccessService`:
  - `connect` / `connectForProject` check the actor's Connect permission and return it decrypted.
  - Workers (no actor) use `findById`, `findByIds` and `listAvailable` for the summary, then `reveal` (one id) or
    `revealMany` (with an `orgId` or `provider` filter) to decrypt. Do your org/app checks on the summary before
    revealing, so a refused request never decrypts anything.
  - `saveRefreshedCredentials(id, credentials, { ifCurrentHash })` takes plaintext and encrypts it. Pass the
    `credentialsHash` you revealed so you don't clobber a concurrent refresh.
  - Never query `app_connections` or touch its encrypted columns yourself.
  - A job that calls a provider claims a slot with `tryClaimJobSlot(id, targetHost?)` and frees it with
    `releaseJobSlot`, so one connection never runs more jobs at once than the provider tolerates.
  - Gate a feature on an enterprise provider with `assertProviderOnPlan(provider, orgId, refusal)`.
- Get GitHub App credentials (or the instance default) from `gitHubAppCredentialsService:
  TGitHubAppCredentialsSource`, never from `github_apps`. Pass the connection's `projectId` (null for org
  connections) so a project's app can't be used from elsewhere.
- To share a tx, use `connectionAccessService.within(sealKnexTransaction(tx))`. You get `findById`, `reveal`,
  `saveRefreshedCredentials` and `lockExistingForKeyShare`, nothing else.
- Everything here throws domain errors (`RuleViolationError`, `EntityNotFoundError`, `PermissionDeniedError`,
  `ExternalSystemError`), which reach HTTP with the same status and message as before. `instanceof BadRequestError`
  (etc.) still matches the domain error, but not the other way round, so inside a domain branch with the guards in
  `@app/lib/errors/guards` (`isBadRequestError`, `isNotFoundError`, ...). The wrapped error is on `cause`, so read it
  with `causeOf(error)`; `error.name` is the domain class name.
- Storing a connection id without an FK (eg in a JSON column)? Add a guard to
  `AppConnectionsService.deleteAppConnection`, run under the row lock, with its query in `ConnectionUsageStore`.
- Products declare the providers they accept in the `productConnectionCatalog` passed to
  `AppConnectionsModule.register`, not with a branch in here.
- Never import this module from a file the module itself imports (even indirectly). `module.ts` re-exports in
  dependency order, and a cycle leaves some exports `undefined` at load.

## Inside

- `models/`: `AppConnection` (scope, gateway route, credential and rotation changes), `ConnectionScope`,
  `GatewayRoute`, `ProductConnectionCatalog`, `GitHubApp` (where it can be used, when it can be deleted, its API
  summary), `GitHubManifestState` (the signed state a registration carries through GitHub), and `ConnectionMethod`, which reads the `PROVIDER_TRAITS` table
  (needs a gateway, uses a GitHub App, rotation strategy, bound to one external account). Each provider's enums,
  credential schemas and types live in `providers/<name>/`. Models import no other layer.
  - Value objects check their own rules in `of` (`GatewayRoute`: one target; `RotationSchedule`: 1 to 365 days and a
    valid UTC time) and skip them in `restore`, which reads stored rows: no database constraint enforces either, and a
    row that breaks a rule must still load so it can be fixed.
  - `BaseAppConnectionSchema` is written out by hand, not derived from the row schema, so a new column only hits the
    API once you add it there.
  - HTTP schemas (`Sanitized*`, `Create*`, `Update*`, `*ListItemSchema`, shared create/update fields) live in
    `router/schemas/`. A provider's `T*ConnectionInput` is its `Validate*CredentialsSchema` plus
    `TAppConnectionCreateFields`.
  - DTOs live in the `service.ts` that takes them, queue payloads in `services/scheduled-rotation/service.ts`, the
    rotation provider contract in `services/dependencies.ts`.
  - `credential-rotation/`: `CredentialRotation` (`pause`, `resume`, `reschedule`, `recordSuccess`, `recordFailure`)
    and `RotationSchedule` (when the next run is). `isAutoRotationEnabled` lives on `app_connections` and is what the due list
    and the worker check, so pause and resume through `AppConnection.pauseRotation` / `resumeRotation`, which change it
    and the rotation's next run together, and pass it to `recordSuccess` / `recordFailure`. `planRotationChange` decides
    what a connection update does to its rotation.
    `rotationFromRow` returns null for a stored schedule that doesn't parse, so every read treats that rotation as absent.
- `services/`:
  - `app-connections/service.ts`: create, update, delete and list, for the API.
  - `connection-access/service.ts`: what other code uses.
  - `github-apps/service.ts`: list, delete, and manifest registration (initiate, then GitHub's callback). The
    callback has no session: the state JWT only carries the user id and auth method, so the service re-reads the
    user via `findUser` and the router's `sessionActorFor` rebuilds the actor. GitHub calls (manifest exchange,
    uninstall) go through the registry and never run inside a transaction.
  - `github-app-credentials/service.ts`: decrypts an app's credentials for clients and syncs. The only place that
    reads the instance default app (`resolveCredentials`, `findInstanceApp`).
  - `credential-rotation/` runs and queues rotations; `scheduled-rotation/` is what the two queues and the daily cron
    run; `helpers/credential-rotation-changes.ts` creates, pauses and reschedules a rotation on the connection's tx.
  - All encryption goes through `helpers/connection-cipher.ts` (project key, else org key) and all permission checks
    through `helpers/connection-permissions.ts`: `ConnectionPermissions` picks org vs project from the connection
    (`assert`) or a scope (`assertInScope`, used for GitHub Apps).
- `data-access/`: `AppConnectionStore`, `CredentialRotationStore`, `ConnectionUsageStore`, `GitHubAppStore`,
  `ConnectionJobSlotCache` (Redis counters behind the job slots) and `GitHubManifestClaimCache` (one-use manifest
  states and the 60 s name lock; don't change its keys, the previous release uses them during a deploy).
  `GitHubAppStore.insertIfNameFree` returns null on a name clash and `delete` turns a linked connection's foreign
  key into a `RuleViolationError`. `AppConnectionStore` turns a name collision, a
  deleted GitHub App and a foreign key blocking a delete into `RuleViolationError`s, so services never read Postgres
  error codes. Each has a contract suite
  in `testing/` that runs on the in-memory double and on Postgres. Seed the doubles like the tables
  (`InMemoryConnectionUsageStore.certificateRequests`) so they filter the way the queries do. Stores return models (mapped in
  `data-access/row-mappers.ts`); only `listByGateway` and `ConnectionUsageStore` return read-only projections.
  `AppConnectionStore.save` writes only what changed, and `ifCredentials` turns it into a compare-and-set for
  refreshes racing a rotation.
- `clients/<provider>/`:
  - `client.ts`: `<System>Client`, built per connection (constructor just stores the connection and deps, no I/O).
    Syncs, rotations, PKI, DNS and dynamic secrets call it instead of hitting the API themselves. Also exports
    `<provider>ConnectionOption()` and pure helpers that need no connection.
  - `errors.ts` holds every error mapper, `is...Error` guard, error body type and error message constant for the
    provider; none live at the top of `client.ts` or `lookups.ts`. It never imports a value from
    `client.ts`, so pass what it needs (a timeout, a host) as an argument. Its exports reach `ce/module.ts` through
    `export *`, so give them provider-prefixed names. Log a provider error with `toLoggableAxiosError`
    (`clients/shared-http/errors.ts`), never the raw error, whose body and headers can hold credentials.
  - A helper only its client class uses is a `private static` method of that class (`class-methods-use-this` refuses
    a plain one). Keep it at module level only when another file or test imports it, or a module-level export calls it.
  - `lookups.ts` holds `<System>Lookups`, what the provider's routes look up as the actor, built in
    `clients/provider-lookups.ts`.
  - When two callers send the same request differently, keep two methods or an explicit option. Don't merge them.
  - An HTTP provider that can tunnel takes `TGatewayRequestDeps` and goes through `resolveRequestGatewayId` and
    `gatewayHttpRequest` (`clients/shared-gateway/gateway-request.ts`). No copies of the proxy code.
- `clients/connection-provider-registry.ts`: `ConnectionProviderRegistry`, the only way `services/` reaches provider
  code (implements `TConnectionProviderRegistry` in `services/dependencies.ts`). Core services never import
  `clients/`; if they need something new from providers, add it to that interface.
- `ee/`: Chef, OCI and OracleDB.
- The `export *` lines in `ce/module.ts` and `ee/module.ts` are hand-ordered so each file comes after what it
  imports. Keep that order when you add a file.
- `testing/build-app-connections.ts` builds the real services on in-memory stores for unit tests.

`domains.appConnections.start()` runs from `server/routes/index.ts`, not `server/app.ts`, since it refuses to start
until `registerLegacyPorts` and `register` have run, and both happen there. `providerLookups` is fine to read
earlier: it reads the legacy ports per call.

Gateways come from the Gateway domain via `gateway: TGatewayServices` (`services/dependencies.ts`). A tunneling
provider takes `gatewayConnectionService` and `gatewayRoutingService` in its constructor. Attach-time checks
run in `AppConnectionsService` and `GitHubAppsService` after the permission check, using the shared helpers in
`services/helpers/gateway-attachment.ts` (plan, AttachGateways permission, `assertGatewayAttachable`) or
`resolveAttachableGatewayFromPool` for a pool.

## Adding a provider

1. Add its folder under `models/providers/` and `clients/`, and its HTTP schemas in `router/schemas/`.
2. Register it in `app-connection-enums.ts`, `app-connection-maps.ts`, `app-connection-types.ts`,
   `app-connection-credential-schema-map.ts`, `getAppConnectionMethodName`, the maps in
   `clients/connection-provider-registry.ts` (`listAppConnectionOptions`, `validateAppConnectionCredentials`, and
   `TRANSITION_CONNECTION_CREDENTIALS_TO_PLATFORM` only for platform-managed creds), `clients/provider-lookups.ts`
   and `router/index.ts`.
3. If a method needs a gateway, uses a GitHub App, rotates its own creds or must stay on one external account, give
   it a `PROVIDER_TRAITS` entry (`models/connection-method.ts`). Nothing else branches on the provider.
4. Products that offer it add it to their own list (eg `CERT_MANAGER_CONNECTION_PROVIDERS`), which
   `server/routes/index.ts` passes to `ProductConnectionCatalog.create`.

Write `<System>Client` in `client.ts` and `<System>Lookups` (taking `TConnectAppConnection` and its other deps in
the constructor) in `lookups.ts`. Throw domain errors from `@app/domains/lib/errors` (lint refuses the HTTP classes
here), wrapping the provider's error as `cause` with a message the user can act on.

## Declared exceptions

Each of these breaks a rule in `src/domains/AGENTS.md` on purpose. Don't copy them, and delete the entry once the
exception is gone.

- **Legacy ports** (`TAppConnectionsLegacyPorts`): `oidcIssuerService.signToken`, `findRotationFailureRecipients`. Each goes when its owner becomes a domain.
- **`ConnectionUsageStore` reads other products' tables** (secret syncs, secret rotations, scanning data sources,
  CAs, certificate requests, PAM account templates, honey tokens) to guard deletes, since none of those owners can
  answer inside our tx yet.
- **`createCredentialRotation` calls the provider inside the caller's tx**, so the new credential and the schedule
  commit together.
- **`ce/` imports the three `ee/` providers** in the type union, credential schema map, method names, provider
  registry, `provider-lookups.ts`, `router/app-connection-router.ts` and `router/index.ts`, because the API lists
  every provider regardless of license and the license check runs per request (`enterpriseAppCheck` in `services/helpers/`).
- **Legacy DALs query `app_connections`.** Secret syncs, PKI syncs, secret rotations and scanning data sources join
  it and pass the row (ciphertext included) to their services, which decrypt via
  `connectionAccessService.revealStored(row)`. PAM accounts read a recording connection's provider. Move each to
  `findById` + `reveal` once its owner stops joining.
- **`AppConnectionStore` joins Projects** (`listWithDetails`, `listByGateway`) for the project name/type and to skip
  projects pending deletion. Move to Projects Core once it has a batch lookup.
- **`updateAppConnection` calls `transitionCredentialsToPlatform` inside its tx**, so the password the provider sets
  and the row commit together. Create does it outside; align update once the provider call can be split from the save.
- **`AppConnectionsModule.providerRegistry` is the concrete `ConnectionProviderRegistry`**, because the options route
  needs the exact option types `listOptions` returns, which the interface doesn't declare.
- **`router/types.ts` imports `clients/`** for the types of the provider services the routes call.

The overrides for this domain in `backend/.oxlintrc.json` list exactly the files the `ce/` to `ee/` imports and
`router/types.ts` need. Shrink them as the exceptions go.
