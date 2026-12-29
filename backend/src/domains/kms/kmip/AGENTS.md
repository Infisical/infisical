# KMIP domain

Lets applications use a KMS project's symmetric keys over the KMIP protocol: the clients and what each may do, the
servers that speak KMIP for them, the certificates both present, and the operations a server forwards. It is EE only.
It never imports CMEK: both sit on KMS Core and the KMS domain's permission service.

- **Owns** `kmip_clients`, `kmip_client_certificates`, `kmip_servers`, `kmip_org_configs` (the org's CA set) and
  `kmip_org_server_certificates`. Clients belong to a KMS project; servers and CAs belong to the org.
- **Who may call an operation.** A KMIP server's own token, or a machine identity with the org's KMIP `Proxy` permission
  (`assertKmipProxyAccess`), speaks for a client named in the request headers. `verifySession` runs before every
  `/kmip/spec` route: the server certificate must be the caller's org's, the client certificate that client's, and both
  unexpired. `KmipClient.assertCan` checks the operation itself.
- **Operations are audited as the client** (`ActorType.KMIP_CLIENT`), so the spec router passes that actor to the
  recorder. Without it the audit names whoever forwarded the call.
- **Only encrypt-decrypt keys are KMIP objects.** Every operation but `activate`, which checks less, also leaves out or
  refuses reserved and external keys (`loadManagedKey`).
- **Org CAs** (`OrgKmipCaService`) are created on first use under a frozen advisory lock (`KMIP_LOCK_IDS`, equal to the
  legacy `PgSqlLock.OrgKmipInit`). The keys are generated before the transaction, which takes the lock,
  looks again and inserts only if the CA set is still missing. Never expose this service from the module: only this
  domain issues from these CAs.
- **Chains cross over.** A client's certificate is returned with the server CA chain, and a server's with the client CA
  chain as well as its own, because each side needs the chain to verify the other.
- **Certificate dates have no clock skew allowance**, unlike Gateway's, so don't share certificate code between them.
- **Login is split with Resource Auth**, as Gateway's is: Resource Auth verifies the credential, this domain bumps
  `kmip_servers.tokenVersion`, then Resource Auth signs. An enrollment token is consumed in the bump's
  transaction. Login audits have no request actor, so they go on `actorContextService.system({ orgId })` and never fail
  the login.
- **`KmipReadService` checks no permission.** The auth plugin reads a token's server through `kmipRead`, and org product
  stats count clients with it. The token lookup reads the primary, or a revoked token would work during replica lag.
- **Declared reader** outside the domain, until its owner migrates: `services/telemetry/telemetry-dal.ts` counts
  `kmip_clients` across the instance. Add no others.
- **Declared cross-domain reads** in `KmipClientStore`: joins to `projects` and `organizations` for the client's org and
  to leave out projects pending deletion. Operations check only an org permission, so these joins are what stops a
  deleted project's keys from being served. Add no others.
- **KMIP is refused in FIPS mode** when a client is created.
