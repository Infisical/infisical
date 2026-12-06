# User Accounts domain

The people who sign in: their account row, profile, onboarding milestones, activation nudges, sessions, one-time
tokens, MFA (authenticator app, passkeys, recovery codes, step-up sessions, lockout), passwords, account recovery and
email change, sign-in, the accounts identity providers sign people in to, email signup, the accounts an invitation
adds, and the server admin's user list. Completing an account stays in legacy `auth-signup-service.ts` (see the deferred writers). SAML, OIDC, LDAP and social sign-in are User
Federation's (`SamlSignInService`, `OidcSignInService`, `LdapSignInService`, `SocialSignInService`; see its
`AGENTS.md`) and provision accounts only through the federated account port below.

- **Owned tables:** `users`, `user_encryption_keys`, `user_actions`, `user_secret_activation`, `auth_token_sessions`,
  `auth_tokens`, `totp_configs`, `webauthn_credentials`, `user_mfa_recovery_codes`, `signup_onboarding_responses`
  (`OnboardingResponseStore`), and `user_aliases` (`UserAlias` model, `UserAliasStore`). SCIM user update, replace
  and delete (`scim-user-change-service.ts`) and `org-fns.ts` still write aliases through `userAliasDAL`; every
  sign-in and the SCIM user create write them through the port. `UserStore` writes only the columns a change touches (`saveName`, `saveAuthMethods`, `savePassword`,
  `savePasswordSetup`, `saveEmail`, `saveSignupCompletion`, `saveProviderVerification`, `saveServerAdmin`): legacy code still writes the rest of the row,
  so never add a whole-row save. Each save has a contract case that proves the other columns are left alone.
- **`userService`** holds the account's own reads and changes: the profile (`getProfile`, the row with the user's key
  material from `user_encryption_keys`, the password hash nulled, `encryptionVersion: 2`), rename, auth methods (the
  LDAP and password rules live on the `User` model), the accounts sharing the user's email, user actions (find, then
  insert in one transaction, so a repeat returns the first record), the user's groups in the actor's org, and the
  username lookups and email verification Org Management's invitations call (`findUserByUsername`,
  `listUsersByUsernames`, `markEmailVerified`), and `listUsersByIds` (ghosts left out) for domains that hold user
  ids from another owner. Project
  favorites live on the org membership row, so `getProjectFavorites` / `setProjectFavorites` call Access Control's
  `membershipService`; don't read `memberships` here. `userService` is no longer on `server.services`: the legacy
  routes that needed it for MFA now call the MFA services below.
- **Account deletion:** `userService` decides who may delete an account and deletes the rows; the legacy orchestrator
  (`services/user/user-deletion-service.ts`: `DELETE /api/v2/users/me` and `POST /api/v1/user/remove-duplicate-accounts`)
  and super-admin `deleteUser(s)` own the transaction. Call `getEligibility`, `authorizeSelfDeletion` (returns the
  last-member orgs to delete; refuses the only server admin, the only admin of an org that keeps other members, an
  unconfirmed or changed org list, and an org the current login can't open) or `authorizeAdminDeletion` (keeps one
  server admin) before the transaction, and `userService.within(sealKnexTransaction(tx)).deleteUsers` (through
  `deleteUsersInTransaction` in `services/user/user-deletion-fns.ts`) / `removeDuplicateAccounts` inside it, so the
  org tree locks, the last-member and last-admin rechecks (`AccountDeletion.memberJoined` / `becameLastAdmin`), PAM
  session termination and alert recipient cleanup share it.
  The pre-transaction reads (`UserService.assessDeletion`, all on the primary) compose Access Control's membership
  reads (`listUserOrgMemberships`, `pageSignInUserIds`, `listOrgsWhereUserIsLastRoleHolder`), Organizations' org trees
  and names, and this domain's ghost check (`listByIds`); the rechecks still use legacy
  `orgDAL.findOrgsWhereUserIsLastMember` / `membershipUserDAL.findOrgsWhereUserIsLastAdmin`, which must keep the same
  rules, so change both together. `users/service-deletion.integration-test.ts` covers the composition with cases the
  legacy SQL also passes; nothing runs the rechecks against it. Both deletes emit one `UserDeletedEventV1`
  (`com.infisical.user-accounts.user.deleted.v1`, `{ userId }`) per deleted row through the outbox in that transaction, one per user so a bulk delete never nears the payload
  limit; nothing consumes it yet. Delete users only through `within(tx)`, or a consumer misses the deletion; the one
  exception is `orphanSweepService`, whose accounts have no membership or password left and emit nothing.
- **`secretsActivationService.checkStatus`** decides the member-invite banner: the actor needs `Member` create, and
  an org older than `SECRETS_ACTIVATION_ORG_MAX_AGE_MONTHS` with at least `SECRETS_ACTIVATION_ORG_MAX_MEMBERS` members
  gets nothing (`organizationsService.findCreatedAt`, and Access Control's accepted user members paged until enough are
  not ghosts). Each call moves the user along the stages on the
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
  entries are read from the key store primary. Sessions never join a caller's transaction: a caller revokes or
  creates them after its own commit. The one exception is `within(tx)` (`TSessionTransaction`, only `createSession`),
  which the OAuth Server uses to create an MCP connection's session in the transaction that records its
  `oauth_authorizations` row; it takes no lock and makes no network call. `pageSessionsByDevice` lists a device's
  sessions by id for the OAuth Server's REST consent and token exchange, which pass over the ones it recorded as MCP
  connections themselves; never read `oauth_authorizations` here. `findSessionById` finds a session by id alone, for
  the OAuth Server's MCP connection revoke, which holds a connection's session id but not its user.
  `authenticateAccessToken` returns `sessionLastUsed` from the row it already read, and `markSessionUsed` (each MCP
  tool call) writes `lastUsed` only when it is more than `SESSION_LAST_USED_RESOLUTION_MS` (5 minutes) old, as a
  conditional update, so most calls cost no query. `revokeSession` returns whether a row was deleted. `issueSessionTokens`
  signs a sign-in's access and refresh tokens (sign-in's `issueUserTokens` ends in it) and refresh signs through the same
  claim set, so never sign a session token anywhere else. `issueDelegatedTokens` is the only signer of an OAuth application's tokens: the
  OAuth Server passes the claims (`TDelegatedTokenClaims`: `scopes` or `delegation: "full"`, never both) and the
  lifetimes, on a session it found or created, and reads users and aliases through `userService.findUser` and
  `federatedAccountService.findAlias`.
- **`oneTimeTokenService`** owns `auth_tokens`: one live token per user, type and org, only its hash stored, lifetimes
  and tries per `TokenType` on the `OneTimeToken` model (`policyFor`). `consume` reads the primary and compares against
  a dummy hash when no token exists. Email signup codes live in the key store (`EmailSignupOtpCache`), not the table.
- **MFA.** `mfaFactorService` owns the factors and the account's MFA state: enrolled methods (strongest first,
  `MfaPolicy.methodPriority`), enable and disable with a fresh recovery code set (`activateMfa`, `deactivateMfa`),
  the selected method, the authenticator app (`registerTotp`, `verifyTotpConfig`, `verifyTotp`, each code good once
  through `MfaChallengeCache.claimTotpCode`) and recovery codes (`consumeRecoveryCode` under a row lock). Removing a
  factor goes through `removeFactor` (the authenticator app and passkeys both), which runs `resolveMethodAfterRemoval`
  (refusing when MFA is on and nothing else is usable), then deletes the factor and selects the replacement in one
  transaction. The enforcing-org read is Organizations' `findRootMfaSettings` and `listMfaEnforcingOrgs`; don't
  query `organizations` here. `passkeyService` owns `webauthn_credentials` and the WebAuthn ceremonies (ES256 and
  RS256 only, EdDSA fails under FIPS). `mfaLockoutService` owns the progressive sign-in lock on `users` and the
  step-up lockout and recent-auth markers in the key store, which are keyed by the login session (`tokenVersionId`),
  never by user alone.
  `mfaSessionService` owns step-up sessions (`MfaSession` model, `authorizes` is the one guard every consumer gates
  on) and `getStepUpMethod` / `getFactorEnrollmentStepUpMethods`. `MfaPolicy` is the pure rule set over an org's MFA
  settings (required, allowed methods, SSO trust, which challenge to raise). Legacy callers (`org-service`, PAM) take `Pick<TMfaFactorService, ...>` and `MfaPolicy`, and catch the domain
  error kinds (`EntityNotFoundError`, `RuleViolationError`), never the legacy error classes. A `SESSION_MFA_REQUIRED`
  refusal is a `RuleViolationError` with that `name` and `details: { mfaSessionId, mfaMethod }`.
  Tests build everything with `testing/arrange-mfa.ts` (`arrangeMfa`, `arrangeMfaScenario`); the stores have contract
  suites in `testing/mfa-store-contract.ts`.
- **`signInService`** is password sign-in (`login1`, `login2`, `login`), `select-organization` and the sign-in MFA step
  (`router/sign-in-router.ts` under `/api/v3/auth`, `router/sign-in-mfa-router.ts` under `/api/v2/auth`), plus
  `issueUserTokens` and `issueProviderSession`, which every other sign-in (SSO, social, signup, super-admin) ends in.
  It writes the membership's sign-in columns through Access Control's `recordUserLogin` and `acceptUserInvitation`.
  **Sign-in services never record audit logs.** They return `TSignInAudit` entries (event types and metadata as the
  legacy services wrote them) and the router records them with `recordSignInAudits` (`router/helpers/`), on
  `actorContextService.forPrincipal`, or the platform actor when `principal` is null. A refusal that must be audited
  throws `AuditedSignInRefusal`; audits of writes that committed before a later failure ride on the error through
  `withSignInAudits`, so a router (or a passport strategy, which answers the request itself) records
  `signInAuditsOf(error)` before answering. Keep cookie names, passport keys and session prefixes verbatim.
- **`federatedAccountService`** is the port identity providers sign people in through: `findExternalAccount`,
  `resolveExternalAccount`, `signInWithExternalAccount`, and `queryOrgMemberAccounts` for invite and removal paths
  that name people by IdP identifier, and `listLinkedAccounts` (accounts with their verified aliases of one type,
  ghosts left out) for the GitHub team sync. Every provider difference is a value the caller passes (`mailboxTrust`,
  `adoptPlaceholder`, `providerLink`, `profileSync`, `verificationMailFailure`); never branch on the
  provider inside it. Rules that must hold:
  - `resolveExternalAccount` only creates or links the user and alias, in this domain's transaction. It never adds an
    org membership: User Federation does that afterwards through Org Core (see its `AGENTS.md`), so an unaccepted
    account it reuses is touched first, or the orphan sweep could delete it before the membership lands.
  - Callers pass `expectedAliasId` (the alias `findExternalAccount` returned, or null). A sign-in whose alias changed
    since is a `StateConflictError`, and a new alias is inserted under an advisory lock on the provider identity with a
    re-read, because SSO aliases have no unique index.
  - A stale alias (`UserAlias.isStaleFor`: unverified, and the asserted address is none of the account's) gets no
    writes and no session; callers pass `skipWritesWhenStale`, and skip the membership and their group sync on
    `isStale`.
  - Placeholder adoption (OIDC only) refuses anything a person claimed, anything already aliased, identifiers that are
    not canonical lowercase, and placeholders with no membership in the login org or with one outside its sub-org
    family; an inactive membership in the login org fails the sign-in. `UserStore.saveIdentity` runs in a savepoint so
    losing the race to another account yields to the winner without aborting the caller's transaction.
  - The IdP profile sync (`profileSync`) never fails a sign-in, renames only between org-owned domains
    (`TEmailDomainOwnership`, Organizations EE's `emailDomainService.isEmailDomainOwnedBy`) and never onto an occupied
    address; skips are audited as `SSO_USER_EMAIL_SYNC_SKIPPED`.
  - `queryOrgMemberAccounts` runs only after an exact `username` lookup missed, matches `externalId` exactly (never
    case-folded), only org-scoped alias types in the org or its root, treats an identifier reaching two users as
    ambiguous, and never returns ghosts. `services/federated-accounts/service.integration-test.ts` holds the tenant
    isolation cases.
- **Dependents registered by `domains.ts`** (`register`, read lazily): `googleSsoLogins` (User Federation's
  `orgSsoSettingsService`: `signInService` stamps the root org's `googleSsoAuthLastUsed` through it on a Google
  sign-in). Never import User Federation for it; lint bans it.
- **`credentialService`** owns passwords and account recovery: the password setup email and `setupPassword`
  (`/api/v1/password`), the signed-in change and the recovery-token reset (`/api/v2/password`), and the recovery flow
  (`/api/v1/account-recovery`: `sendRecoveryEmail`, `verifyRecoveryEmail`, `enableEmailAuth`). The breach check runs
  before a one-time token or recovery token is spent, so a refused password leaves the link usable, and a recovery
  token is claimed in `AccountRecoveryTokenCache` for as long as the JWT lives. `sendRecoveryEmail` sends the mail
  without awaiting it, so timing never reveals whether the account exists; keep it that way. Every password write
  signs the user out everywhere through `sessionService.revokeAllSessions`. A mail the caller waits on (the password
  setup code, the email change codes) goes through `sendMailOrThrow`, so a failed send is an `ExternalSystemError`
  named `SmtpError` rather than a silent success.
- **`emailChangeService`** is the three-step change (`requestChange`, `verifyCurrentEmail`, `updateEmail`, under
  `/api/v2/users/me/email-change/*` and `PATCH /me/email`). The first two steps take at least two seconds each, so
  timing cannot disclose whether an address has an account. The final step changes the user row and deletes the aliases in one
  transaction (`TEmailChangeStores`), and mail and session revocation stay outside it. Whether the address is managed
  elsewhere is the declared `TManagedEmailPolicy`, satisfied by Organizations EE's
  `emailDomainService.findManagedEmailReason` (SCIM or an enforcing org's verified domain); the domain never reads
  org tables itself.
- **`signupService`** is email signup before the account is completed and the onboarding answers after
  (`router/signup-router.ts` under `/api/v3/signup`: `/email/signup`, `/email/verify`, `/onboarding`). The sign-up
  policy, captcha, disposable-address and SSO-enforced-domain refusals all run before the cooldown starts. An address
  whose account already finished signing up gets the `SignupExistingAccount` note instead of a code, and a failed send
  of that note is swallowed, so the answer never tells whether an account exists; keep both. The account is created
  only once the code proves the address. Whether a domain enforces SSO is the declared `TSsoEnforcedDomains`
  (Organizations EE's `emailDomainService.isDomainSsoEnforced`, a verified domain of an org that enforces SSO; SCIM
  does not count here, unlike `findManagedEmailReason`). Product analytics for the onboarding answers go through the
  router's `TSignupTelemetry` hook (built in `server/routes/v3/index.ts`). Legacy `completeAccount` writes the user and
  alias through `signupService.within(sealKnexTransaction(tx))` (`TSignupTransaction`: `completeEmailSignup`,
  `confirmProviderSignup`), because creating the user's org shares its transaction. `sendEmailVerificationCode`
  (`POST /api/v2/users/me/emails/code`) mails a provider signup its confirmation code.
- **`inviteeAccountService`** gives Org Management's invitations their accounts and checks nothing:
  `provisionInvitees` touches the unaccepted accounts an invitation reuses and finds or creates an invited placeholder
  (with its key row) per new address, in one transaction; Org Management then adds the memberships through Org Core in
  its own. A failed add leaves the accounts: a retry reuses them and `orphanSweepService` removes the rest. Super-admin
  org create calls `inviteeAccountService.within(sealKnexTransaction(tx)).findOrCreateInvitees` in its transaction.
- **`orphanSweepService`** runs as the `user-orphan-sweep` cron (registered in `start()`, primary instance only). It
  deletes accounts that are not accepted, have no password, no membership of any scope and no group membership, are
  neither ghost users nor server admins, and were not touched for a week. Each batch is one transaction:
  `UserStore.lockOrphanCandidates` locks the candidates `FOR UPDATE SKIP LOCKED`, Access Control's
  `within(tx).findUsersWithAnyMembership` drops the ones with a membership, and `deleteOrphans` rechecks the user
  columns. Keep the lock before the membership read: a membership insert holds the user row, so it is skipped or waits
  for the commit, and never lands on a deleted account. It pages by id past pending invitations and stops a run after
  50,000 deletions. An alias does not
  protect an account (an SSO retry recreates it), and an email signup verified but never completed counts as an orphan
  once the week passes. Anything that creates an account before adding its membership in another transaction
  must touch `updatedAt` on reuse, or the sweep can delete an account it is about to add.
- **`serverAdminService`** is the server admin's user list and the server admin flag (`router/server-admin-router.ts`,
  the `/user-management/users` routes under `/api/v1/admin`). Granting needs the instance user management
  entitlement, and the last server admin can't be revoked; both read the primary.
- **`emailDispatchService`** holds the abuse throttles for mail to a caller-chosen address (cooldown, per-mailbox send
  cap, traffic probes), keyed on HMACs of the normalized mailbox, never the address or the IP. The public email endpoints
  call its `verifyPublicEmailCaptcha`, which records a refused captcha, and `probeTraffic` records new sources and
  mailboxes itself; the order of the admission steps stays with each caller. **`captchaService`** gates login after repeated failures and the public email endpoints;
  the login gate is inert without `CAPTCHA_SECRET`, the public email gate without `CAPTCHA_SECRET` and
  `CAPTCHA_SITE_KEY`, and the provider call lives in `clients/captcha`.
- **Caches:** `RefreshGraceCache`, `EmailSignupOtpCache`, `MfaSessionCache`, `MfaChallengeCache`, `MfaLockoutCache`,
  `EmailDispatchCache` and `AccountRecoveryTokenCache` use
  `KeyStorePrefixes` / `KeyStoreTtls` verbatim; pods of the previous release read the same entries during a rolling
  deploy.
- **User group members are EE** (`ee/`): `userGroupMembershipService` checks no permission. `addUsers` /
  `removeUsers` each open their own transaction, for Org Management's group member routes, which authorize first, and
  for the GitHub team sync and OIDC (one call per group); `applyUserGroupChanges` applies a list of adds and removes
  in order in one transaction, for the SAML, LDAP and GitHub user syncs; `within(tx).addUsers` / `removeUsers` are for
  SCIM, which calls them in its own transaction. It turns users into members (pending until they accept the org invite) and refuses missing ones
  when `strict`; the rows and events are Access Control's `groupMemberService`. Resolve `rootOrgId`
  (`resolveRootOrgId`) before opening the transaction, since that read goes to the pool.
- **Router:** `router/session-router.ts` serves `/api/v1/auth` (`logout`, `checkAuth`, `token`) and
  `/api/v2/users/me/sessions` (list, revoke one, revoke all). `router/user-router.ts` serves `GET /api/v1/user`, `/duplicate-accounts`, `/me/project-favorites`
  (GET, PUT), `/me/:username/groups`, `/api/v1/user-action`, `/api/v1/user-activation/secrets`,
  `/api/v1/user-engagement/me/wish`, and `PATCH /api/v2/users/me/name`, `PUT /me/auth-methods`, `GET /me`, `POST /me/emails/code`,
  `GET /me/deletion-eligibility`, and the three email-change routes. `router/credential-router.ts` serves `/api/v1/password`, `/api/v2/password` and
  `/api/v1/account-recovery`. `router/mfa-router.ts` serves the v1 unlock, TOTP, recovery code and passkey routes under
  `/api/v1/user`, the v2 `/me/mfa*` routes under `/api/v2/users`, and `/api/v2/mfa-sessions`; `router/helpers/step-up.ts`
  is the `ensureStepUpMfa` gate other routers call before a sensitive change. Each mounts beside the legacy router at the same prefix, which keeps the routes that
  haven't moved.
- **Declared exception, readers of `users`:** these stores read the table directly until this domain exposes the
  reads they need: Secrets' `member-name-store` and `environment-store`, Projects' `project-store` and
  `project-identity-store`, Project Management EE's `project-template-store` and `project-privilege-lookup-store`, and
  Organizations' `billable-actor-store`.
- **Deferred legacy writers:** `db/seeds/1-user.ts` inserts the seeded user's session directly.
- **Deferred legacy writers of `users`:** `user-dal.ts` callers in SCIM user changes, `org-service` and super-admin (`adminSignUp`
  and `bootstrapInstance` create the first admin inside a transaction shared with the org they create), and
  `announcement-service` (`lastSeenAnnouncementId`). `auth-signup-service.completeAccount` writes `users` and `user_aliases` through
  `signupService.within`, but still accepts the invited membership with `orgDAL.updateMembership` and creates the org
  through `orgService.createOrganization` in the same transaction. Each `user-dal.ts` method goes with its last
  caller.
