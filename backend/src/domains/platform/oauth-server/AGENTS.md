# OAuth Server domain

Infisical acting as an OAuth 2.0 provider: applications an org admin registers, public clients that identify themselves
with a client metadata document (MCP clients such as Claude), authorization codes with PKCE, the consent that issues
them, the code, refresh and token-exchange grants, and the MCP endpoint's resource binding. It sits above User
Accounts and User Federation; lint (`.oxlintrc.json`) bans importing it from any domain, so only `domains.ts` and code
outside `src/domains` reach it.

- **Services** (`OauthServerModule`, `domains.oauthServer`):
  - `oauthClientService`: client CRUD and secret rotation for an admin (`createClient`, `listClients`, `getClient`,
    `updateClient`, `deleteClient`, `rotateClientSecret`). It keeps the legacy checks: `OauthClients` permission for
    every call, plus SSO edit for anything that establishes or hands out token exchange trust, and an org that cannot
    verify subject tokens (no live OIDC config) refuses a token exchange client up front. Revocation of a client's
    sessions runs through Accounts' `sessionService.within(tx).revokeSessionsByUserAgent` **in the transaction that
    writes the client**, after that write, for every change that takes back what the client could do (delete, rotation
    of a token exchange client, a withdrawal `reconfigure` reports), since a retry would find nothing left to revoke
    for. `updateClient` reapplies the change to the row read under lock, because `saveConfiguration` writes every
    configuration column.
  - `oauthAuthorizationService`: `getAuthorizeInfo` and `assertAuthorizationRedirect` (the authorize step),
    `authorizeConsent`, and `getServerUrls`, `isMcpResource` and `getMcpResourceMetadataUrl` (the metadata and MCP
    routes).
  - `oauthTokenService`: the redirect-flow grants (`redeemAuthorizationCode`, `refreshTokens`);
    `oauthTokenExchangeService`: `exchangeSubjectToken`. Both sign through Accounts'
    `sessionService.issueDelegatedTokens` with the legacy claims, which `DelegatedGrant` (`models/delegated-grant.ts`)
    builds from the code, the refresh token or the exchange, on a session the grant found or created. A new grant
    builds its claims there too. Users and aliases are read through `userService.findUser` and
    `federatedAccountService.findAlias`. Never sign a token here or read `users` / `user_aliases` directly.
  - `mcpAccessService`: `assertOrgMcpAccess` (every MCP tool call; memoized per actor context through
    `ActorContextMemo`) and an org's MCP connections (`listMcpConnections`, `revokeMcpConnection`, both requiring org
    Settings edit).
  - Shared helpers in `services/helpers/`: `findOrCreateSharedSession` (consent and the exchange),
    `authenticateOauthClient` (the token endpoint), `assertOauthOrg`, and the MCP-off message.
  - `exchangeSubjectToken` verifies the subject token through `TSubjectTokenVerifier` (`services/dependencies.ts`),
    which User Federation EE's `oidcService` implements and `domains.ts` passes in, because the OIDC config is EE. A
    verifier `ExternalSystemError` becomes `OauthIssuanceFailedError` (a `server_error` whose message the caller sees).
    `getOrgPermission` is not a membership check (it ignores `isActive` and `status`), so the exchange checks the
    membership itself, as must any future non-interactive way of minting a user token.
  - **The exchange re-reads the client after creating its session** (`findForUpdate`, on the primary, then
    `hasLostAuthority`, revoking and refusing when it changed). A withdrawal revokes only sessions that exist when its
    sweep runs, and the sweep runs after the withdrawal's write has locked the client row, so an exchange either
    created its session before the sweep (reaped) or waits on that lock and re-reads the committed withdrawal. Keep
    both halves, and keep the sweep after the write.
  - **MCP connections are recorded in `oauth_authorizations`** (organization, client, scopes, resource), because the
    session row holds none of them and the connections list reads only this table. A new way to issue MCP tokens must
    write the row too, or its connections can't be listed or revoked; REST grants and token exchange aren't recorded.
    An MCP consent creates its own session and the row in one transaction: the authorization service's `run` hands `tx` to
    Accounts' `sessionService.within(tx).createSession` (with the revocation above, the only session writes that join
    this domain's transaction), because the shared session lookup finds MCP sessions by this row, so a committed
    session without its row would be reused by a REST grant. A REST consent and the token exchange reuse a session only through
    `findOrCreateSharedSession`, which pages the device's sessions from Accounts' `pageSessionsByDevice` (replica) and
    passes over those `listRecordedSessionIds` finds here (primary, so a session seen on the replica always shows its
    row). A refresh of an MCP token (`aud` set) backfills the row with `insertIfMissing`, naming a
    public client by its host, and refuses with `InvalidToken` when the session or org is gone. Revoking deletes the
    session through `sessionService.revokeSession` (the row cascades; deleting the row alone leaves the tokens
    working) and answers a 404 when nothing was deleted.
  - A service never records audit: `exchangeSubjectToken` returns what the token exchange audit event records, and the
    router records it once the token is issued.
- **Resources products serve** (`oauthResourceService`, `services/oauth-resources/`). A product outside the domains can
  serve its own resource (RFC 8707) through this server; Agent Vault's MCP gateways do (`OauthProductResource` in
  `@app/lib/auth/oauth`). The core `/authorize` and consent page serve only Infisical's MCP server and refuse any other
  resource. The product publishes its own authorization server entry (RFC 8414 metadata and its own `/authorize`) that
  names this server's token endpoint, resolves and checks the resource itself, then calls
  `authorizeResourceConsent`, which requires PKCE, runs the same consent checks as core
  (`helpers/consent-standing.ts`) and gives the sign-in its own session, recorded in `oauth_authorizations` with the
  product's kind. The MCP connections list filters on `mcp`, so these rows never show there.
  - The product's own record is written by `recordSignIn`, after the session commits and before a code is issued. It
    runs in the product's transaction, not this domain's, so a throw is undone by revoking the session; nothing can use
    the session in between because no code exists yet. Never hand this domain's transaction to a product.
  - The code carries `resourceKind` and the tokens `oauthResourceKind` (signed by `issueDelegatedTokens`), with `aud`
    the canonical resource URL (`canonicalizeOauthResourceUrl`). `inject-identity.ts` refuses a token with that claim
    everywhere, so `verifyResourceAccessToken` is the only way to accept one. It checks the claims, the session and its
    recorded grant (replica, then primary for a sign-in a moment old) and the org's sign-in policy for the token's
    user, since the product's request authenticated as something else. The caller applies the blocklist (EE) and marks
    the session used.
  - A product registers one `TOauthResourceProvider` per kind with `registerProvider`, from `server/routes/index.ts`
    after its services are built. `refreshTokens` asks its `checkRefresh` before each refresh: a refusal revokes the
    session, a thrown error fails only that refresh. Which kind a refreshed session has comes from its recorded grant,
    never the token's claims, because a pod from before the claim existed re-signs tokens without it. Only a token
    that could be a product's (the claim, or an `aud` that is not the MCP endpoint) costs that read, so core's own
    tokens refresh with the queries they always had.
- **Routers** (`router/`): `registerOauthRouter` (`/api/v1/oauth/*`, registered in `server/routes/v1/index.ts`) and
  `registerOauthServerMetadataRouter` (RFC 8414 metadata, in `server/routes/api-routes.ts`), and
  `registerMcpConnectionRouter` (`GET` and `DELETE /api/v1/organization/mcp-connections`, registered in the org router
  of `server/routes/v1/index.ts`; the revoke audit is recorded here through `auditLogRecorderService`). URLs, operationIds,
  schemas, rate limits, status codes, cookies, redirects, and audit event types and metadata are the legacy ones; keep
  them verbatim. CRUD and consent audits are recorded on `req.actor` (or, for consent granting another org, on
  `actorContextService.forPrincipal`); the token exchange audit has no request actor and is recorded with an explicit
  actor record. A failure to record the exchange audit fails the request with `server_error`, as it always has: the
  client never receives a token whose issuance went unrecorded.
- **The token endpoint answers in RFC 6749 section 5.2 shape** through `OauthTokenError` (`router/oauth-token-error.ts`),
  which the global error handler renders. `toOauthTokenError` maps by class, never by message:
  `AuthenticationRefusedError` and `PermissionDeniedError` take the grant's rejected-grant code (`invalid_grant` on
  redirect and refresh, `invalid_request` on token exchange, per RFC 8693 section 2.2.2), `OauthGrantRefusedError` its
  own `code`, `RuleViolationError` `invalid_request`, `OauthIssuanceFailedError` `server_error` with its message, and
  anything else an opaque `server_error`. A new way to refuse a subject throws one of those domain kinds; never an HTTP
  error class. Every `return` in the handler's `try` must be awaited.
- **Owned tables:** `oauth_clients`, through `OauthClientStore`, and `oauth_authorizations`, through
  `OauthAuthorizationStore` (`insert`; `insertIfMissing`, which returns false when the session or org is gone;
  `findByOrg`; `findOneInOrg`; `listRecordedSessionIds`). The rows cascade from `auth_token_sessions` and
  `organizations`. **Declared exception:** `findByOrg` joins Accounts' `auth_token_sessions` and `users`, because the
  connections list orders by the session's last use and searches the user's names and the client ID with a total, so
  composing it through User Accounts would read every connection of the org per request. Every other read takes its
  own rows only: `revokeMcpConnection` reads the session through `sessionService.findSessionById` and the user through
  `userService.findUser`, and both the list and the revoke take `isOrgMember` from Access Control's
  `membershipService.findUsersWithActiveOrgMembership` for the page's users; never join `memberships` here. In memory,
  `InMemoryOauthAuthorizationStore` reads the sessions and users through the `TOauthAuthorizationJoins` lookups that
  `build-oauth-server.ts` wires to User Accounts' in-memory stores.
  A client save writes only the columns its change touches (`saveConfiguration`, `saveSecret`): an admin rotating a
  secret while another edits the redirect URIs must not undo each other, and a contract case proves each. Never add a
  whole-row save. `oauth_clients` cascades from `organizations`, so deleting an org deletes its clients without this
  domain running.
- **Owned cache key:** `KeyStorePrefixes.OauthAuthorizationCode(code)` with `KeyStoreTtls.OauthAuthorizationCodeInSeconds`,
  through `AuthorizationCodeCache`. The key, the TTL and the JSON field names are frozen: pods of the previous release
  issue and redeem the same codes during a rolling deploy, and a cache test pins each. The code is the key, never a
  field. `consume` reads, then deletes, then validates, so a code that fails any later check is spent; the two steps
  are not atomic (a race on one code can redeem it twice), which is how it has always behaved.
- **Rules live on the models, with the legacy messages:**
  - `OauthClient`: which grants combine and which fields each makes meaningful (`register`, `reconfigure`), what an
    update takes back (`reconfigure` returns `withdrewTokenExchangeTrust`), whether a client lost its authority
    mid-request (`hasLostAuthority`), and the secret (`verifySecret`, `rotateSecret`; the hash leaves only through
    `toJSON`, never `toSanitizedJSON`). A new field that carries federation trust goes in both
    `withdrewTokenExchangeTrust` and `hasLostAuthority`, so narrowing it revokes issued tokens.
  - `PublicOauthClient`: a client identified by an https metadata document URL; fixed PKCE, grants and access token
    lifetime. `forTokenRequest` is for the token endpoint, which knows only the client ID. A public client is granted
    the consenting session's org, gets a session per consent, and can only be granted the MCP endpoint.
  - `AuthorizationClient`: what both share (grant enabled, redirect URI registered, PKCE challenge supplied, the resource
    a token binds to, the session `userAgent` label revocation sweeps by, and `publicClientHost`, null for a
    registered client). Branch on those getters, never on `instanceof PublicOauthClient`.
  - `AuthorizationCode`: the redemption order (whose code, where it was sent, then PKCE). The redirect URI must match
    exactly here; only the registered-URI check at authorize lets a loopback URI vary its port (`RedirectUri`).
  - `OauthScopeRequest`: parsing a scope string and what may be granted. `assertGrantsMcpAccess` is separate because
    only consent runs it.
  - `OauthServerUrls`: the issuer and the MCP resource. With `MCP_SERVER_URL` set the endpoint has two addresses, that
    one (given to new clients) and `SITE_URL/api/mcp` (kept for clients connected before it was set); a token is bound
    to the one the client named. Check a resource with `isMcpResource`, never by comparing to `SITE_URL`.
  - `TokenLifetimes`: the client TTL capped by `JWT_AUTH_LIFETIME` and the org's session length at issuance, since
    either can be lowered after a client is saved.
- **`OauthGrantRefusedError`** is a `RuleViolationError` for the refusals whose RFC 6749 code is not the one a rule
  violation answers (`invalid_request`): a redirect URI or PKCE mismatch, a grant the client is not registered for, bad
  client credentials. It carries `code`. Any caller other than the token endpoint sees
  an ordinary 400 with the same message. A refusal that is already `invalid_request` stays a plain `RuleViolationError`.
- **`ClientMetadataDocumentClient`** fetches a public client's metadata document on every authorization request
  (never cached, so a change takes effect at once) through `safeRequest` with `requirePublicAddress` and
  `forceDirectEgress`: anyone can name the URL without signing in, and a proxy would resolve the host again and undo
  the address check. A failed fetch and an invalid document are both 400s (`RuleViolationError`), as they have always
  been.
- **Database node:** legacy reads these rows from the replica (`find`, `findOne`) and the stores do the same. The
  exceptions read the primary: `findForUpdate`, the MCP connection list and lookup (a connection revoked or made a
  moment ago must show as such), and redeeming a code, which reads its session from the primary because consent may
  have created it moments before.
- **Shared vocabulary** (`OauthGrantType`, `OauthTokenType`, `OauthDelegationMode`, `MCP_ENDPOINT_PATH`,
  `computePkceChallenge`) is in `@app/lib/auth/oauth` and the scope catalog in `@app/lib/auth/oauth-scopes`, because
  Agent Vault, the MCP routes and the auth plugins use them and may not import this domain.
- Tests: `testing/build-oauth-server.ts` builds every service over real Access Control, Organizations and User Accounts
  services with in-memory stores, a fake verifier and a fake metadata document client. The store has a contract suite in
  `testing/` run in memory (`*.test.ts`) and on Postgres (`*.integration-test.ts`).
