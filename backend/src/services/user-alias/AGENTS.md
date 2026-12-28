# User aliases: provisioning identifiers and IdP profile sync

Read before changing `user-alias-dal.ts`, SCIM user handlers, or any invite / removal path that resolves people by
identifier. Aliases, the resolver, placeholder adoption and the IdP profile sync belong to User Accounts' federated
account port; its rules are in
[`src/domains/platform/user-accounts/AGENTS.md`](../../domains/platform/user-accounts/AGENTS.md).

## Resolving users from provisioning identifiers

Invite and removal paths resolve a person by `users.username` (always equal to their email). An IdP may only know them
by another identifier (a UPN), which SSO login stores as `user_aliases.externalId`.
`federatedAccountService.queryOrgMemberAccounts` is the one place that maps it. It is wired into `$resolveUsers`
(`membership-user-service.ts`), `project-membership-service.ts`, Org Management's `invitationService`, PAM's
`addProductUserMembers` and Agent Vault's member adds.

- **Run it only after an exact `username` lookup missed**, so an alias never shadows a real account.
- **Invite routes lowercase their input**, so mixed-case identifiers cannot be provisioned today; fixing that means
  relaxing input validation, not the comparison, which matches the case-sensitive IdP subject exactly.
- **Ambiguity is an error.** Report `ambiguousIdentifiers` back to the caller; guessing which human it names grants
  access to the wrong person.
- **Dedupe resolved users by `id`**, or one request naming someone twice hits `membership_unique_user_org` as a 500.
- **SCIM reads match `userName` against every alias a user has, not the newest.** SSO login mints a new alias when the
  subject differs, and matching only the newest made users vanish from `GET /Users?filter=...`, so the IdP
  re-provisioned them. User Federation's `ScimDirectoryStore.memberQuery` uses a per-user `EXISTS` so negation (`ne`,
  `not`) stays correct, and the list query keeps a total order for `startIndex` paging.

## Email changes from the IdP

SCIM follows the same gate as the SSO profile sync: `updateScimUser` / `replaceScimUser` accept email changes via
`$resolveScimEmailChange` and answer an occupied address with `409 uniqueness`. Self-service email change is refused
when User Accounts' `TManagedEmailPolicy` says the next login would overwrite it.
