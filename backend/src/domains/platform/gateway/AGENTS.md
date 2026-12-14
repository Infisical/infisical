# Gateway domain

Gateways, gateway pools, relays and their certificate authorities, health alerts, and the connection details every
consumer uses to tunnel through a gateway. It is EE: `ce/` holds only the types, constants and fakes other domains use.

- **Owns** `gateways_v2`, `gateway_pools`, `gateway_pool_memberships`, `relays`, `org_gateway_config_v2`,
  `org_relay_config` and `instance_relay_config`. `tokenVersion` on `gateways_v2` and `relays` is owned here: Gateway
  bumps it on login, token enrollment and revoke (clearing the heartbeats), and the auth plugin checks it per request.
- **Health status.** `reportedStatus` is JSON the gateway writes about itself and `probeStatus` is Infisical's last probe
  result, both cleared with the heartbeats. Parse `reportedStatus` with `GatewayReportedStatusSchema` on write and read
  both through `readStoredStatus`, because a newer gateway can send fields this release doesn't know. Probe failures are
  sorted into hops by `classifyProbeFailure` from the tunnel client's error messages, so a change to those messages
  needs its tests updated (`models/gateway-health.test.ts`).
- **Login is split with Resource Auth.** Gateway authorizes the caller, loads its row, asks Resource Auth to verify the
  credential, bumps the version and asks Resource Auth to sign. Resource Auth never reads these tables.
- **Consumers** take the `ce/module` services: `TGatewayConnectionService` for tunnel credentials,
  `TGatewayRoutingService` for pool selection and failover, `TGatewayAttachService` for attach-time checks,
  `TGatewayReadService` for reads. None of these check permissions: the caller must already own the binding.
- **Usage registry.** A consumer that stores `gatewayId` / `gatewayPoolId` registers a `TGatewayUsageProvider` (one per
  `GatewayUsageKind`) before `start()`. The registry is sealed by `start()`, which refuses to run with a kind missing,
  a pool kind (`POOL_USAGE_KINDS`) without pool methods, or another kind with them. Delete guards and the "connected
  resources" views read only through it. PAM is not a pool kind: add it to `POOL_USAGE_KINDS` only together with
  the pool response keys, which are frozen.
- **Certificate authorities.** The org gateway CA (`OrgGatewayCaService`), the instance relay CA (root key,
  `InstanceRelayCaStore`) and the org relay CAs (org data key, `OrgRelayCaStore`) are created on first use under the
  frozen locks, taken instance then org. KMS calls run before the transaction, never inside it.
- **Host checks** for a direct gateway address and a relay host go through `clients/host-validation`, so services and
  their tests never resolve DNS themselves.
- **Frozen.** Advisory lock ids (`ee/data-access/gateway-locks.ts`, equal to the legacy `PgSqlLock` values), the Redis
  load keys (`ee/data-access/gateway-load-cache.ts`), the `HealthAlert` cron name and schedule, the
  `networking.gateway.offline` event type and payload, error messages and status codes.
- **Routes** live in `ee/router` (gateway v2/v3, pool v1, relay v1/v2, gateway and relay login), mounted from
  `server/routes/v{1,2,3}/gateway-routers.ts` with deps from `server/routes/gateway-router-deps.ts`. Login routes have
  no request actor: their audits go on `actorContextService.system({ orgId })` with an explicit gateway or relay
  actor, and never fail the login. The auth-method view schema, validators and audit metadata come from Resource
  Auth's `ce/module`, which the KMIP router shares.
- **Declared cross-domain reads** in `GatewayStore`, until their owners expose them: `findWithOrgName` inner-joins
  `organizations` for the org name (connection details and `getGatewayById`), and `listByOrg` left-joins `identities`
  for the name of a legacy identity-bound gateway. Add no others; read another domain through its service.
- **Declared readers** outside the domain, until their owners migrate: `services/telemetry/telemetry-dal.ts` counts
  reachable gateways with `buildGatewayReachableSql`, and `ee/services/pam-session/pam-session-dal.ts` joins
  `gateways_v2` for the gateway name on session lists. Add no others; new code reads through `TGatewayReadService`.
- **Token checks** in `inject-identity.ts` go through `gatewayRead` (`findGatewayForToken` and `findRelayForToken` on
  `TGatewayReadService`), on the replica.
- **Tunnels and gateway agent calls** go only through `TGatewayConnectionService`: `withProxy` (and `openProxy` for a
  tunnel the caller holds open) and `agent` (the gateway agent's own endpoints, such as `/v1/exec`, over a port
  `withProxy` opened). Never open a socket to a gateway or relay from outside the module. The module builds one
  `GatewayLoadCache` and one `GatewayAttemptContext` and hands them to the tunnel client and the routing service,
  because the tunnel counts channels and marks failures that pool selection and failover read; `stop()` clears its
  timers at shutdown. Tests pass `FakeGatewayConnectionService`, whose `withProxy` runs the callback on a fixed port
  and whose `agent` answers from `responses`.

## Offline alerts

`GatewayHealthService` raises the `networking.gateway.offline` event and the in-app bell. The alert provider is in
`src/services/alert/providers/gateway-alert-provider.ts`; the event contract is `ce/services/helpers/gateway-events.ts`.

A gateway is due when it was probed at least once, is not reachable, and `healthAlertedAt` is null or both older than
its last successful probe (the later of `heartbeat` and `directHeartbeat`) and over an hour old. So a down gateway
alerts once per outage and at most once an hour. It also waits until the last successful probe is older than two missed
check-ins, because one failed check-in already marks a gateway unreachable. Leave the reachability rule alone for this:
pools and routing use it.

The cron reads candidates from the replica, then claims them in batches of `GATEWAY_OFFLINE_BATCH_SIZE`, each in its
own short transaction: `claimOfflineAlerts` re-checks the due rule on the primary, stamps `healthAlertedAt` under a
local `statement_timeout`, and the batch's event is emitted in the same transaction. The re-check is what stops an
overlapping run or a lagging replica from alerting twice. Never emit the event outside this claim: event alerts are not
deduped. The batch size is PagerDuty's per-run cap, because the alert engine drops targets past a channel's cap and a
claimed gateway is not alerted again this outage.

The in-app bell goes to org admins after the claims commit. It is best-effort: a failed send is logged, not retried.
The admins are the users whose own org row holds the admin role and is not an invitation, deactivated ones included,
ghosts left out: Access Control's `listUserRoleAssignmentsInOrgs` composed with User Accounts' `listUsersByIds`. Org
relays use the same list.

A gateway's connect rewrites its transports and clears the heartbeat of a transport that was dropped or changed. That
can move the last-seen time back before the last alert, so `rearmsOfflineAlert` resets `healthAlertedAt`, but only when
a cleared heartbeat is newer than the alert. Enrollment clears both heartbeats, which makes the gateway count as never
probed, so it needs no reset.

Relay health has no claim and no event: stale relays are stamped after their admins are notified (mail for instance
relays, the in-app bell for org relays).
