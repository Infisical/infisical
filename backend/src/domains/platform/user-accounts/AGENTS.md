# User Accounts domain

The people who sign in: their account row, profile, onboarding milestones, activation nudges, sessions and one-time
tokens. MFA, credentials, sign-in, signup and invites move here in later phases; until then they stay in legacy
`services/user`, `services/auth*`, `services/totp`, `services/webauthn` and friends.

- **Owned tables:** `users`, `user_actions`, `user_secret_activation`, `auth_token_sessions`, `auth_tokens`. `UserStore` writes only the columns a change
  touches (`saveName`, `saveAuthMethods`): legacy code still writes the rest of the row, so never add a whole-row save.
- **`userService`** holds the account's own reads and changes: the profile (`getProfile`, the row with the user's key
  material from `user_encryption_keys`, the password hash nulled, `encryptionVersion: 2`), rename, auth methods (the
  LDAP and password rules live on the `User` model), the accounts sharing the user's email, user actions (find, then
  insert in one transaction, so a repeat returns the first record), and the user's groups in the actor's org. Project
  favorites live on the org membership row, so `getProjectFavorites` / `setProjectFavorites` call Access Control's
  `membershipService`; don't read `memberships` here. The legacy MFA routes (`mfa-step-up-fns.ts`, the v2 MFA
  activation) reach the profile through `server.services.userService` until they move here; nothing else should.
- **`secretsActivationService.checkStatus`** decides the member-invite banner: the actor needs `Member` create, and
  an org older than `SECRETS_ACTIVATION_ORG_MAX_AGE_MONTHS` with at least `SECRETS_ACTIVATION_ORG_MAX_MEMBERS` members
  gets nothing (`organizationsService.findAgeAndMemberCount`). Each call moves the user along the stages on the
  `SecretsActivation` model under a row lock (`findForUpdate`), so the read-modify-write never races.
- **`userEngagementService.fileWish`** files an in-app wish with Pylon (`clients/pylon/`). Without `PYLON_API_KEY` it
  refuses with `ExternalSystemError` "Pylon is not configured." (a 500, as before).
- **`sessionService`** is the only runtime writer of `auth_token_sessions`, because every access token carries the session's
  `accessVersion` and every refresh token its `refreshVersion`. `authenticateAccessToken` is the per-request hot path
  (`inject-identity.ts`): keep it at 2 queries with no org, 4 for a root org and 5 for a sub-org
  (`services/sessions/service.integration-test.ts` counts them), and keep the user it returns priming the
  `requestMemoKeys.userFindById` memo. Org membership comes from Access Control's `findEffectiveOrgMembership`, one
  query for direct and group membership. Refresh rotation is a compare-and-swap on `refreshVersion`
  (`advanceRefreshVersion`, bounded by `REFRESH_ROTATION_DB_TIMEOUT_MS`, a timeout is `DependencyTimeoutError`, a 504)
  guarded by `RefreshGraceCache`: a pending entry before the swap, settled to the grace period after it, so a request
  that loses the race is a grace hit and a token with no entry is reuse (`TokenReuse`, the session is revoked). Grace
  entries are read from the key store primary. A caller that writes inside its own transaction uses
  `sessionService.within(sealKnexTransaction(tx))` (`TSessionTransaction`: only `findOrCreateSession` and
  `revokeSessionsByUserAgent`).
- **`oneTimeTokenService`** owns `auth_tokens`: one live token per user, type and org, only its hash stored, lifetimes
  and tries per `TokenType` on the `OneTimeToken` model (`policyFor`). `consume` reads the primary and compares against
  a dummy hash when no token exists. Email signup codes live in the key store (`EmailSignupOtpCache`), not the table.
- **Caches:** `RefreshGraceCache` and `EmailSignupOtpCache` use `KeyStorePrefixes` / `KeyStoreTtls` verbatim; pods of
  the previous release read the same entries during a rolling deploy.
- **Router:** `router/session-router.ts` serves `/api/v1/auth` (`logout`, `checkAuth`, `token`) and
  `/api/v2/users/me/sessions` (list, revoke one, revoke all). `router/user-router.ts` serves `GET /api/v1/user`, `/duplicate-accounts`, `/me/project-favorites`
  (GET, PUT), `/me/:username/groups`, `/api/v1/user-action`, `/api/v1/user-activation/secrets`,
  `/api/v1/user-engagement/me/wish`, and `PATCH /api/v2/users/me/name`, `PUT /me/auth-methods`, `GET /me`. Each mounts
  beside the legacy router at the same prefix, which keeps the routes that haven't moved.
- **Declared exception, readers of `users`:** these stores read the table directly until this domain exposes the
  reads they need: Secrets' `member-name-store` and `environment-store`, Projects' `project-store` and
  `project-identity-store`, Project Management EE's `project-template-store` and `project-privilege-lookup-store`, and
  Organizations' `organization-store` and `billable-actor-store`.
- **Deferred legacy writers:** `db/seeds/1-user.ts` inserts the seeded user's session directly.
- **Deferred legacy writers of `users`:** `services/user/user-service.ts` (MFA, email change, unlock, duplicate
  account removal, deletion; unlock moves with lockout in the MFA phase), `user-dal.ts` callers in auth, signup, invites, SSO, SCIM and super-admin, and
  `announcement-service` (`lastSeenAnnouncementId`). Each moves with its phase, and its `user-dal.ts` methods go with
  its last caller.
