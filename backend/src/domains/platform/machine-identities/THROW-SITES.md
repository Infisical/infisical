# Machine Identities: legacy throw sites

Working file for the migration phases; Phase 5 deletes it. It maps every error the legacy identity code throws to
the domain kind that replaces it and to what the client sees after `toHttpError` (`server/lib/domain-errors.ts`) and
the error handler (`server/plugins/error-handler.ts`). The goal is an identical response for every row: same status,
same `error` (the class `name`), same `message`.

Scope: `services/identity`, `identity-v2`, `identity-access-token`, `identity-project`, `membership-identity`,
`identity-ua`, the 12 `identity-*-auth` folders, `ee/services/identity-auth-template`,
`server/plugins/identity-login-rate-limit.ts`, and the `IDENTITY_ACCESS_TOKEN` case of
`server/plugins/auth/inject-identity.ts` (which throws nothing itself: its refusals come from the access token
service). The other auth modes in `inject-identity.ts` (SCIM's `ScimRequestError`, Agent Vault's
`ProxyTokenRejected`, gateway, relay, KMIP, API key) are out of scope and stay where they are.

## Mapping by kind

| Legacy throw (status, `error` name) | Domain kind | Client sees after mapping | Identical? |
| --- | --- | --- | --- |
| `BadRequestError` 400, `BadRequest` | `RuleViolationError` | 400 `BadRequest`, `details` passed through | yes |
| `BadRequestError` 400 with a custom `name` (`GatewayConnectionError`, `GatewayTokenReviewError`, `KubernetesAuthLoginError`, `KubernetesHostConnectionError`, `KubernetesTokenReviewError`, `TokenReviewerPermissionError`, `GatewayTokenReviewPermissionError`) | `RuleViolationError({ name })` | 400 with that name (`hasDefaultName` is false, so `toHttpError` keeps it) | yes |
| `NotFoundError` 404, `NotFound` | `EntityNotFoundError` | 404 `NotFound` | yes |
| `ConflictError` 409, `Conflict` | `StateConflictError` | 409 `Conflict` | yes |
| `ForbiddenRequestError` 403, `ForbiddenError` (hand-built message, no `details`) | `PermissionDeniedError({ message })` | 403 `ForbiddenError`, no `details` | yes |
| CASL `ForbiddenError` from `throwUnlessCan` / `permission.assert` | domain `permission.assert(...)` (a `PermissionDeniedError` with a `denial`) | 403 `PermissionDenied`, `You are not allowed to <action> on <subject>`, matched rules in `details` | yes (same body by design) |
| Privilege boundary refusal (`assertBounds`, `assertOutranks`) | the same calls on the domain permission | 403 `PermissionBoundaryError` | yes |
| `UnauthorizedError` 401, `UnauthorizedError`, no `detail` | `AuthenticationRefusedError` | 401 `UnauthorizedError` | yes |
| `UnauthorizedError` 401 with `detail` (login refusals, see below) | `AuthenticationRefusedError({ message, details })` | 401 `UnauthorizedError`; `detail` was never in the body | yes |
| `UnauthorizedError` 401 named `KubernetesTokenReviewError` with `detail` | `AuthenticationRefusedError({ name, details })` | 401 `KubernetesTokenReviewError` | yes |
| `RateLimitError` 429, `RateLimitExceeded` (UA and LDAP lockout lock refused) | `RateLimitedError` (added in Phase 0) | 429 `RateLimitExceeded`, counted by `rateLimitExceededCounter` | yes |
| `InternalServerError` 500, `InternalServerError` (the three "Invalid scope provided for the ... factory" dispatch guards) | `ExternalSystemError` if kept; they are unreachable once the scope factories go | 500 `InternalServerError` with the message | yes |
| `DatabaseError` (store queries) | `DatabaseError` from `@app/lib/errors`, the one class a domain keeps; keep each legacy `name` | 500, `Something went wrong` (or 422 for a varchar overflow) | yes |

No legacy throw in scope is unmappable. The one gap, a domain kind for the legacy 429, was closed by adding
`RateLimitedError` with arms in `toHttpError` and `classifyError`.

## Login refusals with `detail`

72 `UnauthorizedError` throws in the login paths carry `detail: { reasonCode, identityId?, orgId?, identityName? }`.
The 401 body is only `reqId`, `statusCode`, `message` and `error` (error handler, `UnauthorizedError` arm), so `detail`
never reaches the client. Its only consumer is the `catch` in each of the 12 login routers, which writes the
`LOGIN_IDENTITY_<METHOD>_FAILED` audit log with `reasonCode` and `message` when `orgId`, `identityId` and
`identityName` are all present.

Decision: no `lib/errors` change. `DomainError` already carries `details`, and a domain router catches the domain
error before the error handler runs `toHttpError`. Phase 2 freezes the refusal shape as a type in the domain
(`TIdentityAuthRefusal = { reasonCode: string; identityId?: string; orgId?: string | null; identityName?: string }`)
and throws `new AuthenticationRefusedError({ message, details })`; the routers narrow `error.details` the same way
they read `error.detail` today.

Reason codes thrown today (keep them verbatim, the audit log metadata carries them): `account_id_not_allowed`,
`arn_not_allowed`, `audience_not_allowed`, `ca_certificate_not_allowed`, `certificate_decode_failed`,
`claim_mismatch`, `claim_not_allowed`, `client_auth_usage_not_allowed`, `client_id_not_found`,
`client_secret_expired`, `client_secret_usage_limit_reached`, `common_name_not_allowed`,
`compute_engine_details_missing`, `discovery_document_fetch_failed`, `invalid_client_secret`, `invalid_credentials`,
`invalid_jwt`, `jwt_verification_failed`, `ldap_auth_not_found`, `missing_audience`, `missing_claim`,
`missing_jwks_uri`, `missing_metadata_claim`, `missing_subject`, `name_not_allowed`, `namespace_not_allowed`,
`no_signing_keys`, `principal_arn_not_allowed`, `project_not_allowed`, `service_account_not_allowed`,
`service_principal_not_allowed`, `signer_mismatch`, `signing_key_not_found`, `signing_key_retrieval_failed`,
`signing_keys_retrieval_failed`, `spiffe_claims_invalid`, `sub_org_unauthorized`, `subject_alt_name_not_allowed`,
`temporarily_locked`, `tenancy_not_allowed`, `tenant_id_mismatch`, `token_not_authenticated`, `token_review_error`,
`too_many_signing_keys`, `username_not_allowed`, `zone_not_allowed`, plus the TLS cert chain codes computed at runtime
(`chainResult.reasonCode`, `directResult.reasonCode` in `identity-tls-cert-auth-service.ts`).

## Catches that must switch to the domain kind

When a throw moves into the domain, these legacy catches stop matching unless they switch class:

- The 12 login routers: `error instanceof UnauthorizedError && error.detail?.orgId ...` becomes
  `error instanceof AuthenticationRefusedError` reading `error.details`.
- LDAP lockout (`withLdapLockout`): counts a failure when `error.status === 401 || error instanceof
  UnauthorizedError`. The domain wrapper must count `AuthenticationRefusedError` (and keep the `status === 401` check
  for errors the LDAP library raises).
- SPIFFE service: two `instanceof UnauthorizedError` checks and one `instanceof BadRequestError` rethrow.
- Auth template service: one `instanceof BadRequestError` rethrow.
- Kubernetes validators already catch the domain `RuleViolationError` (from Gateway); keep that.

## Pass-through throws (not `new XError` in scope)

| Source | Thrown | Client sees | Phase note |
| --- | --- | --- | --- |
| `crypto.jwt().verify` in `verifyAccessTokenJwt` (renew, revoke) | `jwt.JsonWebTokenError` / `TokenExpiredError` | 403 `TokenError` with the error handler's rewritten message | Let it pass through unchanged; wrapping it would change the status |
| `checkIPAgainstBlocklist` (`@app/lib/ip`) at login and token validation | legacy `ForbiddenRequestError` | 403 `ForbiddenError`, "You are not allowed to access this resource from the current IP address" | Pure helper, allowed in a domain, but it throws an HTTP class. Prefer a model method that throws `PermissionDeniedError` with the same message (identical body) |
| `validateIdentityUpdateForSuperAdminPrivileges` (`services/super-admin/super-admin-fns.ts`) | `ForbiddenRequestError` | 403 `ForbiddenError`, "You are attempting to modify an instance admin identity. This requires elevated instance admin privileges" | Legacy file, so not callable from the domain: `AuthMethodAdminService.assertCanManage` reimplements it on `instanceConfigService.isInstanceAdminIdentity` with `PermissionDeniedError` and the same message |
| `blockLocalAndPrivateIpAddresses` (`@app/lib/validator`) | `BadRequestError` | 400 `BadRequest` | Kubernetes, OIDC, JWT, SPIFFE (Phase 3); map to `RuleViolationError` with the same messages or keep the helper |
| `AllowedFieldsSchema.array().parse` (LDAP) | `ZodError` | 422 `ValidationFailure` | Keep as a zod parse so the body stays identical |
| `extractIPDetails` (`@app/lib/ip`) | plain `Error("Failed to extract IP details")` | 500 | Unreachable after `isValidIpOrCidr` passes |
| `identity-spiffe-auth-fns.ts` `Invalid SPIFFE ID` and `identity-v2/identity-types.ts` `Unexpected membership scope` | plain `Error` | 500 | Keep as plain `Error` (programmer error) |
| `@app/lib/credential-checks/*` (AWS, GCP, Kubernetes) | see each helper | unchanged | Phase 3 track A and B |

## Throws by folder

| Folder | BadReq | NotFound | ForbiddenReq | Unauthorized | Conflict | RateLimit | InternalServer | Database |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `ee/services/identity-auth-template` | 12 | 8 | 1 |  | 2 |  |  |  |
| `server/plugins` |  |  |  |  |  | 1 |  |  |
| `services/identity` | 8 | 7 | 3 |  |  |  |  | 13 |
| `services/identity-access-token` | 1 |  |  | 14 |  |  |  | 4 |
| `services/identity-alicloud-auth` | 9 | 7 | 4 | 3 |  |  |  |  |
| `services/identity-aws-auth` | 11 | 7 | 4 | 4 |  |  |  |  |
| `services/identity-azure-auth` | 10 | 6 | 4 | 5 |  |  |  |  |
| `services/identity-gcp-auth` | 13 | 6 | 4 | 6 |  |  |  |  |
| `services/identity-jwt-auth` | 10 | 6 | 6 | 12 |  |  |  |  |
| `services/identity-kubernetes-auth` | 44 | 15 | 4 | 7 |  |  |  |  |
| `services/identity-ldap-auth` | 20 | 12 | 5 | 7 |  | 1 |  |  |
| `services/identity-oci-auth` | 11 | 7 | 4 | 5 |  |  |  |  |
| `services/identity-oidc-auth` | 16 | 8 | 5 | 17 |  |  |  |  |
| `services/identity-project` |  | 2 |  |  |  |  |  | 3 |
| `services/identity-spiffe-auth` | 19 | 7 | 5 | 8 |  |  |  |  |
| `services/identity-tls-cert-auth` | 15 | 7 | 4 | 9 |  |  |  |  |
| `services/identity-token-auth` | 13 | 14 | 9 | 1 |  |  |  |  |
| `services/identity-ua` | 19 | 17 | 9 | 7 |  | 1 |  | 1 |
| `services/identity-v2` | 9 | 4 |  |  |  |  | 2 | 3 |
| `services/membership-identity` | 14 | 2 |  |  |  |  | 1 | 4 |

## Appendix: every throw site

Generated from the legacy files at the start of the migration (line numbers are for that tree). `+detail` marks a
login refusal carrying `detail`.

### ee/services/identity-auth-template

| Site | Legacy | Domain kind | Client sees | Message |
| --- | --- | --- | --- | --- |
| `identity-auth-template-dal.ts:93` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | `Templates with auth method '${authMethod}' are not supported` |
| `identity-auth-template-fns.ts:15` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Auth template '${template.name}' was deleted while this request was in progress` |
| `identity-auth-template-fns.ts:20` | ConflictError 409 | StateConflictError | 409 `Conflict` | `Auth template '${template.name}' was modified while this request was in progress. Retry the request.` |
| `identity-auth-template-service.ts:97` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to use identity auth template due to plan restriction. Upgrade plan to access machine identity auth templates." |
| `identity-auth-template-service.ts:130` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | `Could not resolve the host of the ${fieldLabel} '${sanitizeUrlForLog(url)}'. Check the URL and that the host resolves from Infisical.` |
| `identity-auth-template-service.ts:183` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | { message: issues[0].message |
| `identity-auth-template-service.ts:202` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Your current plan does not support gateway usage with identity k8s auth. Please upgrade your plan or contact Infisical Sales for assistance |
| `identity-auth-template-service.ts:211` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Your current plan does not support gateway pools. Please upgrade to an Enterprise plan." |
| `identity-auth-template-service.ts:238` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | { message: getMissingGatewayMessage(gatewayId) |
| `identity-auth-template-service.ts:247` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | `Gateway pool with ID '${gatewayPoolId}' was not found in this organization. Select an existing gateway pool for the template.` |
| `identity-auth-template-service.ts:398` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | "Template not found" |
| `identity-auth-template-service.ts:419` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | `Template fields [${invalidKeys.join(", ")}] are not valid for a '${template.authMethod}' auth template` |
| `identity-auth-template-service.ts:445` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | `Auth template '${template.name}' is linked to server admin identity '${adminIdentity.identityName}'. Ask a server admin to update it, or un |
| `identity-auth-template-service.ts:561` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Changing an LDAP auth template's URL requires supplying bindPass. The stored bind password cannot be read back, and the new URL is applied |
| `identity-auth-template-service.ts:595` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | "Template not found" |
| `identity-auth-template-service.ts:608` | ConflictError 409 | StateConflictError | 409 `Conflict` | `${uncheckedCount} ${uncheckedCount === 1 ? "identity was" : "identities were"} linked to auth template '${template.name}' while it was bein |
| `identity-auth-template-service.ts:714` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | "Template not found" |
| `identity-auth-template-service.ts:731` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | "Template not found" |
| `identity-auth-template-service.ts:751` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | `Deleting templates with auth method '${template.authMethod}' is not supported` |
| `identity-auth-template-service.ts:780` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | "Template not found" |
| `identity-auth-template-service.ts:858` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | "Template not found" |
| `identity-auth-template-service.ts:875` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | "Template not found" |
| `identity-auth-template-service.ts:903` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | `Unlinking templates with auth method '${template.authMethod}' is not supported` |

### server/plugins

| Site | Legacy | Domain kind | Client sees | Message |
| --- | --- | --- | --- | --- |
| `identity-login-rate-limit.ts:95` | RateLimitError 429 | RateLimitedError | 429 `RateLimitExceeded` | `Rate limit exceeded. Please try again in ${retryAfterInSeconds} seconds` |

### services/identity

| Site | Legacy | Domain kind | Client sees | Message |
| --- | --- | --- | --- | --- |
| `identity-credential-alert-dal.ts:105` | DatabaseError 500 `FindExpiringUaClientSecrets` | DatabaseError (unchanged) | 500 `DatabaseError` "Something went wrong" | { error, name: "FindExpiringUaClientSecrets" |
| `identity-credential-alert-dal.ts:150` | DatabaseError 500 `FindExpiringTokenAuthTokens` | DatabaseError (unchanged) | 500 `DatabaseError` "Something went wrong" | { error, name: "FindExpiringTokenAuthTokens" |
| `identity-credential-alert-dal.ts:169` | DatabaseError 500 `FindIdentityInOrg` | DatabaseError (unchanged) | 500 `DatabaseError` "Something went wrong" | { error, name: "FindIdentityInOrg" |
| `identity-credential-alert-dal.ts:180` | DatabaseError 500 `IsIdentityInProject` | DatabaseError (unchanged) | 500 `DatabaseError` "Something went wrong" | { error, name: "IsIdentityInProject" |
| `identity-credential-alert-dal.ts:192` | DatabaseError 500 `GetProjectType` | DatabaseError (unchanged) | 500 `DatabaseError` "Something went wrong" | { error, name: "GetProjectType" |
| `identity-credential-alert-dal.ts:205` | DatabaseError 500 `FindIdentitiesByIds` | DatabaseError (unchanged) | 500 `DatabaseError` "Something went wrong" | { error, name: "FindIdentitiesByIds" |
| `identity-credential-alert-dal.ts:216` | DatabaseError 500 `FindUserLabelById` | DatabaseError (unchanged) | 500 `DatabaseError` "Something went wrong" | { error, name: "FindUserLabelById" |
| `identity-credential-alert-provider.ts:422` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Identity '${input.resourceId}' was not found in this organization` |
| `identity-credential-alert-provider.ts:426` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | `Identity '${input.resourceId}' belongs to the parent organization. Create this alert in that organization, where the identity's authenticat |
| `identity-credential-alert-provider.ts:432` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | `Identity '${input.resourceId}' belongs to a project. Create this alert within that project so its identity permissions are enforced.` |
| `identity-credential-alert-provider.ts:440` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Identity '${input.resourceId}' is not a member of this project` |
| `identity-credential-alert-provider.ts:474` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Project-wide identity permission is required to manage an alert that is not bound to a specific identity" |
| `identity-dal.ts:75` | DatabaseError 500 `Get identities by filter` | DatabaseError (unchanged) | 500 `DatabaseError` "Something went wrong" | { error, name: "Get identities by filter" |
| `identity-org-dal.ts:151` | DatabaseError 500 `FindOne` | DatabaseError (unchanged) | 500 `DatabaseError` "Something went wrong" | { error, name: "FindOne" |
| `identity-org-dal.ts:403` | DatabaseError 500 `FindByOrgId` | DatabaseError (unchanged) | 500 `DatabaseError` "Something went wrong" | { error, name: "FindByOrgId" |
| `identity-org-dal.ts:449` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | `Invalid ${String(attr)} provided` |
| `identity-org-dal.ts:675` | DatabaseError 500 `FindByOrgId` | DatabaseError (unchanged) | 500 `DatabaseError` "Something went wrong" | { error, name: "FindByOrgId" |
| `identity-org-dal.ts:699` | DatabaseError 500 `countAllOrgIdentities` | DatabaseError (unchanged) | 500 `DatabaseError` "Something went wrong" | { error, name: "countAllOrgIdentities" |
| `identity-org-dal.ts:734` | DatabaseError 500 `countSecretManagerProjectIdentities` | DatabaseError (unchanged) | 500 `DatabaseError` "Something went wrong" | { error, name: "countSecretManagerProjectIdentities" |
| `identity-service.ts:101` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to assign custom role to identity due to plan RBAC restriction. Upgrade to Infisical Enterprise to assign custom roles." |
| `identity-service.ts:126` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Organization with ID '${orgId}' not found` |
| `identity-service.ts:128` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to create identity due to identity limit reached. Upgrade plan to create more identities." |
| `identity-service.ts:196` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with id ${id}` |
| `identity-service.ts:212` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to assign custom role to identity due to plan RBAC restriction. Upgrade to Infisical Enterprise to assign custom roles." |
| `identity-service.ts:248` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | `Identity is managed by project` |
| `identity-service.ts:252` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | { message: LOG_UNSAFE_TEXT_MESSAGE |
| `identity-service.ts:309` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with id ${id}` |
| `identity-service.ts:330` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with id ${id}` |
| `identity-service.ts:353` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | `Identity is managed by project` |
| `identity-service.ts:358` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Identity has delete protection" |
| `identity-service.ts:466` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with id ${identityId}` |

### services/identity-access-token

| Site | Legacy | Domain kind | Client sees | Message |
| --- | --- | --- | --- | --- |
| `identity-access-token-dal.ts:29` | DatabaseError 500 `IdAccessTokenFindOne` | DatabaseError (unchanged) | 500 `DatabaseError` "Something went wrong" | { error, name: "IdAccessTokenFindOne" |
| `identity-access-token-fns.ts:60` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Token is not an identity access token" |
| `identity-access-token-fns.ts:75` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | "Invalid identity access token claims, please re-authenticate" |
| `identity-access-token-fns.ts:448` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | `${messagePrefix}: access token is bound to a client certificate, but no client certificate was presented. Send every request through the TL |
| `identity-access-token-fns.ts:455` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | `${messagePrefix}: the client certificate header could not be read. The TLS-terminating proxy must forward the certificate chain URL-encoded |
| `identity-access-token-fns.ts:463` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | `${messagePrefix}: the presented client certificate does not match the certificate the access token is bound to` |
| `identity-access-token-revocation-dal.ts:45` | DatabaseError 500 `IdentityAccessTokenRevocationInsert` | DatabaseError (unchanged) | 500 `DatabaseError` "Something went wrong" | { error, name: "IdentityAccessTokenRevocationInsert" |
| `identity-access-token-revocation-dal.ts:58` | DatabaseError 500 `IdentityAccessTokenRevocationDeleteByScope` | DatabaseError (unchanged) | 500 `DatabaseError` "Something went wrong" | { error, name: "IdentityAccessTokenRevocationDeleteByScope" |
| `identity-access-token-revocation-dal.ts:96` | DatabaseError 500 `IdentityAccessTokenRevocationFindActiveForToken` | DatabaseError (unchanged) | 500 `DatabaseError` "Something went wrong" | { error, name: "IdentityAccessTokenRevocationFindActiveForToken" |
| `identity-access-token-service.ts:244` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | { message: revocationDenyReasonToMessage(parsed.deny, messagePrefix) |
| `identity-access-token-service.ts:320` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | { message: revocationDenyReasonToMessage(denyReason, messagePrefix) |
| `identity-access-token-service.ts:415` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | "Cannot renew revoked or unknown access token" |
| `identity-access-token-service.ts:479` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | "Identity access token exceeded max age, please re-authenticate" |
| `identity-access-token-service.ts:497` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | "Failed to authorize: token usage limit reached" |
| `identity-access-token-service.ts:525` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | "Failed to authorize: token usage could not be recorded, please retry the request" |
| `identity-access-token-service.ts:530` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | "Failed to authorize: token usage limit reached" |
| `identity-access-token-service.ts:583` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | "Identity access token exceeded max age, please re-authenticate" |
| `identity-access-token-service.ts:620` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | "Cannot renew exhausted access token" |
| `identity-access-token-service.ts:636` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | "Cannot renew: identity access token has reached its max TTL" |

### services/identity-alicloud-auth

| Site | Legacy | Domain kind | Client sees | Message |
| --- | --- | --- | --- | --- |
| `identity-alicloud-auth-service.ts:100` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | "Alibaba Cloud auth method not found for identity, did you configure Alibaba Cloud auth?" |
| `identity-alicloud-auth-service.ts:109` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | "Identity not found" |
| `identity-alicloud-auth-service.ts:141` | UnauthorizedError 401 +detail `arn_not_allowed` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Access denied: Alibaba Cloud account ARN not allowed.", |
| `identity-alicloud-auth-service.ts:157` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Sub organization with slug ${organizationSlug} not found` |
| `identity-alicloud-auth-service.ts:167` | UnauthorizedError 401 +detail `sub_org_unauthorized` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | `Identity not authorized to access sub organization ${organizationSlug}`, |
| `identity-alicloud-auth-service.ts:280` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-alicloud-auth-service.ts:282` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-alicloud-auth-service.ts:286` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add Alibaba Cloud Auth to already configured identity" |
| `identity-alicloud-auth-service.ts:292` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Access token TTL cannot be greater than max TTL" |
| `identity-alicloud-auth-service.ts:313` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add IP access range to access token due to plan restriction. Upgrade plan to add IP access range." |
| `identity-alicloud-auth-service.ts:318` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The IP is not a valid IPv4, IPv6, or CIDR block" |
| `identity-alicloud-auth-service.ts:371` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-alicloud-auth-service.ts:373` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-alicloud-auth-service.ts:377` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | "The identity does not have Alibaba Cloud Auth attached" |
| `identity-alicloud-auth-service.ts:389` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Access token TTL cannot be greater than max TTL" |
| `identity-alicloud-auth-service.ts:410` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add IP access range to access token due to plan restriction. Upgrade plan to add IP access range." |
| `identity-alicloud-auth-service.ts:415` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The IP is not a valid IPv4, IPv6, or CIDR block" |
| `identity-alicloud-auth-service.ts:461` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-alicloud-auth-service.ts:463` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-alicloud-auth-service.ts:467` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have Alibaba Cloud Auth attached" |
| `identity-alicloud-auth-service.ts:503` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-alicloud-auth-service.ts:505` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-alicloud-auth-service.ts:509` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have Alibaba Cloud auth" |

### services/identity-aws-auth

| Site | Legacy | Domain kind | Client sees | Message |
| --- | --- | --- | --- | --- |
| `identity-aws-auth-service.ts:108` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | "AWS auth method not found for identity, did you configure AWS auth?" |
| `identity-aws-auth-service.ts:115` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | "Identity not found" |
| `identity-aws-auth-service.ts:160` | UnauthorizedError 401 +detail `account_id_not_allowed` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Access denied: AWS account ID not allowed.", |
| `identity-aws-auth-service.ts:192` | UnauthorizedError 401 +detail `principal_arn_not_allowed` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | `Access denied: AWS principal ARN not allowed. [principal-arn=${formattedArn}]`, |
| `identity-aws-auth-service.ts:209` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Sub organization with slug ${organizationSlug} not found` |
| `identity-aws-auth-service.ts:219` | UnauthorizedError 401 +detail `sub_org_unauthorized` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | `Identity not authorized to access sub organization ${organizationSlug}`, |
| `identity-aws-auth-service.ts:341` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-aws-auth-service.ts:343` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-aws-auth-service.ts:347` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add AWS Auth to already configured identity" |
| `identity-aws-auth-service.ts:353` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Access token TTL cannot be greater than max TTL" |
| `identity-aws-auth-service.ts:357` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | { message: AWS_TRUST_BINDING_REQUIRED_MESSAGE |
| `identity-aws-auth-service.ts:378` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add IP access range to access token due to plan restriction. Upgrade plan to add IP access range." |
| `identity-aws-auth-service.ts:383` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The IP is not a valid IPv4, IPv6, or CIDR block" |
| `identity-aws-auth-service.ts:440` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-aws-auth-service.ts:442` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-aws-auth-service.ts:446` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | "The identity does not have AWS Auth attached" |
| `identity-aws-auth-service.ts:459` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | { message: AWS_TRUST_BINDING_REQUIRED_MESSAGE |
| `identity-aws-auth-service.ts:466` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Access token TTL cannot be greater than max TTL" |
| `identity-aws-auth-service.ts:487` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add IP access range to access token due to plan restriction. Upgrade plan to add IP access range." |
| `identity-aws-auth-service.ts:492` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The IP is not a valid IPv4, IPv6, or CIDR block" |
| `identity-aws-auth-service.ts:540` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-aws-auth-service.ts:542` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-aws-auth-service.ts:546` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have AWS Auth attached" |
| `identity-aws-auth-service.ts:582` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-aws-auth-service.ts:584` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-aws-auth-service.ts:588` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have aws auth" |

### services/identity-azure-auth

| Site | Legacy | Domain kind | Client sees | Message |
| --- | --- | --- | --- | --- |
| `identity-azure-auth-fns.ts:26` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | "Invalid signing key" |
| `identity-azure-auth-service.ts:95` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | "Azure auth method not found for identity, did you configure Azure Auth?" |
| `identity-azure-auth-service.ts:102` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | "Identity not found" |
| `identity-azure-auth-service.ts:122` | UnauthorizedError 401 +detail `tenant_id_mismatch` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Tenant ID mismatch", |
| `identity-azure-auth-service.ts:141` | UnauthorizedError 401 +detail `service_principal_not_allowed` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | `Service principal '${azureIdentity.oid}' not allowed`, |
| `identity-azure-auth-service.ts:158` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Sub organization with slug ${organizationSlug} not found` |
| `identity-azure-auth-service.ts:168` | UnauthorizedError 401 +detail `sub_org_unauthorized` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | `Identity not authorized to access sub organization ${organizationSlug}`, |
| `identity-azure-auth-service.ts:276` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-azure-auth-service.ts:278` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-azure-auth-service.ts:282` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add Azure Auth to already configured identity" |
| `identity-azure-auth-service.ts:287` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Access token TTL cannot be greater than max TTL" |
| `identity-azure-auth-service.ts:308` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add IP access range to access token due to plan restriction. Upgrade plan to add IP access range." |
| `identity-azure-auth-service.ts:313` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The IP is not a valid IPv4, IPv6, or CIDR block" |
| `identity-azure-auth-service.ts:370` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-azure-auth-service.ts:372` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-azure-auth-service.ts:376` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to update Azure Auth" |
| `identity-azure-auth-service.ts:387` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Access token TTL cannot be greater than max TTL" |
| `identity-azure-auth-service.ts:408` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add IP access range to access token due to plan restriction. Upgrade plan to add IP access range." |
| `identity-azure-auth-service.ts:413` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The IP is not a valid IPv4, IPv6, or CIDR block" |
| `identity-azure-auth-service.ts:464` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-azure-auth-service.ts:466` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-azure-auth-service.ts:469` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have Azure Auth attached" |
| `identity-azure-auth-service.ts:505` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-azure-auth-service.ts:507` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-azure-auth-service.ts:511` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have azure auth" |

### services/identity-gcp-auth

| Site | Legacy | Domain kind | Client sees | Message |
| --- | --- | --- | --- | --- |
| `identity-gcp-auth-service.ts:94` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | "GCP auth method not found for identity, did you configure GCP auth?" |
| `identity-gcp-auth-service.ts:101` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | "Identity not found" |
| `identity-gcp-auth-service.ts:135` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Invalid GCP Auth type" |
| `identity-gcp-auth-service.ts:144` | UnauthorizedError 401 +detail `compute_engine_details_missing` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Access denied: GCP identity token is missing the Compute Engine details required to verify it.", |
| `identity-gcp-auth-service.ts:164` | UnauthorizedError 401 +detail `service_account_not_allowed` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Access denied: GCP service account not allowed.", |
| `identity-gcp-auth-service.ts:184` | UnauthorizedError 401 +detail `project_not_allowed` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Access denied: GCP project not allowed.", |
| `identity-gcp-auth-service.ts:202` | UnauthorizedError 401 +detail `zone_not_allowed` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Access denied: GCP zone not allowed.", |
| `identity-gcp-auth-service.ts:218` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Sub organization with slug ${organizationSlug} not found` |
| `identity-gcp-auth-service.ts:228` | UnauthorizedError 401 +detail `sub_org_unauthorized` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | `Identity not authorized to access sub organization ${organizationSlug}`, |
| `identity-gcp-auth-service.ts:337` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-gcp-auth-service.ts:339` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-gcp-auth-service.ts:343` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add GCP Auth to already configured identity" |
| `identity-gcp-auth-service.ts:349` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Access token TTL cannot be greater than max TTL" |
| `identity-gcp-auth-service.ts:353` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | { message: GCP_TRUST_BINDING_REQUIRED_MESSAGE |
| `identity-gcp-auth-service.ts:374` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add IP access range to access token due to plan restriction. Upgrade plan to add IP access range." |
| `identity-gcp-auth-service.ts:379` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The IP is not a valid IPv4, IPv6, or CIDR block" |
| `identity-gcp-auth-service.ts:437` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-gcp-auth-service.ts:439` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-gcp-auth-service.ts:443` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to update GCP Auth" |
| `identity-gcp-auth-service.ts:457` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | { message: GCP_TRUST_BINDING_REQUIRED_MESSAGE |
| `identity-gcp-auth-service.ts:464` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Access token TTL cannot be greater than max TTL" |
| `identity-gcp-auth-service.ts:485` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add IP access range to access token due to plan restriction. Upgrade plan to add IP access range." |
| `identity-gcp-auth-service.ts:490` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The IP is not a valid IPv4, IPv6, or CIDR block" |
| `identity-gcp-auth-service.ts:542` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-gcp-auth-service.ts:544` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-gcp-auth-service.ts:548` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have GCP Auth attached" |
| `identity-gcp-auth-service.ts:584` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-gcp-auth-service.ts:586` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-gcp-auth-service.ts:590` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have gcp auth" |

### services/identity-jwt-auth

| Site | Legacy | Domain kind | Client sees | Message |
| --- | --- | --- | --- | --- |
| `identity-jwt-auth-service.ts:103` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | "JWT auth method not found for identity, did you configure JWT auth?" |
| `identity-jwt-auth-service.ts:110` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | "Identity not found" |
| `identity-jwt-auth-service.ts:130` | UnauthorizedError 401 +detail `invalid_jwt` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Invalid JWT", |
| `identity-jwt-auth-service.ts:159` | UnauthorizedError 401 +detail `signing_key_not_found` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | `Access denied: Unable to verify JWT signature. The signing key '${kid}' was not found in the configured JWKS.`, |
| `identity-jwt-auth-service.ts:184` | UnauthorizedError 401 +detail `signing_key_retrieval_failed` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Access denied: Failed to retrieve the signing key from the configured JWKS endpoint.", |
| `identity-jwt-auth-service.ts:199` | UnauthorizedError 401 +detail `jwt_verification_failed` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | `Access denied: ${error.message}`, |
| `identity-jwt-auth-service.ts:231` | UnauthorizedError 401 +detail `jwt_verification_failed` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | `Access denied: JWT verification failed with all keys. Errors - ${errors.join("; ")}`, |
| `identity-jwt-auth-service.ts:245` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Access denied: issuer mismatch" |
| `identity-jwt-auth-service.ts:253` | UnauthorizedError 401 +detail `missing_subject` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Access denied: token has no subject field", |
| `identity-jwt-auth-service.ts:265` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Access denied: subject not allowed" |
| `identity-jwt-auth-service.ts:273` | UnauthorizedError 401 +detail `missing_audience` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Access denied: token has no audience field", |
| `identity-jwt-auth-service.ts:289` | UnauthorizedError 401 +detail `audience_not_allowed` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Access denied: token audience not allowed", |
| `identity-jwt-auth-service.ts:307` | UnauthorizedError 401 +detail `missing_claim` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | `Access denied: token has no ${claimKey} field`, |
| `identity-jwt-auth-service.ts:324` | UnauthorizedError 401 +detail `claim_mismatch` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | `Access denied: claim mismatch for field ${claimKey}`, |
| `identity-jwt-auth-service.ts:342` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Sub organization with slug ${organizationSlug} not found` |
| `identity-jwt-auth-service.ts:352` | UnauthorizedError 401 +detail `sub_org_unauthorized` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | `Identity not authorized to access sub organization ${organizationSlug}`, |
| `identity-jwt-auth-service.ts:465` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-jwt-auth-service.ts:467` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-jwt-auth-service.ts:471` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add JWT Auth to already configured identity" |
| `identity-jwt-auth-service.ts:477` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Access token TTL cannot be greater than max TTL" |
| `identity-jwt-auth-service.ts:499` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add IP access range to access token due to plan restriction. Upgrade plan to add IP access range." |
| `identity-jwt-auth-service.ts:504` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The IP is not a valid IPv4, IPv6, or CIDR block" |
| `identity-jwt-auth-service.ts:588` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-jwt-auth-service.ts:590` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-jwt-auth-service.ts:594` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to update JWT Auth" |
| `identity-jwt-auth-service.ts:605` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Access token TTL cannot be greater than max TTL" |
| `identity-jwt-auth-service.ts:626` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add IP access range to access token due to plan restriction. Upgrade plan to add IP access range." |
| `identity-jwt-auth-service.ts:631` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The IP is not a valid IPv4, IPv6, or CIDR block" |
| `identity-jwt-auth-service.ts:715` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-jwt-auth-service.ts:717` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-jwt-auth-service.ts:721` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have JWT Auth attached" |
| `identity-jwt-auth-service.ts:774` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | "Failed to find identity" |
| `identity-jwt-auth-service.ts:777` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-jwt-auth-service.ts:781` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have JWT auth" |

### services/identity-kubernetes-auth

| Site | Legacy | Domain kind | Client sees | Message |
| --- | --- | --- | --- | --- |
| `identity-kubernetes-auth-service.ts:218` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Connection details for gateway with ID '${gatewayId}' not found` |
| `identity-kubernetes-auth-service.ts:234` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | { message: getMissingGatewayMessage(inputs.gatewayId!) |
| `identity-kubernetes-auth-service.ts:295` | BadRequestError 400 `GatewayConnectionError` | RuleViolationError (name `GatewayConnectionError`) | 400 `GatewayConnectionError` | "Failed to get response from gateway" |
| `identity-kubernetes-auth-service.ts:308` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | `Cannot use auth template '${templateName}': ${issues[0].message}. The template's gateway or gateway pool may have been deleted; update the |
| `identity-kubernetes-auth-service.ts:328` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | "Kubernetes auth method not found for identity, did you configure Kubernetes auth?" |
| `identity-kubernetes-auth-service.ts:334` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | { message: getRetiredGatewayMessage("This Kubernetes auth method") |
| `identity-kubernetes-auth-service.ts:341` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | "Identity not found" |
| `identity-kubernetes-auth-service.ts:378` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Kubernetes host is required when token review mode is set to API" |
| `identity-kubernetes-auth-service.ts:467` | BadRequestError 400 `KubernetesTokenReviewError` | RuleViolationError (name `KubernetesTokenReviewError`) | 400 `KubernetesTokenReviewError` | { name: "KubernetesTokenReviewError", message: (err as Error).message \|\| "Unexpe |
| `identity-kubernetes-auth-service.ts:527` | BadRequestError 400 `GatewayTokenReviewError` | RuleViolationError (name `GatewayTokenReviewError`) | 400 `GatewayTokenReviewError` | { name: "GatewayTokenReviewError", message: (err as Error).message \|\| "Unexpecte |
| `identity-kubernetes-auth-service.ts:547` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Gateway or Gateway Pool is required when token review mode is set to Gateway" |
| `identity-kubernetes-auth-service.ts:566` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Kubernetes host is required when token review mode is set to API" |
| `identity-kubernetes-auth-service.ts:598` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | `Invalid token review mode: ${identityKubernetesAuth.tokenReviewMode}` |
| `identity-kubernetes-auth-service.ts:604` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to review token" |
| `identity-kubernetes-auth-service.ts:610` | UnauthorizedError 401 `KubernetesTokenReviewError` +detail `token_review_error` | AuthenticationRefusedError (name `KubernetesTokenReviewError`) (details) | 401 `KubernetesTokenReviewError` | { message: data.status.error, name: "KubernetesTokenReviewError", detail: { reas |
| `identity-kubernetes-auth-service.ts:623` | UnauthorizedError 401 `KubernetesTokenReviewError` +detail `token_not_authenticated` | AuthenticationRefusedError (name `KubernetesTokenReviewError`) (details) | 401 `KubernetesTokenReviewError` | "Kubernetes token not authenticated", |
| `identity-kubernetes-auth-service.ts:645` | UnauthorizedError 401 +detail `namespace_not_allowed` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Access denied: K8s namespace not allowed.", |
| `identity-kubernetes-auth-service.ts:665` | UnauthorizedError 401 +detail `name_not_allowed` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Access denied: K8s name not allowed.", |
| `identity-kubernetes-auth-service.ts:683` | UnauthorizedError 401 +detail `audience_not_allowed` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Access denied: K8s audience not allowed.", |
| `identity-kubernetes-auth-service.ts:699` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Sub organization with slug ${organizationSlug} not found` |
| `identity-kubernetes-auth-service.ts:709` | UnauthorizedError 401 +detail `sub_org_unauthorized` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | `Identity not authorized to access sub organization ${organizationSlug}`, |
| `identity-kubernetes-auth-service.ts:807` | BadRequestError 400 `KubernetesAuthLoginError` | RuleViolationError (name `KubernetesAuthLoginError`) | 400 `KubernetesAuthLoginError` | { name: "KubernetesAuthLoginError", message: (error as Error).message \|\| "An une |
| `identity-kubernetes-auth-service.ts:842` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-kubernetes-auth-service.ts:844` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-kubernetes-auth-service.ts:848` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add Kubernetes Auth to already configured identity" |
| `identity-kubernetes-auth-service.ts:854` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Access token TTL cannot be greater than max TTL" |
| `identity-kubernetes-auth-service.ts:876` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to use identity auth template due to plan restriction. Upgrade plan to access machine identity auth templates." |
| `identity-kubernetes-auth-service.ts:893` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Kubernetes auth template with ID '${templateId}' not found` |
| `identity-kubernetes-auth-service.ts:905` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | { message: getRetiredGatewayMessage(`Auth template '${template.name}'`) |
| `identity-kubernetes-auth-service.ts:923` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "When token review mode is set to API, a Kubernetes host must be provided" |
| `identity-kubernetes-auth-service.ts:934` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add IP access range to access token due to plan restriction. Upgrade plan to add IP access range." |
| `identity-kubernetes-auth-service.ts:939` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The IP is not a valid IPv4, IPv6, or CIDR block" |
| `identity-kubernetes-auth-service.ts:951` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "TLS certificate verification cannot be disabled when a CA certificate is provided. Either remove the CA certificate or enable verification. |
| `identity-kubernetes-auth-service.ts:961` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Your current plan does not support gateway usage with identity k8s auth. Please upgrade your plan or contact Infisical Sales for assistance |
| `identity-kubernetes-auth-service.ts:972` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | { message: getMissingGatewayMessage(gatewayId) |
| `identity-kubernetes-auth-service.ts:1014` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Your current plan does not support gateway pools. Please upgrade to an Enterprise plan." |
| `identity-kubernetes-auth-service.ts:1035` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Gateway pool with ID ${gatewayPoolId} not found` |
| `identity-kubernetes-auth-service.ts:1162` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-kubernetes-auth-service.ts:1164` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-kubernetes-auth-service.ts:1168` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to update Kubernetes Auth" |
| `identity-kubernetes-auth-service.ts:1180` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Access token TTL cannot be greater than max TTL" |
| `identity-kubernetes-auth-service.ts:1205` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to use identity auth template due to plan restriction. Upgrade plan to access machine identity auth templates." |
| `identity-kubernetes-auth-service.ts:1222` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Kubernetes auth template with ID '${templateId}' not found` |
| `identity-kubernetes-auth-service.ts:1236` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | { message: getRetiredGatewayMessage(`Auth template '${template.name}'`) |
| `identity-kubernetes-auth-service.ts:1264` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "This identity's Kubernetes auth connection settings are managed by an auth template. Update the template to change them, or unlink the temp |
| `identity-kubernetes-auth-service.ts:1292` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | { message: identityKubernetesAuth.isTokenReviewerJwtTemplateSourced ? "This iden |
| `identity-kubernetes-auth-service.ts:1306` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add IP access range to access token due to plan restriction. Upgrade plan to add IP access range." |
| `identity-kubernetes-auth-service.ts:1311` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The IP is not a valid IPv4, IPv6, or CIDR block" |
| `identity-kubernetes-auth-service.ts:1319` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Your current plan does not support gateway usage with identity k8s auth. Please upgrade your plan or contact Infisical Sales for assistance |
| `identity-kubernetes-auth-service.ts:1331` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | { message: getMissingGatewayMessage(gatewayId) |
| `identity-kubernetes-auth-service.ts:1356` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Your current plan does not support gateway pools. Please upgrade to an Enterprise plan." |
| `identity-kubernetes-auth-service.ts:1376` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Gateway pool with ID ${gatewayPoolId} not found` |
| `identity-kubernetes-auth-service.ts:1386` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | { message: getRetiredGatewayMessage("This Kubernetes auth method") |
| `identity-kubernetes-auth-service.ts:1441` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "A CA certificate is required when TLS certificate verification is enabled. Either paste the Kubernetes API server's CA certificate or disab |
| `identity-kubernetes-auth-service.ts:1453` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "TLS certificate verification cannot be disabled when a CA certificate is provided. Either remove the CA certificate or enable verification. |
| `identity-kubernetes-auth-service.ts:1604` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-kubernetes-auth-service.ts:1606` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-kubernetes-auth-service.ts:1611` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find Kubernetes Auth for identity with ID ${identityId}` |
| `identity-kubernetes-auth-service.ts:1615` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have Kubernetes Auth attached" |
| `identity-kubernetes-auth-service.ts:1666` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-kubernetes-auth-service.ts:1668` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-kubernetes-auth-service.ts:1672` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have kubernetes auth" |
| `identity-kubernetes-auth-validators.ts:157` | BadRequestError 400 `KubernetesHostConnectionError` | RuleViolationError (name `KubernetesHostConnectionError`) | 400 `KubernetesHostConnectionError` | "Kubernetes host is required for API mode validation" |
| `identity-kubernetes-auth-validators.ts:175` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | `Kubernetes API returned server error: ${response.status} - ${response.statusText}` |
| `identity-kubernetes-auth-validators.ts:194` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | { name: isGatewayMode ? "GatewayConnectionError" : "KubernetesHostConnectionErro |
| `identity-kubernetes-auth-validators.ts:258` | BadRequestError 400 `{TokenReviewer,GatewayTokenReview}PermissionError` | RuleViolationError (name `{TokenReviewer,GatewayTokenReview}PermissionError`) | 400 `{TokenReviewer,GatewayTokenReview}PermissionError` | "Kubernetes host and token reviewer JWT are required for API mode validation" |
| `identity-kubernetes-auth-validators.ts:284` | BadRequestError 400 `{TokenReviewer,GatewayTokenReview}PermissionError` | RuleViolationError (name `{TokenReviewer,GatewayTokenReview}PermissionError`) | 400 `{TokenReviewer,GatewayTokenReview}PermissionError` | { name: `${errorNamePrefix}PermissionError`, message: isGatewayMode && !isGatewa |
| `identity-kubernetes-auth-validators.ts:299` | BadRequestError 400 `{TokenReviewer,GatewayTokenReview}PermissionError` | RuleViolationError (name `{TokenReviewer,GatewayTokenReview}PermissionError`) | 400 `{TokenReviewer,GatewayTokenReview}PermissionError` | `${errorMessage}. Ensure the service account has the 'system:auth-delegator' ClusterRole binding.` |
| `identity-kubernetes-auth-validators.ts:315` | BadRequestError 400 `{TokenReviewer,GatewayTokenReview}PermissionError` | RuleViolationError (name `{TokenReviewer,GatewayTokenReview}PermissionError`) | 400 `{TokenReviewer,GatewayTokenReview}PermissionError` | `Unexpected response from Kubernetes API: ${response.status} - ${errorMessage}` |
| `identity-kubernetes-auth-validators.ts:331` | BadRequestError 400 `{TokenReviewer,GatewayTokenReview}PermissionError` | RuleViolationError (name `{TokenReviewer,GatewayTokenReview}PermissionError`) | 400 `{TokenReviewer,GatewayTokenReview}PermissionError` | `Failed to validate token reviewer permissions: ${error.message}` |

### services/identity-ldap-auth

| Site | Legacy | Domain kind | Client sees | Message |
| --- | --- | --- | --- | --- |
| `identity-ldap-auth-service.ts:133` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Identity with ID '${identityId}' not found` |
| `identity-ldap-auth-service.ts:139` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Identity with ID '${identityId}' not found` |
| `identity-ldap-auth-service.ts:142` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `LDAP auth with ID '${identityId}' not found` |
| `identity-ldap-auth-service.ts:198` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | "Invalid credentials" |
| `identity-ldap-auth-service.ts:207` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | "Identity not found" |
| `identity-ldap-auth-service.ts:221` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to login to identity due to plan restriction. Upgrade plan to login to use LDAP authentication." |
| `identity-ldap-auth-service.ts:231` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Sub organization with slug ${organizationSlug} not found` |
| `identity-ldap-auth-service.ts:241` | UnauthorizedError 401 +detail `sub_org_unauthorized` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | `Identity not authorized to access sub organization ${organizationSlug}`, |
| `identity-ldap-auth-service.ts:359` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-ldap-auth-service.ts:361` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-ldap-auth-service.ts:365` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add LDAP Auth to already configured identity" |
| `identity-ldap-auth-service.ts:371` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Access token TTL cannot be greater than max TTL" |
| `identity-ldap-auth-service.ts:405` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add LDAP Auth to identity due to plan restriction. Upgrade plan to add LDAP Auth." |
| `identity-ldap-auth-service.ts:411` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to use identity auth template due to plan restriction. Upgrade plan to access machine identity auth templates." |
| `identity-ldap-auth-service.ts:423` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add IP access range to access token due to plan restriction. Upgrade plan to add IP access range." |
| `identity-ldap-auth-service.ts:428` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The IP is not a valid IPv4, IPv6, or CIDR block" |
| `identity-ldap-auth-service.ts:445` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `LDAP auth template with ID '${templateId}' not found` |
| `identity-ldap-auth-service.ts:452` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | `LDAP auth template '${template.name}' is missing a bind DN, bind password, search base, or URL. Update the template before attaching it to |
| `identity-ldap-auth-service.ts:458` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Invalid request. Missing bind DN, bind pass, search base, or URL." |
| `identity-ldap-auth-service.ts:496` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to connect to LDAP server. Please ensure that the LDAP server is running and your credentials are correct." |
| `identity-ldap-auth-service.ts:573` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-ldap-auth-service.ts:575` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-ldap-auth-service.ts:579` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | "The identity does not have LDAP Auth attached" |
| `identity-ldap-auth-service.ts:590` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Access token TTL cannot be greater than max TTL" |
| `identity-ldap-auth-service.ts:624` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to update LDAP Auth due to plan restriction. Upgrade plan to update LDAP Auth." |
| `identity-ldap-auth-service.ts:636` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to use identity auth template due to plan restriction. Upgrade plan to access machine identity auth templates." |
| `identity-ldap-auth-service.ts:648` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add IP access range to access token due to plan restriction. Upgrade plan to add IP access range." |
| `identity-ldap-auth-service.ts:653` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The IP is not a valid IPv4, IPv6, or CIDR block" |
| `identity-ldap-auth-service.ts:670` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `LDAP auth template with ID '${templateId}' not found` |
| `identity-ldap-auth-service.ts:694` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | { message: template ? `LDAP auth template '${template.name}' has no bind passwor |
| `identity-ldap-auth-service.ts:738` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to connect to LDAP server. Please ensure that the LDAP server is running and your credentials are correct." |
| `identity-ldap-auth-service.ts:798` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-ldap-auth-service.ts:800` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-ldap-auth-service.ts:804` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have LDAP Auth attached" |
| `identity-ldap-auth-service.ts:851` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-ldap-auth-service.ts:853` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-ldap-auth-service.ts:857` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have LDAP Auth attached" |
| `identity-ldap-auth-service.ts:921` | UnauthorizedError 401 +detail `ldap_auth_not_found` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Invalid credentials", |
| `identity-ldap-auth-service.ts:928` | UnauthorizedError 401 +detail `temporarily_locked` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "This identity auth method is temporarily locked, please try again later", |
| `identity-ldap-auth-service.ts:966` | UnauthorizedError 401 +detail `temporarily_locked` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "This identity auth method is temporarily locked, please try again later", |
| `identity-ldap-auth-service.ts:992` | RateLimitError 429 | RateLimitedError | 429 `RateLimitExceeded` | "Failed to acquire lock: rate limit exceeded" |
| `identity-ldap-auth-service.ts:1002` | UnauthorizedError 401 +detail `invalid_credentials` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Invalid credentials", |
| `identity-ldap-auth-service.ts:1019` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-ldap-auth-service.ts:1022` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-ldap-auth-service.ts:1026` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have ldap auth" |

### services/identity-oci-auth

| Site | Legacy | Domain kind | Client sees | Message |
| --- | --- | --- | --- | --- |
| `identity-oci-auth-service.ts:98` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | "OCI auth method not found for identity, did you configure OCI auth?" |
| `identity-oci-auth-service.ts:105` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | "Identity not found" |
| `identity-oci-auth-service.ts:120` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Invalid OCI host format. Expected format: identity.<region>.oraclecloud.com" |
| `identity-oci-auth-service.ts:127` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Invalid OCI signature: the authorization header must be signed by an OCI user API key (keyId in the form <tenancy-ocid>/<user-ocid>/<finger |
| `identity-oci-auth-service.ts:134` | UnauthorizedError 401 +detail `signer_mismatch` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Access denied: the OCI user that signed the request does not match the provided user OCID.", |
| `identity-oci-auth-service.ts:158` | UnauthorizedError 401 +detail `tenancy_not_allowed` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Access denied: OCI account isn't part of tenancy.", |
| `identity-oci-auth-service.ts:173` | UnauthorizedError 401 +detail `username_not_allowed` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Access denied: OCI account username not allowed.", |
| `identity-oci-auth-service.ts:189` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Sub organization with slug ${organizationSlug} not found` |
| `identity-oci-auth-service.ts:199` | UnauthorizedError 401 +detail `sub_org_unauthorized` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | `Identity not authorized to access sub organization ${organizationSlug}`, |
| `identity-oci-auth-service.ts:312` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-oci-auth-service.ts:314` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-oci-auth-service.ts:318` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add OCI Auth to already configured identity" |
| `identity-oci-auth-service.ts:324` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Access token TTL cannot be greater than max TTL" |
| `identity-oci-auth-service.ts:346` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add IP access range to access token due to plan restriction. Upgrade plan to add IP access range." |
| `identity-oci-auth-service.ts:351` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The IP is not a valid IPv4, IPv6, or CIDR block" |
| `identity-oci-auth-service.ts:406` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-oci-auth-service.ts:408` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-oci-auth-service.ts:412` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | "The identity does not have OCI Auth attached" |
| `identity-oci-auth-service.ts:423` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Access token TTL cannot be greater than max TTL" |
| `identity-oci-auth-service.ts:445` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add IP access range to access token due to plan restriction. Upgrade plan to add IP access range." |
| `identity-oci-auth-service.ts:450` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The IP is not a valid IPv4, IPv6, or CIDR block" |
| `identity-oci-auth-service.ts:497` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-oci-auth-service.ts:499` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-oci-auth-service.ts:503` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have OCI Auth attached" |
| `identity-oci-auth-service.ts:539` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-oci-auth-service.ts:541` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-oci-auth-service.ts:545` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have OCI auth" |

### services/identity-oidc-auth

| Site | Legacy | Domain kind | Client sees | Message |
| --- | --- | --- | --- | --- |
| `identity-oidc-auth-service.ts:113` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | "OIDC auth method not found for identity, did you configure OIDC auth?" |
| `identity-oidc-auth-service.ts:120` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | "Identity not found" |
| `identity-oidc-auth-service.ts:163` | UnauthorizedError 401 +detail `discovery_document_fetch_failed` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | `Access denied: Failed to fetch OIDC discovery document from ${identityOidcAuth.oidcDiscoveryUrl}. ${error instanceof Error ? error.message |
| `identity-oidc-auth-service.ts:176` | UnauthorizedError 401 +detail `missing_jwks_uri` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | `Access denied: OIDC discovery document does not contain a jwks_uri. The identity provider may be misconfigured.`, |
| `identity-oidc-auth-service.ts:189` | UnauthorizedError 401 +detail `invalid_jwt` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Invalid JWT", |
| `identity-oidc-auth-service.ts:229` | UnauthorizedError 401 +detail `signing_key_not_found` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | `Access denied: Unable to verify JWT signature. The signing key '${kid}' was not found in the OIDC provider's JWKS endpoint. This may indica |
| `identity-oidc-auth-service.ts:239` | UnauthorizedError 401 +detail `signing_key_retrieval_failed` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | `Access denied: Failed to retrieve signing key from OIDC provider: ${error instanceof Error ? error.message : String(error)}`, |
| `identity-oidc-auth-service.ts:267` | UnauthorizedError 401 +detail `jwt_verification_failed` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | `Access denied: ${error.message}`, |
| `identity-oidc-auth-service.ts:301` | UnauthorizedError 401 +detail `signing_keys_retrieval_failed` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | `Access denied: Failed to retrieve signing keys from OIDC provider: ${error instanceof Error ? error.message : String(error)}`, |
| `identity-oidc-auth-service.ts:313` | UnauthorizedError 401 +detail `no_signing_keys` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Access denied: No signing keys available from OIDC provider's JWKS endpoint.", |
| `identity-oidc-auth-service.ts:327` | UnauthorizedError 401 +detail `too_many_signing_keys` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | `Access denied: OIDC provider has ${allSigningKeys.length} signing keys. Tokens must include 'kid' header when provider has more than ${MAX_ |
| `identity-oidc-auth-service.ts:371` | UnauthorizedError 401 +detail `jwt_verification_failed` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | `Access denied: Unable to verify JWT signature with any available signing key. ${lastError ? lastError.message : "Invalid token"}`, |
| `identity-oidc-auth-service.ts:385` | UnauthorizedError 401 +detail `jwt_verification_failed` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Access denied: Failed to verify JWT token", |
| `identity-oidc-auth-service.ts:400` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Access denied: OIDC subject not allowed." |
| `identity-oidc-auth-service.ts:412` | UnauthorizedError 401 +detail `audience_not_allowed` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Access denied: OIDC audience not allowed.", |
| `identity-oidc-auth-service.ts:430` | UnauthorizedError 401 +detail `missing_claim` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | `Access denied: token has no ${claimKey} field`, |
| `identity-oidc-auth-service.ts:447` | UnauthorizedError 401 +detail `claim_not_allowed` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Access denied: OIDC claim not allowed.", |
| `identity-oidc-auth-service.ts:466` | UnauthorizedError 401 +detail `missing_metadata_claim` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | `Access denied: token has no ${claimKey} field`, |
| `identity-oidc-auth-service.ts:485` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Sub organization with slug ${organizationSlug} not found` |
| `identity-oidc-auth-service.ts:495` | UnauthorizedError 401 +detail `sub_org_unauthorized` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | `Identity not authorized to access sub organization ${organizationSlug}`, |
| `identity-oidc-auth-service.ts:614` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-oidc-auth-service.ts:617` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-oidc-auth-service.ts:621` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add OIDC Auth to already configured identity" |
| `identity-oidc-auth-service.ts:627` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Access token TTL cannot be greater than max TTL" |
| `identity-oidc-auth-service.ts:651` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to use identity auth template due to plan restriction. Upgrade plan to access machine identity auth templates." |
| `identity-oidc-auth-service.ts:668` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `OIDC auth template with ID '${templateId}' not found` |
| `identity-oidc-auth-service.ts:684` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "When using an auth template, set a subject or at least one claim binding to restrict which workloads can authenticate as this identity." |
| `identity-oidc-auth-service.ts:692` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "OIDC discovery URL and issuer are required when not using an auth template." |
| `identity-oidc-auth-service.ts:708` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add IP access range to access token due to plan restriction. Upgrade plan to add IP access range." |
| `identity-oidc-auth-service.ts:713` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The IP is not a valid IPv4, IPv6, or CIDR block" |
| `identity-oidc-auth-service.ts:787` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-oidc-auth-service.ts:789` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-oidc-auth-service.ts:793` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to update OIDC Auth" |
| `identity-oidc-auth-service.ts:804` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Access token TTL cannot be greater than max TTL" |
| `identity-oidc-auth-service.ts:831` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to use identity auth template due to plan restriction. Upgrade plan to access machine identity auth templates." |
| `identity-oidc-auth-service.ts:848` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `OIDC auth template with ID '${templateId}' not found` |
| `identity-oidc-auth-service.ts:866` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "This identity's OIDC identity provider settings are managed by an auth template. Update the template to change them, or unlink the template |
| `identity-oidc-auth-service.ts:882` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "When using an auth template, set a subject or at least one claim binding to restrict which workloads can authenticate as this identity." |
| `identity-oidc-auth-service.ts:895` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add IP access range to access token due to plan restriction. Upgrade plan to add IP access range." |
| `identity-oidc-auth-service.ts:900` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The IP is not a valid IPv4, IPv6, or CIDR block" |
| `identity-oidc-auth-service.ts:978` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-oidc-auth-service.ts:980` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-oidc-auth-service.ts:984` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have OIDC Auth attached" |
| `identity-oidc-auth-service.ts:1031` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | "Failed to find identity" |
| `identity-oidc-auth-service.ts:1034` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-oidc-auth-service.ts:1038` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have OIDC auth" |

### services/identity-project

| Site | Legacy | Domain kind | Client sees | Message |
| --- | --- | --- | --- | --- |
| `identity-project-dal.ts:292` | DatabaseError 500 `FindByIdentityId` | DatabaseError (unchanged) | 500 `DatabaseError` "Something went wrong" | { error, name: "FindByIdentityId" |
| `identity-project-dal.ts:561` | DatabaseError 500 `FindByProjectId` | DatabaseError (unchanged) | 500 `DatabaseError` "Something went wrong" | { error, name: "FindByProjectId" |
| `identity-project-dal.ts:589` | DatabaseError 500 `GetCountByProjectId` | DatabaseError (unchanged) | 500 `DatabaseError` "Something went wrong" | { error, name: "GetCountByProjectId" |
| `identity-project-service.ts:77` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Project membership for identity with ID '${identityId} in project with ID '${projectId}' not found` |
| `identity-project-service.ts:94` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Project membership with ID '${identityMembershipId}' not found` |

### services/identity-spiffe-auth

| Site | Legacy | Domain kind | Client sees | Message |
| --- | --- | --- | --- | --- |
| `identity-spiffe-auth-fns.ts:60` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The SPIFFE trust bundle is not valid JSON" |
| `identity-spiffe-auth-fns.ts:65` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | 'The SPIFFE trust bundle must be a JSON object with a "keys" array' |
| `identity-spiffe-auth-fns.ts:79` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | 'The SPIFFE trust bundle contains no JWT-SVID signing keys. Expected at least one key with "use": "jwt-svid", as output by `spire-server bun |
| `identity-spiffe-auth-service.ts:93` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | "JWT-SVID has expired" |
| `identity-spiffe-auth-service.ts:96` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | "JWT-SVID signature verification failed" |
| `identity-spiffe-auth-service.ts:99` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | "JWT-SVID audience validation failed" |
| `identity-spiffe-auth-service.ts:102` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | { message: JWT_SVID_NO_MATCHING_KEY_MESSAGE |
| `identity-spiffe-auth-service.ts:104` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | "JWT-SVID verification failed" |
| `identity-spiffe-auth-service.ts:211` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to fetch or validate the remote SPIFFE trust bundle. Verify the bundle endpoint URL and CA certificate are correct." |
| `identity-spiffe-auth-service.ts:245` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Static SPIFFE auth has no CA bundle JWKS configured" |
| `identity-spiffe-auth-service.ts:271` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Remote SPIFFE auth has no bundle endpoint URL configured" |
| `identity-spiffe-auth-service.ts:286` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | `Failed to fetch SPIFFE trust bundle from remote endpoint: ${msg}` |
| `identity-spiffe-auth-service.ts:310` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | "SPIFFE auth method not found for identity, did you configure SPIFFE auth?" |
| `identity-spiffe-auth-service.ts:319` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | "Identity not found" |
| `identity-spiffe-auth-service.ts:380` | UnauthorizedError 401 +detail `spiffe_claims_invalid` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Access denied", |
| `identity-spiffe-auth-service.ts:396` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Sub organization with slug ${organizationSlug} not found` |
| `identity-spiffe-auth-service.ts:406` | UnauthorizedError 401 +detail `sub_org_unauthorized` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | `Identity not authorized to access sub organization ${organizationSlug}`, |
| `identity-spiffe-auth-service.ts:515` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-spiffe-auth-service.ts:517` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-spiffe-auth-service.ts:521` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add SPIFFE Auth to already configured identity" |
| `identity-spiffe-auth-service.ts:527` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Access token TTL cannot be greater than max TTL" |
| `identity-spiffe-auth-service.ts:549` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add IP access range to access token due to plan restriction. Upgrade plan to add IP access range." |
| `identity-spiffe-auth-service.ts:554` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The IP is not a valid IPv4, IPv6, or CIDR block" |
| `identity-spiffe-auth-service.ts:647` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-spiffe-auth-service.ts:649` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-spiffe-auth-service.ts:653` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to update SPIFFE Auth" |
| `identity-spiffe-auth-service.ts:663` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Access token TTL cannot be greater than max TTL" |
| `identity-spiffe-auth-service.ts:685` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add IP access range to access token due to plan restriction. Upgrade plan to add IP access range." |
| `identity-spiffe-auth-service.ts:690` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The IP is not a valid IPv4, IPv6, or CIDR block" |
| `identity-spiffe-auth-service.ts:777` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-spiffe-auth-service.ts:779` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-spiffe-auth-service.ts:783` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have SPIFFE Auth attached" |
| `identity-spiffe-auth-service.ts:840` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | "Failed to find identity" |
| `identity-spiffe-auth-service.ts:843` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-spiffe-auth-service.ts:847` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have SPIFFE auth" |
| `identity-spiffe-auth-service.ts:920` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-spiffe-auth-service.ts:922` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-spiffe-auth-service.ts:926` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have SPIFFE Auth attached" |
| `identity-spiffe-auth-service.ts:952` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Bundle refresh is only applicable to identities with remote SPIFFE Auth configuration" |

### services/identity-tls-cert-auth

| Site | Legacy | Domain kind | Client sees | Message |
| --- | --- | --- | --- | --- |
| `identity-tls-cert-auth-service.ts:96` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Malformed client certificate header: the value is not valid URL-encoded data. The TLS-terminating proxy must URL-encode the certificate cha |
| `identity-tls-cert-auth-service.ts:123` | UnauthorizedError 401 +detail `certificate_decode_failed` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | { message: role === "leaf" ? "Access denied: the client certificate could not be |
| `identity-tls-cert-auth-service.ts:143` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "CA certificate could not be read. Provide a PEM-encoded X.509 certificate." |
| `identity-tls-cert-auth-service.ts:150` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | `CA certificate expired on ${validTo.toISOString()}. Provide a CA certificate that is still valid.` |
| `identity-tls-cert-auth-service.ts:156` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "CA certificate's extended key usage does not include client authentication, so no certificate it issues could be used to log in. Provide a |
| `identity-tls-cert-auth-service.ts:164` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | { message: nameConstraintsProblemMessage(nameConstraintsProblem) |
| `identity-tls-cert-auth-service.ts:227` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | "TLS Certificate auth method not found for identity, did you configure TLS Certificate auth?" |
| `identity-tls-cert-auth-service.ts:236` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | "Identity not found" |
| `identity-tls-cert-auth-service.ts:261` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Missing client certificate" |
| `identity-tls-cert-auth-service.ts:290` | UnauthorizedError 401 +detail | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | { message, detail: { reasonCode: chainResult.reasonCode, identityId: identity.id |
| `identity-tls-cert-auth-service.ts:308` | UnauthorizedError 401 +detail | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | { message: directResult.reasonCode === "ca_verification_failed" ? "Access denied |
| `identity-tls-cert-auth-service.ts:328` | UnauthorizedError 401 +detail `ca_certificate_not_allowed` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Access denied: a CA certificate cannot be used as a client certificate.", |
| `identity-tls-cert-auth-service.ts:340` | UnauthorizedError 401 +detail `client_auth_usage_not_allowed` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Access denied: the client certificate is not valid for client authentication.", |
| `identity-tls-cert-auth-service.ts:355` | UnauthorizedError 401 +detail `common_name_not_allowed` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Access denied: TLS Certificate Auth common name not allowed.", |
| `identity-tls-cert-auth-service.ts:373` | UnauthorizedError 401 +detail `subject_alt_name_not_allowed` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Access denied: TLS Certificate Auth subject alternative name not allowed.", |
| `identity-tls-cert-auth-service.ts:390` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Sub organization with slug ${organizationSlug} not found` |
| `identity-tls-cert-auth-service.ts:400` | UnauthorizedError 401 +detail `sub_org_unauthorized` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | `Identity not authorized to access sub organization ${organizationSlug}`, |
| `identity-tls-cert-auth-service.ts:520` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-tls-cert-auth-service.ts:522` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-tls-cert-auth-service.ts:526` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add TLS Certificate Auth to already configured identity" |
| `identity-tls-cert-auth-service.ts:532` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Access token TTL cannot be greater than max TTL" |
| `identity-tls-cert-auth-service.ts:554` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add IP access range to access token due to plan restriction. Upgrade plan to add IP access range." |
| `identity-tls-cert-auth-service.ts:559` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The IP is not a valid IPv4, IPv6, or CIDR block" |
| `identity-tls-cert-auth-service.ts:626` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-tls-cert-auth-service.ts:628` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-tls-cert-auth-service.ts:632` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | "The identity does not have TLS Certificate Auth attached" |
| `identity-tls-cert-auth-service.ts:644` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Access token TTL cannot be greater than max TTL" |
| `identity-tls-cert-auth-service.ts:666` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add IP access range to access token due to plan restriction. Upgrade plan to add IP access range." |
| `identity-tls-cert-auth-service.ts:671` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The IP is not a valid IPv4, IPv6, or CIDR block" |
| `identity-tls-cert-auth-service.ts:747` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-tls-cert-auth-service.ts:749` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-tls-cert-auth-service.ts:753` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have TLS Certificate Auth attached" |
| `identity-tls-cert-auth-service.ts:803` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-tls-cert-auth-service.ts:805` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-tls-cert-auth-service.ts:809` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have TLS Certificate auth" |

### services/identity-token-auth

| Site | Legacy | Domain kind | Client sees | Message |
| --- | --- | --- | --- | --- |
| `identity-token-auth-service.ts:103` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-token-auth-service.ts:105` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-token-auth-service.ts:109` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add Token Auth to already configured identity" |
| `identity-token-auth-service.ts:115` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Access token TTL cannot be greater than max TTL" |
| `identity-token-auth-service.ts:137` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add IP access range to access token due to plan restriction. Upgrade plan to add IP access range." |
| `identity-token-auth-service.ts:142` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The IP is not a valid IPv4, IPv6, or CIDR block" |
| `identity-token-auth-service.ts:192` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-token-auth-service.ts:194` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-token-auth-service.ts:198` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have token auth" |
| `identity-token-auth-service.ts:210` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Access token TTL cannot be greater than max TTL" |
| `identity-token-auth-service.ts:232` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add IP access range to access token due to plan restriction. Upgrade plan to add IP access range." |
| `identity-token-auth-service.ts:237` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The IP is not a valid IPv4, IPv6, or CIDR block" |
| `identity-token-auth-service.ts:285` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-token-auth-service.ts:287` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-token-auth-service.ts:291` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | "Token Auth configuration not found for identity" |
| `identity-token-auth-service.ts:328` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-token-auth-service.ts:330` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-token-auth-service.ts:334` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have Token Auth" |
| `identity-token-auth-service.ts:395` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-token-auth-service.ts:397` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-token-auth-service.ts:401` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have Token Auth" |
| `identity-token-auth-service.ts:435` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Sub organization with slug ${organizationSlug} not found` |
| `identity-token-auth-service.ts:445` | UnauthorizedError 401 | AuthenticationRefusedError | 401 `UnauthorizedError` | `Identity not authorized to access sub organization ${organizationSlug}` |
| `identity-token-auth-service.ts:520` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-token-auth-service.ts:523` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-token-auth-service.ts:527` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have Token Auth" |
| `identity-token-auth-service.ts:569` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Token with ID ${tokenId} not found` |
| `identity-token-auth-service.ts:579` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${foundToken.identityId}` |
| `identity-token-auth-service.ts:583` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-token-auth-service.ts:587` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have Token Auth" |
| `identity-token-auth-service.ts:619` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Token with ID ${tokenId} not found` |
| `identity-token-auth-service.ts:629` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${foundToken.identityId}` |
| `identity-token-auth-service.ts:633` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-token-auth-service.ts:637` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have Token Auth" |
| `identity-token-auth-service.ts:690` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Token with ID ${tokenId} not found or already revoked` |
| `identity-token-auth-service.ts:703` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityAccessToken.identityId}` |
| `identity-token-auth-service.ts:707` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |

### services/identity-ua

| Site | Legacy | Domain kind | Client sees | Message |
| --- | --- | --- | --- | --- |
| `identity-ua-client-secret-dal.ts:25` | DatabaseError 500 `IncrementUsage` | DatabaseError (unchanged) | 500 `DatabaseError` "Something went wrong" | { error, name: "IncrementUsage" |
| `identity-ua-service.ts:125` | UnauthorizedError 401 +detail `client_id_not_found` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Invalid credentials", |
| `identity-ua-service.ts:157` | UnauthorizedError 401 +detail `temporarily_locked` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "This identity auth method is temporarily locked, please try again later", |
| `identity-ua-service.ts:206` | UnauthorizedError 401 +detail `temporarily_locked` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "This identity auth method is temporarily locked, please try again later", |
| `identity-ua-service.ts:237` | RateLimitError 429 | RateLimitedError | 429 `RateLimitExceeded` | "Failed to acquire lock: rate limit exceeded" |
| `identity-ua-service.ts:247` | UnauthorizedError 401 +detail `invalid_client_secret` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Invalid credentials", |
| `identity-ua-service.ts:273` | UnauthorizedError 401 +detail `client_secret_expired` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Access denied due to expired client secret", |
| `identity-ua-service.ts:291` | UnauthorizedError 401 +detail `client_secret_usage_limit_reached` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | "Access denied due to client secret usage limit reached", |
| `identity-ua-service.ts:307` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Sub organization with name ${organizationSlug} not found` |
| `identity-ua-service.ts:318` | UnauthorizedError 401 +detail `sub_org_unauthorized` | AuthenticationRefusedError (details) | 401 `UnauthorizedError` | `Identity not authorized to access sub organization ${organizationSlug}`, |
| `identity-ua-service.ts:459` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-ua-service.ts:462` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add universal auth to already configured identity" |
| `identity-ua-service.ts:467` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-ua-service.ts:471` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Access token TTL cannot be greater than max TTL" |
| `identity-ua-service.ts:493` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add IP access range to service token due to plan restriction. Upgrade plan to add IP access range." |
| `identity-ua-service.ts:498` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The IP is not a valid IPv4, IPv6, or CIDR block" |
| `identity-ua-service.ts:509` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add IP access range to service token due to plan restriction. Upgrade plan to add IP access range." |
| `identity-ua-service.ts:514` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The IP is not a valid IPv4, IPv6, or CIDR block" |
| `identity-ua-service.ts:580` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-ua-service.ts:584` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find universal auth for identity with ID ${identityId}` |
| `identity-ua-service.ts:588` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have universal auth" |
| `identity-ua-service.ts:594` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-ua-service.ts:601` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Access token TTL cannot be greater than max TTL" |
| `identity-ua-service.ts:623` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add IP access range to service token due to plan restriction. Upgrade plan to add IP access range." |
| `identity-ua-service.ts:628` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The IP is not a valid IPv4, IPv6, or CIDR block" |
| `identity-ua-service.ts:639` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to add IP access range to service token due to plan restriction. Upgrade plan to add IP access range." |
| `identity-ua-service.ts:644` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The IP is not a valid IPv4, IPv6, or CIDR block" |
| `identity-ua-service.ts:696` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-ua-service.ts:700` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find universal auth for identity with ID ${identityId}` |
| `identity-ua-service.ts:704` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have universal auth" |
| `identity-ua-service.ts:709` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-ua-service.ts:741` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-ua-service.ts:744` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have universal auth" |
| `identity-ua-service.ts:749` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-ua-service.ts:806` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-ua-service.ts:809` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have universal auth" |
| `identity-ua-service.ts:814` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-ua-service.ts:834` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-ua-service.ts:879` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-ua-service.ts:882` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have universal auth" |
| `identity-ua-service.ts:887` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-ua-service.ts:923` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-ua-service.ts:926` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have universal auth" |
| `identity-ua-service.ts:931` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-ua-service.ts:935` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-ua-service.ts:938` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-ua-service.ts:966` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-ua-service.ts:969` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have universal auth" |
| `identity-ua-service.ts:974` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |
| `identity-ua-service.ts:978` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-ua-service.ts:981` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-ua-service.ts:1031` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Failed to find identity with ID ${identityId}` |
| `identity-ua-service.ts:1034` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "The identity does not have universal auth" |
| `identity-ua-service.ts:1039` | ForbiddenRequestError 403 | PermissionDeniedError | 403 `ForbiddenError` | "Sub organization not authorized to access this identity" |

### services/identity-v2

| Site | Legacy | Domain kind | Client sees | Message |
| --- | --- | --- | --- | --- |
| `identity-membership-dal.ts:141` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | `Invalid ${String(attr)} provided` |
| `identity-membership-dal.ts:417` | DatabaseError 500 `SearchIdentitiesV2` | DatabaseError (unchanged) | 500 `DatabaseError` "Something went wrong" | { error, name: "SearchIdentitiesV2" |
| `identity-membership-dal.ts:448` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | `Invalid ${String(attr)} provided` |
| `identity-membership-dal.ts:473` | DatabaseError 500 `CountIdentitiesV2` | DatabaseError (unchanged) | 500 `DatabaseError` "Something went wrong" | { error, name: "CountIdentitiesV2" |
| `identity-membership-dal.ts:504` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | `Invalid ${String(attr)} provided` |
| `identity-membership-dal.ts:523` | DatabaseError 500 `ListIdentityRefsV2` | DatabaseError (unchanged) | 500 `DatabaseError` "Something went wrong" | { error, name: "ListIdentityRefsV2" |
| `identity-service.ts:134` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to create identity due to identity limit reached. Upgrade plan to create more identities." |
| `identity-service.ts:145` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Identity must have at least one permanent role" |
| `identity-service.ts:174` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to assign custom role to identity due to plan RBAC restriction. Upgrade to Infisical Enterprise to assign custom roles." |
| `identity-service.ts:186` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | "One or more custom roles not found" |
| `identity-service.ts:194` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Only relative temporary permission mode is supported" |
| `identity-service.ts:313` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Identity with id ${dto.selector.identityId} not found` |
| `identity-service.ts:322` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | { message: LOG_UNSAFE_TEXT_MESSAGE |
| `identity-service.ts:379` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Identity with id ${dto.selector.identityId} not found` |
| `identity-service.ts:387` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Cannot delete identity while delete protection is enabled" |
| `identity-service.ts:438` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Identity with id ${dto.selector.identityId} not found` |
| `org/org-identity-factory.ts:26` | InternalServerError 500 | ExternalSystemError | 500 `InternalServerError` | "Invalid scope provided for the org factory" |
| `project/project-identity-factory.ts:29` | InternalServerError 500 | ExternalSystemError | 500 `InternalServerError` | "Invalid scope provided for the project factory" |

### services/membership-identity

| Site | Legacy | Domain kind | Client sees | Message |
| --- | --- | --- | --- | --- |
| `membership-identity-dal.ts:229` | DatabaseError 500 `MembershipGetByIdentityId` | DatabaseError (unchanged) | 500 `DatabaseError` "Something went wrong" | { error, name: "MembershipGetByIdentityId" |
| `membership-identity-dal.ts:270` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | `Invalid ${String(attr)} provided` |
| `membership-identity-dal.ts:449` | DatabaseError 500 `MembershipfindIdentity` | DatabaseError (unchanged) | 500 `DatabaseError` "Something went wrong" | { error, name: "MembershipfindIdentity" |
| `membership-identity-dal.ts:525` | DatabaseError 500 `ListAvailableIdentities` | DatabaseError (unchanged) | 500 `DatabaseError` "Something went wrong" | { error, name: "ListAvailableIdentities" |
| `membership-identity-dal.ts:536` | DatabaseError 500 `FindByIdForUpdate` | DatabaseError (unchanged) | 500 `DatabaseError` "Something went wrong" | { error, name: "FindByIdForUpdate" |
| `membership-identity-service.ts:101` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | `Machine identity '${identityId}' is not an active member of this organization` |
| `membership-identity-service.ts:110` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to create organization membership for a project scoped identity" |
| `membership-identity-service.ts:124` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Only identities from parent organization can be invited" |
| `membership-identity-service.ts:185` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Expected a project scope" |
| `membership-identity-service.ts:203` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to create project membership for a project scoped identity" |
| `membership-identity-service.ts:227` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Expected a project scope" |
| `membership-identity-service.ts:241` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to update project membership for a project scoped identity" |
| `membership-identity-service.ts:303` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Only identities from parent organization can do this operation" |
| `membership-identity-service.ts:306` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Identity cannot exist as orphan" |
| `membership-identity-service.ts:315` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Expected a project scope" |
| `membership-identity-service.ts:325` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Failed to delete project membership for a project scoped identity" |
| `membership-identity-service.ts:347` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Expected a project scope" |
| `membership-identity-service.ts:356` | BadRequestError 400 | RuleViolationError | 400 `BadRequest` | "Identity doesn't have membership" |
| `membership-identity-service.ts:453` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Identity membership not found` |
| `membership-identity-service.ts:478` | NotFoundError 404 | EntityNotFoundError | 404 `NotFound` | `Project with ID '${scopeData.projectId}' not found` |
| `project/project-membership-identity-factory.ts:17` | InternalServerError 500 | ExternalSystemError | 500 `InternalServerError` | "Invalid scope provided for the project factory" |
