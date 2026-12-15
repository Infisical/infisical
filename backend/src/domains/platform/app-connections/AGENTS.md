# App Connections

Owns stored credentials for external services: the `app_connections` rows, their rotation schedules
(`app_connection_credential_rotations`), the link rows to GitHub Apps (`github_app_connections`), the provider
catalog, and the code that talks to each provider.

## Rules for code outside this domain

- Import from `@app/domains/platform/app-connections/ce/module` only, and the Chef, OCI and OracleDB providers from
  `@app/domains/domains`, which re-exports `ee/module`. `ce/module` exports the module class and every provider
  enum, schema, type and function, so a consumer never names a file inside the domain. It does not export the
  stores, the credential cipher, the decrypt helpers, the rotation workers or the route files: they are internal.
- Take `connectionAccessService: TConnectionAccessService` to use a connection. `connect` and
  `connectForProject` check the actor's Connect permission and return it decrypted. Workers, which have no actor,
  use `findById`, `findByIds` and `listAvailable` for the connection without its credentials, and `reveal` (one id)
  or `revealMany` (with an `orgId` or `provider` filter) for it decrypted. Run your org or app checks on the summary
  first and reveal after, or pass the filter, so a request never decrypts a connection it is refused.
  `saveRefreshedCredentials(id, credentials, { ifCurrentHash })` takes the plaintext credentials a provider
  refreshed and encrypts them itself; pass the `credentialsHash` of the connection you revealed so a concurrent
  refresh is not overwritten. Never query `app_connections` or encrypt or decrypt its columns yourself.
- To share a transaction, call `connectionAccessService.within(sealKnexTransaction(tx))`. It offers `findById`,
  `reveal`, `saveRefreshedCredentials` and `lockExistingForKeyShare` on that transaction and nothing else.
- Everything here, provider functions included, throws domain errors (`RuleViolationError`, `EntityNotFoundError`,
  `PermissionDeniedError`, `ExternalSystemError`), which reach HTTP with the same status and message as the HTTP
  classes did. `instanceof BadRequestError` (and each other HTTP class) still matches the domain error it is answered
  as, but not the reverse, so code inside a domain, where the HTTP classes are refused, branches with the guards in
  `@app/lib/errors/guards` (`isBadRequestError`, `isNotFoundError`, ...), which match both families. Read the wrapped
  error with `causeOf(error)`: it is on `cause`, not `error`, and `error.name` is the domain class name.
- Anything that stores a connection id without a foreign key (inside a JSON column, for example) needs a guard in
  `AppConnectionsService.deleteAppConnection`, run under the row lock, with its query in `ConnectionUsageStore`.
- A product declares which providers it accepts in the `productConnectionCatalog` passed to
  `AppConnectionsModule.register` (`ProductConnectionCatalog`), not with a branch in this domain.
- Never import this domain's module from a file the module itself imports, directly or through other files:
  `module.ts` re-exports its files in dependency order, and a cycle leaves some of them `undefined` at load.

## Inside

- `models/`: `AppConnection` (the entity: scope, gateway route, credential and rotation changes), `ConnectionScope`,
  `GatewayRoute`, `ConnectionMethod` (what a provider and auth method require or allow, read from its
  `PROVIDER_TRAITS` table: a gateway, a GitHub App, a rotation strategy, a bound external account),
  `ProductConnectionCatalog`, and each provider's enums, credential schemas and types under `providers/<name>/`.
  Models import no other layer of this domain. `BaseAppConnectionSchema` is written out rather than derived from the
  table's row schema, so a new column reaches the API only when it is added there. The HTTP schemas (each provider's
  `Sanitized*`, `Create*`, `Update*` and `*ListItemSchema`, and the generic create and update fields) live in
  `router/schemas/`; a provider's `T*ConnectionInput` is its `Validate*CredentialsSchema` plus
  `TAppConnectionCreateFields`. Request types (DTOs) live in the `service.ts` that takes them, queue payloads in
  `services/scheduled-rotation/service.ts`, and the rotation provider contract in `services/dependencies.ts`.
  `models/credential-rotation/`: `CredentialRotation` (one method per change: `pause`, `resume`, `reschedule`,
  `recordSuccess`, `recordFailure`) and `RotationSchedule` (when the next run is). The connection's
  `isAutoRotationEnabled` lives on `app_connections`, so a service changes it through
  `AppConnection.enableAutoRotation` and `disableAutoRotation` beside `pause` and `resume`, and passes it to
  `recordSuccess` and `recordFailure`.
- `services/app-connections/service.ts`: create, update, delete, list and usage, for the API.
  `services/connection-access/service.ts`: what other code uses. `services/credential-rotation/` runs and queues
  rotations, `services/scheduled-rotation/` holds what the two queues and the daily cron run, and
  `services/helpers/credential-rotation-changes.ts` creates, pauses and reschedules a rotation with the stores of
  the connection's transaction. Every service encrypts through `services/helpers/connection-cipher.ts` (the
  connection's project key, else its org key) and checks permissions through `ConnectionPermissions`
  (`services/helpers/connection-permissions.ts`), which picks the org or project check from the connection.
- `data-access/`: `AppConnectionStore`, `CredentialRotationStore`, and `ConnectionUsageStore`, each with a contract
  suite in `testing/` that runs on its in-memory double and on Postgres. Seed the in-memory doubles like the tables
  (`InMemoryConnectionUsageStore.usageRows`), so they filter by connection the way the queries do.
  Stores return `AppConnection` and `CredentialRotation` (rows become models in `data-access/row-mappers.ts`); only
  `listByGateway` and `ConnectionUsageStore` return read-only projections, for what other products hold.
  `AppConnectionStore.save` writes only what the model changed; `ifCredentials` makes it a compare-and-set on the
  credentials the caller read, for refreshes that race a rotation.
- `clients/<provider>/`: the calls to each external service. `client.ts` holds `<System>Client`, built per connection
  (constructor stores the connection and its dependencies, no I/O), whose methods syncs, rotations, PKI, DNS and
  dynamic secrets call instead of talking to the API themselves; it also exports the provider's
  `<provider>ConnectionOption()` and pure helpers that need no connection. `errors.ts` maps the provider's errors.
  `lookups.ts` holds `<System>Lookups`, what that provider's routes look up as the actor; `clients/provider-lookups.ts`
  builds them. When two callers send the same request differently, keep both as separate methods or an explicit
  option rather than merging them into one behavior. An HTTP provider that can tunnel takes `TGatewayRequestDeps` and sends through
  `resolveRequestGatewayId` and `gatewayHttpRequest` (`clients/shared-gateway/gateway-request.ts`) rather than its
  own copy of the proxy code.
- `clients/connection-provider-registry.ts`: `ConnectionProviderRegistry`, the only way `services/` reaches provider
  code. It implements `TConnectionProviderRegistry` (`services/dependencies.ts`): list options, validate credentials,
  gateway pool filter, hand credentials to the platform, add the federated credential. A core service never imports
  `clients/`; when it needs something new from providers, add a method to that interface.
- `ee/`: Chef, OCI and OracleDB.
- `ce/module.ts` and `ee/module.ts` are generated: the class at the bottom is hand-written, the `export *` lines are
  ordered so that a file comes after the files it imports. Keep that order when adding a file.
- `testing/build-app-connections.ts` builds the real services on in-memory stores for unit tests.

`domains.appConnections.start()` runs from `server/routes/index.ts`, not `server/app.ts`, because it refuses to
start until `registerLegacyPorts` and `register` have run, and both are called there. `providerLookups`
can be read before that: it reads the legacy ports on each call.

Gateways come from the Gateway domain: the module takes `gateway: TGatewayServices` (`services/dependencies.ts`), the
four `ce/module` services of `domains/platform/gateway`. A provider that tunnels takes `gatewayConnectionService` and
`gatewayRoutingService` in its constructor; attach-time checks (`findGatewayById`, `assertIndividualGatewayAllowed`,
`resolveAttachableGatewayFromPool`) stay in `AppConnectionsService`, after the permission check.

## Adding a provider

Add its folder under `models/providers/` and `clients/`, its HTTP schemas in `router/schemas/`, then register it in `app-connection-enums.ts`,
`app-connection-maps.ts`, `app-connection-types.ts`, `app-connection-credential-schema-map.ts`,
`getAppConnectionMethodName`, the maps in `clients/connection-provider-registry.ts` (`listAppConnectionOptions`,
`validateAppConnectionCredentials`, and `TRANSITION_CONNECTION_CREDENTIALS_TO_PLATFORM` only if it supports
platform-managed credentials), `clients/provider-lookups.ts`, and `router/index.ts`. A method that needs
a gateway, uses a GitHub App, rotates its own credentials or must stay bound to one external account gets an entry
in `PROVIDER_TRAITS` (`models/connection-method.ts`); nothing else branches on the provider. A product that offers
the provider adds it to that product's own list (for example `CERT_MANAGER_CONNECTION_PROVIDERS`), which
`server/routes/index.ts` passes to `ProductConnectionCatalog.create`.

Write its `<System>Client` in `clients/<provider>/client.ts` and its `<System>Lookups` (taking `TConnectAppConnection`
and its other dependencies in the constructor) in `lookups.ts`, and throw domain errors from `@app/domains/lib/errors`: lint refuses the HTTP classes anywhere in this domain. Wrap a
provider's own error as `cause`, with a message the user can act on.

## Declared exceptions

Each of these breaks a rule in `src/domains/AGENTS.md` on purpose. Do not copy them, and remove the entry when the
exception goes.

- **Legacy ports** (`TAppConnectionsLegacyPorts`): `gitHubAppDAL.findOne`, `identityUaDAL.findOne`,
  `oidcIssuerService.signToken`, and `findRotationFailureRecipients`. Each goes when its owner becomes a domain.
- **`ConnectionUsageStore` reads other products' tables** (secret syncs, secret rotations, scanning data sources,
  certificate authorities, certificate requests, PAM account templates) to list what uses a connection and to guard
  its deletion. None of those owners is a domain that can answer inside this domain's transaction yet.
- **`createCredentialRotation` calls the provider inside the caller's transaction**, as rotation creation did
  before the move: the new credential and the schedule have to commit together.
- **`ce/` imports the three `ee/` providers** (Chef, OCI, OracleDB) in the type union, the credential schema map, the
  provider registry, `provider-lookups.ts` and `router/index.ts`, because the API lists every provider
  whatever the license and the license check runs per request (`enterpriseAppCheck`).
- **Legacy DALs query `app_connections`.** Secret syncs, PKI syncs, secret rotations and secret scanning data
  sources join it and hand the joined row, ciphertext included, to their services, which decrypt it with
  `connectionAccessService.revealStored(row)`. PAM accounts read a recording connection's provider, GitHub Apps
  filter their links by org, and telemetry counts rows. Move each to `findById` plus `reveal` (or a count on this domain) when its owner stops joining.
- **`AppConnectionStore` joins the Projects table** (`listWithDetails`, `listByGateway`) for the project name and
  type a list shows, and to drop projects pending deletion. Move it to Projects Core once that offers a batch lookup.
- **`updateAppConnection` calls `transitionCredentialsToPlatform` inside its transaction**, as the legacy update did,
  so the password the provider sets and the row commit together. Create makes the same call outside its transaction;
  bring update in line when the provider call can be split from the save.
- **`AppConnectionsModule.providerRegistry` is the concrete `ConnectionProviderRegistry`**, because the options
  route needs the precise option types `listOptions` returns, which `TConnectionProviderRegistry` doesn't declare.
- **`router/types.ts` imports `clients/`** for the types of the provider services the routes call.

The overrides for this domain in `backend/.oxlintrc.json` list exactly the files those last two need. Shrink them as
the exceptions go.
