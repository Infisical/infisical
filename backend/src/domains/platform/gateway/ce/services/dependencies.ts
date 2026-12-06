import type net from "node:net";

import type https from "https";

import { TGatewayPools, TGatewaysV2, TRelays } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import type { TKubernetesProxyResolver } from "@app/domains/platform/resource-auth/ce/module";

import type {
  AdcsRpcEndpoint,
  AdcsRpcRequestBody,
  AdcsRpcResponse,
  Pkcs11RpcEndpoint,
  Pkcs11RpcRequestBody,
  Pkcs11RpcResponse,
  SshExecCredentials,
  SshExecResponse,
  TCertificateScanRequest,
  TCertificateScanRpcFailure,
  TestConnectionResponse,
  TSqlRpcResponse,
  WinRmRpcEndpoint,
  WinRmRpcRequestBody,
  WinRmRpcResponse
} from "../models/gateway-agent";
import { GatewayProxyProtocol, GatewayTransport, TGatewayV2ConnectionDetails } from "../models/gateway-tunnel";
import { GatewayUsageKind, TPoolUsageKind } from "../models/gateway-usage";

// Records keep the gateways_v2 / gateway_pools / relays column names, so consumers that read TGatewaysV2 today keep
// working unchanged.
export type TGatewayRecord = TGatewaysV2;
export type TGatewayWithOrgName = TGatewaysV2 & { orgName: string };
export type TGatewayPoolRecord = TGatewayPools;
export type TRelayRecord = TRelays;

export type TGatewayPoolMemberFilter = (gateway: TGatewayRecord) => boolean;

// Internal reads for other domains and legacy services. No permission check: the caller already holds the binding.
export type TGatewayReadService = {
  // Null when missing, or when orgId is given and the gateway belongs to another org.
  findGatewayById(input: { gatewayId: string; orgId?: string }): Promise<TGatewayRecord | null>;
  // With the org's name, for token checks and PKI sync messages. Null when missing.
  findGatewayWithOrgName(gatewayId: string): Promise<TGatewayWithOrgName | null>;
  findGatewayByName(input: { orgId: string; name: string }): Promise<TGatewayRecord | null>;
  // Only the org's gateways among ids; unknown ids are dropped.
  listGatewaysByIds(input: { orgId: string; gatewayIds: string[] }): Promise<TGatewayRecord[]>;
  // Legacy getGatewayById: throws EntityNotFoundError `Gateway ${gatewayId} not found`. No org scope.
  getGatewayById(gatewayId: string): Promise<TGatewayWithOrgName>;
  findPoolById(input: { poolId: string; orgId?: string }): Promise<TGatewayPoolRecord | null>;
  // Reads on the primary: an empty result is terminal for an alert event.
  listGatewayNamesForAlert(input: { orgId: string; gatewayIds: string[] }): Promise<{ id: string; name: string }[]>;
};

export type TGetPlatformConnectionDetailsInput = {
  gatewayId: string;
  targetHost: string;
  targetPort: number;
  additionalTargetPorts?: number[];
  transport?: GatewayTransport;
};

export type TGetPamConnectionDetailsInput = {
  gatewayId: string;
  sessionId: string;
  // A PamAccountType value: the PAM enum lives in EE.
  accountType: string;
  duration?: number;
  host: string;
  port?: number;
  actorMetadata: { id: string; type: string; name: string };
  clientSupportsDirect: boolean;
};

// Short-lived mTLS material for one tunnel through a gateway. No permission check: the caller must own the binding.
export type TGatewayConnectionService = {
  // Undefined when the gateway no longer exists.
  getPlatformConnectionDetailsByGatewayId(
    input: TGetPlatformConnectionDetailsInput
  ): Promise<TGatewayV2ConnectionDetails | undefined>;
  getPAMConnectionDetails(input: TGetPamConnectionDetailsInput): Promise<TGatewayV2ConnectionDetails | undefined>;
  // Opens a local port tunnelled to the gateway for the callback, and closes it after. A failure before the tunnel
  // reached the target is a GatewayTransportError; any other failure is a BadRequestError with the reason.
  withProxy<T>(callback: (port: number) => Promise<T>, options: TGatewayProxyOptions): Promise<T>;
  // For a caller that holds the tunnel open itself (a browser session). With eager, an unreachable gateway fails here
  // rather than once a user is attached. The caller must call cleanup().
  openProxy(options: TGatewayProxyOptions & { eager?: boolean }): Promise<TGatewayProxyServer>;
  // Calls the gateway agent's own endpoints over a port withProxy opened.
  agent: TGatewayAgent;
};

export type TGatewayProxyOptions = TGatewayV2ConnectionDetails & {
  protocol: GatewayProxyProtocol;
  httpsAgent?: https.Agent;
  // Keeps the relay connection alive through long idle stretches (e.g. a port sweep dialing many hosts).
  longLived?: boolean;
};

export type TGatewayProxyServer = {
  server: net.Server;
  port: number;
  cleanup: () => Promise<void>;
  getTransportError: () => string;
  hasEstablishedChannel: () => boolean;
};

export type TGatewayAgent = {
  sshExec(args: {
    port: number;
    command: string;
    credentials: SshExecCredentials;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<SshExecResponse>;
  portSweep(args: {
    port: number;
    targets: string[];
    dialTimeoutMs: number;
    responseTimeoutMs: number;
    signal?: AbortSignal;
  }): Promise<Set<string>>;
  winRm<T>(args: {
    port: number;
    endpoint: WinRmRpcEndpoint;
    body: WinRmRpcRequestBody;
    maxResponseBytes?: number;
  }): Promise<WinRmRpcResponse<T>>;
  adcs<T>(args: { port: number; endpoint: AdcsRpcEndpoint; body: AdcsRpcRequestBody }): Promise<AdcsRpcResponse<T>>;
  pkcs11<T>(args: {
    port: number;
    endpoint: Pkcs11RpcEndpoint;
    body: Pkcs11RpcRequestBody;
    timeoutMs?: number;
  }): Promise<Pkcs11RpcResponse<T>>;
  sqlRotateCredential(args: {
    port: number;
    body: Record<string, unknown>;
    timeoutMs: number;
  }): Promise<TSqlRpcResponse>;
  certificateScan(args: {
    port: number;
    credentials: SshExecCredentials;
    request: TCertificateScanRequest;
  }): Promise<{ ok: true; result: unknown } | TCertificateScanRpcFailure>;
  testConnection(args: {
    port: number;
    body: Record<string, unknown>;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<TestConnectionResponse>;
};

export type TSelectGatewayFromPoolInput = {
  poolId: string;
  exclude?: Set<string>;
  filter?: TGatewayPoolMemberFilter;
  unavailableMessage?: string;
};

export type TRunWithPoolFailoverInput = {
  poolId?: string | null;
  gatewayId?: string | null;
  filter?: TGatewayPoolMemberFilter;
  maxAttempts?: number;
  unavailableMessage?: string;
};

// Runtime selection for consumers that hold a gatewayId or gatewayPoolId. No permission check.
export type TGatewayRoutingService = {
  selectGatewayFromPool(input: TSelectGatewayFromPoolInput): Promise<TGatewayRecord>;
  pickHealthyGateway(poolId: string): Promise<TGatewayRecord>;
  listHealthyGateways(poolId: string): Promise<TGatewayRecord[]>;
  runWithPoolFailover<T>(
    input: TRunWithPoolFailoverInput,
    operation: (gatewayId: string) => Promise<T>
  ): Promise<{ result: T; gatewayId: string }>;
  resolveEffectiveGatewayId(input: {
    gatewayId?: string | null;
    gatewayPoolId?: string | null;
    filter?: TGatewayPoolMemberFilter;
    unavailableMessage?: string;
  }): Promise<string | null>;
  getPlatformConnectionDetailsByPoolId(input: {
    poolId: string;
    targetHost: string;
    targetPort: number;
  }): Promise<TGatewayV2ConnectionDetails | undefined>;
};

// Attach-time checks for consumers that store a gatewayId or gatewayPoolId.
export type TGatewayAttachService = {
  // Plan check, then AttachGatewayPools in orgId.
  resolveAttachableGatewayFromPool(input: { poolId: string; orgId: string; actor: TActorContext }): Promise<void>;
  // Refuses a gateway or pool from another org with the legacy NotFound messages.
  assertGatewayBindingInOrg(input: {
    gatewayId?: string | null;
    gatewayPoolId?: string | null;
    orgId: string;
  }): Promise<void>;
  // Refuses an individual gateway when the org requires pools, unless it is unchanged from previousGatewayId.
  assertIndividualGatewayAllowed(input: {
    orgId: string;
    gatewayId?: string | null;
    previousGatewayId?: string | null;
    inheritedFrom?: string;
  }): Promise<void>;
  // Owner duty before RA setMethod / bind with a Kubernetes proxy: AttachGateways (and the pool policy unless the
  // mode is gateway review, which needs one specific gateway), AttachGatewayPools and the GatewayPool plan.
  assertKubernetesProxyAttachable(input: {
    actor: TActorContext;
    proxy: { gatewayV2Id?: string | null; gatewayPoolId?: string | null; tokenReviewMode?: string | null };
    previousGatewayV2Id?: string | null;
  }): Promise<void>;
  // Resolves the gateway or pool in orgId into an executor for RA's Kubernetes preflight and login.
  buildKubernetesProxyResolver(): TKubernetesProxyResolver;
};

// The "connected resources" item shapes, as the legacy gateway responses return them.
export type TGatewayConnectedAppConnection = {
  id: string;
  name: string;
  app: string;
  projectId?: string | null;
  projectName: string | null;
};

export type TGatewayConnectedDynamicSecret = {
  id: string;
  name: string;
  folderId: string;
  projectId: string;
  projectName: string;
  environmentSlug: string;
};

export type TGatewayConnectedKubernetesAuth = {
  id: string;
  identityId: string;
  identityName: string;
};

export type TGatewayConnectedPkiDiscoveryConfig = {
  id: string;
  name: string;
  projectId: string;
  projectName: string;
};

export type TGatewayConnectedPamAccount = {
  id: string;
  name: string;
  accountType: string;
  folderName: string | null;
};

export type TGatewayConnectedPamAccountTemplate = {
  id: string;
  name: string;
  type: string;
};

// A consumer that stores gatewayId / gatewayPoolId registers one of these so delete guards and the "connected
// resources" views can list it. Items keep the legacy response shapes.
export type TGatewayUsageItems = {
  [GatewayUsageKind.AppConnections]: TGatewayConnectedAppConnection;
  [GatewayUsageKind.DynamicSecrets]: TGatewayConnectedDynamicSecret;
  [GatewayUsageKind.KubernetesAuths]: TGatewayConnectedKubernetesAuth;
  [GatewayUsageKind.PkiDiscoveryConfigs]: TGatewayConnectedPkiDiscoveryConfig;
  [GatewayUsageKind.PamAccounts]: TGatewayConnectedPamAccount;
  [GatewayUsageKind.PamAccountTemplates]: TGatewayConnectedPamAccountTemplate;
};

// The pool view also lists each dynamic secret's type.
export type TGatewayPoolUsageItems = {
  [K in TPoolUsageKind]: K extends GatewayUsageKind.DynamicSecrets
    ? TGatewayConnectedDynamicSecret & { type: string }
    : TGatewayUsageItems[K];
};

export type TGatewayConnectedResources = { [K in GatewayUsageKind]: TGatewayUsageItems[K][] };
export type TGatewayPoolConnectedResources = { [K in TPoolUsageKind]: TGatewayPoolUsageItems[K][] };

// Counts are batched: one query for many gateways or pools. Kinds in POOL_USAGE_KINDS must implement the pool methods
// (the boot check refuses otherwise); the others must not.
export type TGatewayUsageProvider<K extends GatewayUsageKind = GatewayUsageKind> = {
  [P in K]: {
    kind: P;
    findByGateway(gatewayId: string): Promise<TGatewayUsageItems[P][]>;
    countByGateways(gatewayIds: string[]): Promise<Map<string, number>>;
    findByPool?(poolId: string): Promise<P extends TPoolUsageKind ? TGatewayPoolUsageItems[P][] : never>;
    countByPools?(poolIds: string[]): Promise<Map<string, number>>;
  };
}[K];

export type TGatewayUsageRegistry = {
  // Open until start(); registering after it throws.
  registerUsageProvider(provider: TGatewayUsageProvider): void;
};

export type TGatewayTokenCheck = {
  // Replica reads, as the legacy auth plugin did.
  findGatewayForToken(gatewayId: string): Promise<Pick<TGatewayRecord, "id" | "orgId" | "tokenVersion"> | null>;
  findRelayForToken(relayId: string): Promise<Pick<TRelayRecord, "id" | "orgId" | "tokenVersion"> | null>;
};
