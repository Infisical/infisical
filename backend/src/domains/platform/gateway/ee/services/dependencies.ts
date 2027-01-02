import { TReadOptions } from "@app/domains/lib/data-access";
import type {
  TKubernetesProxyResolver,
  TKubernetesRequestExecutor
} from "@app/domains/platform/resource-auth/ce/module";

import {
  GatewayUsageKind,
  TGatewayConnectedResources,
  TGatewayConnectionService,
  TGatewayPoolConnectedResources,
  TGatewayPoolUsageItems,
  TGatewayRecord,
  TGatewayRootOrgUsage,
  TGatewayUsageItems,
  TGatewayV2ConnectionDetails,
  TGatewayWithOrgName,
  TPoolUsageKind
} from "../../ce/services/dependencies";
import { Gateway } from "../models/gateway";
import { GatewayPool } from "../models/gateway-pool";
import { InstanceRelayCa } from "../models/instance-relay-ca";
import { OrgGatewayCa } from "../models/org-gateway-ca";
import { OrgRelayCa } from "../models/org-relay-ca";
import { Relay } from "../models/relay";

// Agent-written transport columns. The write is conditional on the token version the agent presented, so a token
// revoked meanwhile writes nothing.
export type TGatewayTransportWrite = {
  relayId: string | null;
  directAddress: string | null;
  heartbeat: Date | null;
  directHeartbeat: Date | null;
  cliVersion?: string | null;
  cliVersionReportedAt?: Date | null;
  // Set to null to re-arm the offline alert.
  healthAlertedAt?: null;
};

export type TGatewayOfflineClaim = { id: string; orgId: string; name: string; lastSeenAt: Date };

export type TGatewayRootOrgUsageCounts = Omit<TGatewayRootOrgUsage, "oldestCliVersion" | "newestCliVersion"> & {
  cliVersions: string[];
};

export type TGatewayListItem = TGatewayRecord & { identity: { id: string; name: string } | null };

// Column-scoped writes only: agents, admins and the health cron write the same row concurrently, so nothing saves a
// whole entity.
export type TGatewayStore = {
  findById(id: string, options?: TReadOptions): Promise<Gateway | null>;
  findWithOrgName(id: string, options?: TReadOptions): Promise<TGatewayWithOrgName | null>;
  findInOrg(input: { id: string; orgId: string }, options?: TReadOptions): Promise<Gateway | null>;
  findByName(input: { orgId: string; name: string }, options?: TReadOptions): Promise<Gateway | null>;
  // Legacy identity-bound gateways. No orgId filter when orgId is omitted (getPamSessionKey's legacy lookup).
  findByIdentity(input: { identityId: string; orgId?: string }, options?: TReadOptions): Promise<Gateway | null>;
  listByOrg(orgId: string, options?: TReadOptions): Promise<TGatewayListItem[]>;
  listByIds(input: { orgId: string; ids: string[] }, options?: TReadOptions): Promise<Gateway[]>;
  listByRelay(relayId: string, options?: TReadOptions): Promise<Gateway[]>;
  countInOrgTree(rootOrgId: string, options?: TReadOptions): Promise<number>;
  // Refuses a duplicate name with RuleViolationError `A gateway named "${name}" already exists`.
  insert(gateway: Gateway): Promise<void>;
  // Legacy v2 identity registration: upsert on identityId. Refuses a duplicate name with
  // RuleViolationError "A gateway with this name already exists".
  upsertForIdentity(gateway: Gateway): Promise<Gateway>;
  // Refuses a duplicate name like insert. Null when the gateway is gone.
  rename(id: string, name: string): Promise<Gateway | null>;
  // False when no row matched {id, tokenVersion}.
  writeTransports(input: { id: string; tokenVersion: number; transports: TGatewayTransportWrite }): Promise<boolean>;
  saveAgentReport(
    id: string,
    report: { capabilities: unknown; cliVersion: string | null; cliVersionReportedAt: Date | null }
  ): Promise<void>;
  // Direct probes write directHeartbeat; relay probes write heartbeat. heartbeatTTL 0 marks every transport down.
  recordProbe(
    id: string,
    probe: { transport: "direct" | "relay" | "none"; at: Date; heartbeatTTL: number }
  ): Promise<void>;
  // Increments tokenVersion and clears heartbeat, directHeartbeat and heartbeatTTL. Returns the new version, or null
  // when the gateway is gone.
  bumpTokenVersion(id: string): Promise<number | null>;
  // Revoke also forgets where the gateway was reachable.
  clearTransports(id: string): Promise<void>;
  saveEncryptedPamSessionKey(id: string, encryptedPamSessionKey: Buffer): Promise<void>;
  // Null when the gateway is gone. Throws the FK violation as RuleViolationError
  // "Failed to delete gateway because it is attached to active resources".
  delete(id: string): Promise<Gateway | null>;
  // Offline alert: the due set on the replica, then a claim on the primary that re-checks due-ness and stamps
  // healthAlertedAt, under a 30s statement timeout. Only the claim's rows may be alerted.
  listOfflineDue(options?: TReadOptions): Promise<{ id: string; orgId: string; name: string }[]>;
  claimOfflineAlerts(ids: string[]): Promise<TGatewayOfflineClaim[]>;
  // Every distinct reported CLI version, unordered: the read service picks the oldest and newest.
  listUsageByRootOrg(options?: TReadOptions): Promise<TGatewayRootOrgUsageCounts[]>;
};

export type TOrgGatewayCaStore = {
  findByOrg(orgId: string, options?: TReadOptions): Promise<OrgGatewayCa | null>;
  insert(ca: OrgGatewayCa): Promise<void>;
};

export type TGatewayPoolStore = {
  findById(id: string, options?: TReadOptions): Promise<GatewayPool | null>;
  findInOrg(input: { id: string; orgId: string }, options?: TReadOptions): Promise<GatewayPool | null>;
  listByOrgWithDetails(
    orgId: string,
    options?: TReadOptions
  ): Promise<
    (ReturnType<GatewayPool["toJSON"]> & {
      memberCount: number;
      healthyMemberCount: number;
      memberGatewayIds: string[];
    })[]
  >;
  // Members with the columns the pool detail view shows.
  listMembers(
    poolId: string,
    options?: TReadOptions
  ): Promise<
    Pick<
      TGatewayRecord,
      "id" | "name" | "relayId" | "heartbeat" | "heartbeatTTL" | "directAddress" | "directHeartbeat"
    >[]
  >;
  listHealthyMembers(poolId: string, options?: TReadOptions): Promise<TGatewayRecord[]>;
  listPoolIdsForGateway(gatewayId: string, options?: TReadOptions): Promise<string[]>;
  // Refuses a duplicate name with RuleViolationError
  // `A gateway pool named "${name}" already exists in this organization.`
  insert(pool: GatewayPool): Promise<void>;
  countInOrgTree(rootOrgId: string, options?: TReadOptions): Promise<number>;
  rename(id: string, name: string): Promise<GatewayPool | null>;
  // Throws the FK violation as RuleViolationError naming the pool (legacy message).
  delete(pool: GatewayPool): Promise<void>;
  // Refuses an existing membership with RuleViolationError "This gateway is already a member of the pool."
  addMember(input: {
    poolId: string;
    gatewayId: string;
  }): Promise<{ id: string; gatewayPoolId: string; gatewayId: string; createdAt: Date; updatedAt: Date }>;
  // Null when the gateway was not a member.
  removeMember(input: {
    poolId: string;
    gatewayId: string;
  }): Promise<{ id: string; gatewayPoolId: string; gatewayId: string; createdAt: Date; updatedAt: Date } | null>;
};

export type TRelayListFilter = { orgId: string | null };

export type TRelayStore = {
  findById(id: string, options?: TReadOptions): Promise<Relay | null>;
  findInOrg(input: { id: string; orgId: string }, options?: TReadOptions): Promise<Relay | null>;
  // orgId null finds an instance relay.
  findByName(input: { name: string; orgId: string | null }, options?: TReadOptions): Promise<Relay | null>;
  findByIdentity(input: { identityId: string; orgId: string }, options?: TReadOptions): Promise<Relay | null>;
  list(filter: TRelayListFilter, options?: TReadOptions): Promise<Relay[]>;
  // Heartbeat older than an hour and not alerted since it was last seen.
  listHeartbeatStale(options?: TReadOptions): Promise<Relay[]>;
  // Refuses a duplicate name with RuleViolationError `A relay named "${name}" already exists`.
  insert(relay: Relay): Promise<void>;
  // Instance relays don't count.
  countInOrgTree(rootOrgId: string, options?: TReadOptions): Promise<number>;
  updateHost(id: string, host: string): Promise<Relay | null>;
  recordHeartbeat(id: string, at: Date): Promise<void>;
  markHealthAlerted(ids: string[], at: Date): Promise<void>;
  // Increments tokenVersion and clears heartbeat. Null when the relay is gone.
  bumpTokenVersion(id: string): Promise<number | null>;
  delete(id: string): Promise<Relay | null>;
};

// One row for the whole instance, under InstanceRelayCa.ID.
export type TInstanceRelayCaStore = {
  find(options?: TReadOptions): Promise<InstanceRelayCa | null>;
  insert(ca: InstanceRelayCa): Promise<void>;
};

export type TOrgRelayCaStore = {
  findByOrg(orgId: string, options?: TReadOptions): Promise<OrgRelayCa | null>;
  insert(ca: OrgRelayCa): Promise<void>;
};

export type TGatewayStores = {
  gatewayStore: TGatewayStore;
  orgGatewayCaStore: TOrgGatewayCaStore;
  gatewayPoolStore: TGatewayPoolStore;
  relayStore: TRelayStore;
  instanceRelayCaStore: TInstanceRelayCaStore;
  orgRelayCaStore: TOrgRelayCaStore;
  gatewayLocks: TGatewayLocks;
};

// Frozen advisory lock ids (see data-access/gateway-locks.ts), held until the transaction ends.
export type TGatewayLocks = {
  instanceRelayCaInit(): Promise<void>;
  orgGatewayCaInit(orgId: string): Promise<void>;
  orgRelayCaInit(orgId: string): Promise<void>;
  pamSessionKey(gatewayId: string): Promise<void>;
  createGateway(orgId: string): Promise<void>;
};

export type TGatewayScore = {
  // Occupancy without reservations; the claim reads those keys itself.
  base: number;
  // False when this member is too old to report, which disables load-aware selection.
  reported: boolean;
};

// Per-pod channel counts plus the shared reported loads, reservations and suspects in the key store. The tunnel writes
// it and pool selection reads it, so the module builds one and hands it to both.
export type TGatewayLoadCache = {
  recordReportedLoad(gatewayId: string, activeChannels: number): Promise<void>;

  reserve(gatewayId: string): Promise<void>;
  // Ties fall to the caller's ordering, so callers shuffle first for a random tie-break.
  claimLeastLoaded(candidates: { id: string; base: number }[]): Promise<string | undefined>;
  channelOpened(gatewayId: string): void;
  channelClosed(gatewayId: string): void;
  markSuspect(gatewayId: string): Promise<void>;
  getScores(gatewayIds: string[]): Promise<Map<string, TGatewayScore>>;
  getSuspect(gatewayIds: string[]): Promise<Set<string>>;
  // Clears the release timers. Reservations still held are left to their TTL, which exists for exactly this case.
  stop(): void;
};

export type TGatewayAttempt = {
  transportFailed: boolean;
  tunnelEstablished: boolean;
};

// Lets pool failover learn whether an attempt failed in transport or ever reached the target, even when a provider
// rewraps the error the tunnel threw.
export type TGatewayAttemptContext = {
  run<T>(attempt: TGatewayAttempt, fn: () => Promise<T>): Promise<T>;
  markTransportFailure(): void;
  markTunnelEstablished(): void;
};

// Seams between the services of this module. Each is implemented by one service and injected into the others.

// RelayService (3c) provides; GatewayService and GatewayConnectionService (3a) consume.
export type TRelayCredentialIssuer = {
  // Legacy getCredentialsForGateway: the relay by name in the org, else the instance relay of that name.
  // EntityNotFoundError "Relay not found".
  getCredentialsForGateway(input: {
    relayName: string;
    orgId: string;
    gatewayId: string;
    gatewayName: string;
  }): Promise<{ relayHost: string; clientSshCert: string; clientSshPrivateKey: string; serverCAPublicKey: string }>;
  // Legacy getCredentialsForClient. Runs the host DNS check on every call. EntityNotFoundError "Relay not found".
  getCredentialsForClient(input: {
    relayId: string;
    orgId: string;
    orgName: string;
    gatewayId: string;
    gatewayName: string;
    duration?: number;
  }): Promise<{
    clientCertificate: string;
    clientPrivateKey: string;
    serverCertificateChain: string;
    relayHost: string;
  }>;
};

// GatewayUsageRegistry (3b) provides; GatewayService (3a) and GatewayPoolService (3b) consume. Reads fan out to the
// registered providers; counts are one batched call per provider.
export type TGatewayUsageReader = {
  listForGateway(gatewayId: string): Promise<TGatewayConnectedResources>;
  // One provider only, for a guard that needs a single kind.
  listKindForGateway<K extends GatewayUsageKind>(kind: K, gatewayId: string): Promise<TGatewayUsageItems[K][]>;
  countForGateways(gatewayIds: string[]): Promise<Map<string, number>>;
  listForPool(poolId: string): Promise<TGatewayPoolConnectedResources>;
  listKindForPool<K extends TPoolUsageKind>(kind: K, poolId: string): Promise<TGatewayPoolUsageItems[K][]>;
  countForPools(poolIds: string[]): Promise<Map<string, number>>;
};

// KubernetesGatewayReviewService (3a) provides; GatewayAttachService (3b), GatewayService and GatewayLoginService
// consume.
export type TKubernetesGatewayReview = {
  // Checks the gateway or pool is in orgId (legacy NotFound messages) and builds the tunnelled executor.
  buildProxyResolver(): TKubernetesProxyResolver;
  // A gateway may not review through itself, and the chain of reviewers must end within 10 hops.
  assertNoProxyCycle(input: {
    resourceGatewayId: string;
    proxy: { gatewayV2Id?: string | null; gatewayPoolId?: string | null };
  }): Promise<void>;
  // Names of the gateways whose Kubernetes review goes through this gateway, for the delete guard.
  listReviewDependentNames(gatewayId: string): Promise<string[]>;
};

// Seams over the network calls GatewayService and KubernetesGatewayReviewService make, implemented in ee/clients/.

// Opens tunnels to a gateway. Implemented by GatewayTunnelClient; reached from outside the module only through
// TGatewayConnectionService.
export type TGatewayTunnelClient = Pick<TGatewayConnectionService, "withProxy" | "openProxy">;

// Sends the health probe through a fresh tunnel and returns the gateway's raw reply. Tunnel failures propagate as
// withProxy raised them, so failover can still tell a transport error apart.
export type TGatewayProbeClient = {
  probe(connectionDetails: TGatewayV2ConnectionDetails): Promise<string>;
};

// The Kubernetes API server address baked into the client certificate, and the executor that tunnels to it. Both
// derive the target from resolveTarget, so the certificate and the request always agree.
export type TKubernetesTunnelClient = {
  resolveTarget(kubernetesHost?: string): { targetHost: string; targetPort: number };
  buildExecutor(input: {
    connectionDetails: TGatewayV2ConnectionDetails;
    // Omitted in gateway review mode, where the gateway calls its own API server.
    kubernetesHost?: string;
    caCertificate?: string;
    verifyTlsCertificate?: boolean;
  }): TKubernetesRequestExecutor;
};

// Parses an agent's direct address and refuses one Infisical must not dial (DNS lookup). RuleViolationError with the
// legacy messages.
export type THostValidationClient = {
  assertDirectAddressDialable(directAddress: string): Promise<void>;
  // A relay host Infisical must not dial (DNS lookup). RuleViolationError with the legacy message; a DNS failure the
  // check does not catch keeps its own error.
  assertRelayHostValid(host: string): Promise<void>;
};

export type TRelayProbeInput = {
  relayHost: string;
  clientCertificate: string;
  clientPrivateKey: string;
  serverCertificateChain: string;
  timeoutMs: number;
};

// Opens an mTLS connection to a relay with short-lived client credentials. Throws when the relay is not reachable.
export type TRelayProbeClient = {
  probe(input: TRelayProbeInput): Promise<void>;
};

export type TGatewayInstanceCounts = {
  activeGateways: number;
};

export type TGatewayInstanceCountStore = {
  getInstanceCounts(options?: TReadOptions): Promise<TGatewayInstanceCounts>;
};
