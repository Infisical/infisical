# Resource Auth domain

How a deployed component proves who it is: gateways, relays, KMIP servers and Agent Vault proxies log in with AWS
(signed STS `GetCallerIdentity`), GCP (ID or IAM token), Kubernetes (TokenReview) or a single-use enrollment token, and
receive a non-expiring access token. The owner (Gateway, KMIP, Agent Vault) authorizes the caller, loads its own row
and bumps its own `tokenVersion`; Resource Auth only holds the auth-method config and checks credentials. It is EE:
`ce/` holds the types, enums, fakes and router helpers (auth-method schemas and audit metadata) other domains use.

- **Owns** `resource_auth_methods` and `resource_{aws,gcp,kubernetes,token}_auths`. One binding per resource; the
  binding holds its method's config row (`ResourceAuthBindingStore`).
- **Services** (`ResourceAuthEeModule`, `domains.resourceAuthEe`):
  - `resourceAuthMethodService`: the auth-method view, `setMethod`, the Kubernetes preflight and secret encryption
    (org data key), `canRevoke`, and reads of bindings whose Kubernetes review is proxied through a gateway or pool.
    `within(tx)` is described in `../../AGENTS.md` ("Resource Auth joins owner transactions").
  - `resourceLoginService`: `verifyAws`, `verifyGcp`, `verifyKubernetes`, `verifyEnrollmentToken`. Login refusals are
    `AuthenticationRefusedError` with `details: { reasonCode, resourceId, orgId }`; the routers read `details` for
    the login-failed audit log before the error is mapped. `verifyEnrollmentToken` only reads; the owner consumes the
    token in its transaction.
  - `resourceTokenService`: `mintEnrollmentToken` (`gwe_` or `avp_` prefix, only the sha256 is stored, one hour) and
    `issueAccessToken` (HS256 with `AUTH_SECRET`, no `exp`; the claims are frozen, the owner's `tokenVersion` check in
    `inject-identity.ts` is the only kill switch).
- **No permission or license checks here.** The owner asserts its own permissions and, for a gateway pool reviewer, the
  `GatewayPool` plan feature before calling `setMethod`.
- **Kubernetes review through a gateway** is Gateway's: the caller passes a `TKubernetesProxyResolver` that checks the
  gateway or pool belongs to the org and opens the tunnel. Resource Auth refuses a proxied config when none is passed.
  Gateway also owns the self-proxy and cycle checks.
- **Declared exception:** the auth-method view of a legacy identity-bound gateway or relay reads `identities.name`
  (`LegacyIdentityNameStore`). It stays a direct read: Resource Auth is built before Machine Identities (through
  Gateway, Machine Identities builds on it), so it can't take Machine Identities' `identityService`.
- Messages, status codes and reason codes are frozen: they reach agents, audit logs and the UI.
- **Clients keep the legacy error kinds**, not `ExternalSystemError`: an unreachable STS or Kubernetes API server is
  still the legacy 401 at login or 400 at config time, because those status codes reach agents and are frozen.
- **Read nodes.** Login and view reads use the replica, as legacy did. `setMethod` reads the current binding on the
  primary (a lagging replica would drop the stored Kubernetes secrets), and writes under a per-resource lock so two
  first saves cannot race. `verifyEnrollmentToken` falls back to the primary on a replica miss, since a token is
  usually presented seconds after it is minted.
- **Fakes** (`ce/testing`) share one `FakeResourceAuthState`. Their `within()` ignores the caller's transaction, so prove
  rollback with an integration test, never with them.
