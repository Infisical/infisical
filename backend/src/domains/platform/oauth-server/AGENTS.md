# OAuth Server domain

Infisical acting as an OAuth 2.0 provider: applications an org admin registers, public clients that identify themselves
with a client metadata document (MCP clients such as Claude), authorization codes with PKCE, the consent that issues
them, the code, refresh and token-exchange grants, and the MCP endpoint's resource binding. It sits above User
Accounts; lint (`.oxlintrc.json`) bans importing it from any domain, so only `domains.ts` and code outside
`src/domains` reach it.

So far it holds the models, the store, the cache and the client. The services (`oauth-client-service.ts` and the token
exchange helpers), the `/api/v1/oauth/*` routes and the MCP routes still live in `services/oauth-client` and
`server/routes`, and move here as `oauthClientService` and `oauthAuthorizationService` in the next phase.

- **Owned tables:** `oauth_clients`, through `OauthClientStore`. A save writes only the columns its change touches
  (`saveConfiguration`, `saveSecret`): an admin rotating a secret while another edits the redirect URIs must not undo
  each other, and a contract case proves each. Never add a whole-row save. The table cascades from `organizations`, so
  deleting an org deletes its clients without this domain running.
- **Owned cache key:** `KeyStorePrefixes.OauthAuthorizationCode(code)` with `KeyStoreTtls.OauthAuthorizationCodeInSeconds`,
  through `AuthorizationCodeCache`. The key, the TTL and the JSON field names are frozen: pods of the previous release
  issue and redeem the same codes during a rolling deploy, and a cache test pins each. The code is the key, never a
  field. `consume` reads, then deletes, then validates, so a code that fails any later check is spent; the two steps
  are not atomic (a race on one code can redeem it twice), which is how it has always behaved.
- **Rules live on the models, with the legacy messages:**
  - `OauthClient`: which grants combine and which fields each makes meaningful (`register`, `reconfigure`), what an
    update takes back (`reconfigure` returns `withdrewTokenExchangeTrust`, which is when the client's sessions have
    to be revoked), whether a client lost its authority mid-request (`hasLostAuthority`), and the secret
    (`verifySecret`, `rotateSecret`; the hash leaves only through `toJSON`, never `toSanitizedJSON`).
  - `PublicOauthClient`: a client identified by an https metadata document URL; fixed PKCE, grants and access token
    lifetime. `forTokenRequest` is for the token endpoint, which knows only the client ID.
  - `AuthorizationClient`: what both share (grant enabled, redirect URI registered, PKCE challenge supplied, the resource
    a token binds to, the session `userAgent` label deleting a client revokes by).
  - `AuthorizationCode`: the redemption order (whose code, where it was sent, then PKCE). The redirect URI must match
    exactly here; only the registered-URI check at authorize lets a loopback URI vary its port (`RedirectUri`).
  - `OauthScopeRequest`: parsing a scope string and what may be granted. `assertGrantsMcpAccess` is separate because
    only consent runs it.
- **`OauthGrantRefusedError`** is a `RuleViolationError` for the refusals whose RFC 6749 code is not the one a rule
  violation answers (`invalid_request`): a code issued to another client, a redirect URI or PKCE mismatch, a grant the
  client is not registered for. It carries `code`. `toOauthTokenError` (`services/oauth-client/oauth-token-error.ts`)
  maps it to the token endpoint's body; any other caller sees an ordinary 400 with the same message. A refusal that is
  already `invalid_request` stays a plain `RuleViolationError`.
- **`ClientMetadataDocumentClient`** fetches a public client's metadata document on every authorization request
  (never cached, so a change takes effect at once) through `safeRequest` with `requirePublicAddress` and
  `forceDirectEgress`: anyone can name the URL without signing in, and a proxy would resolve the host again and undo
  the address check. A failed fetch and an invalid document are both 400s (`RuleViolationError`), as they have always
  been.
- **Database node:** legacy reads these rows from the replica (`find`, `findOne`) and the stores do the same. The one
  exception is `findForUpdate`, which reads the primary: a token exchange re-reads the client that way after the replica
  handed it over, to see a rotation or a withdrawn grant the replica lags on.
- **Deferred legacy writers:** `services/oauth-client/oauth-client-service.ts` (through `oauth-client-dal.ts`) still
  creates, updates, rotates and deletes `oauth_clients`, writes and redeems authorization codes in the key store, and
  fetches metadata documents. It, its DAL and `oauth-client-fns.ts`, `oauth-scope.ts` and `oauth-token-exchange-fns.ts`
  move here with the services; until then the models duplicate the rules those files hold (the grant configuration, the
  authority and trust checks, PKCE, the redirect URI checks, the scope catalog), so a rule change goes in both.
  `oauth-client-types.ts` keeps `OauthGrantType` and the token lifetimes that the models import, and the Agent Vault
  OAuth code imports `OauthGrantType` and `computePkceChallenge` from the legacy files.
- Tests: the store has a contract suite in `testing/` run in memory (`*.test.ts`) and on Postgres
  (`*.integration-test.ts`).
