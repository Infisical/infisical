import type net from "node:net";

import type https from "https";

import { TGatewayPools, TGatewaysV2, TRelays } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import type { TReadOptions } from "@app/domains/lib/data-access";
import type { TKubernetesProxyResolver } from "@app/domains/platform/resource-auth/ce/module";

import { GatewayTransport } from "../models/gateway-transport";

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
  findGatewayById(input: { gatewayId: string; orgId?: string }, options?: TReadOptions): Promise<TGatewayRecord | null>;
  // Only the org's gateways among ids; unknown ids are dropped.
  listGatewaysByIds(input: { orgId: string; gatewayIds: string[] }): Promise<TGatewayRecord[]>;
  // Legacy getGatewayById: throws EntityNotFoundError `Gateway ${gatewayId} not found`. No org scope.
  getGatewayById(gatewayId: string): Promise<TGatewayWithOrgName>;
  findPoolById(input: { poolId: string; orgId?: string }, options?: TReadOptions): Promise<TGatewayPoolRecord | null>;
  // A legacy gateway is bound to the machine identity it signs in as.
  findGatewayByIdentity(input: { identityId: string; orgId: string }): Promise<TGatewayRecord | null>;
  listPoolIdsForGateway(gatewayId: string, options?: TReadOptions): Promise<string[]>;
  // Reads on the primary: an empty result is terminal for an alert event.
  listGatewayNamesForAlert(input: { orgId: string; gatewayIds: string[] }): Promise<{ id: string; name: string }[]>;
  // For the token check in the auth plugin. Replica reads, as the legacy plugin did: a revoke can be missed until the
  // replica catches up.
  findGatewayForToken(gatewayId: string): Promise<Pick<TGatewayRecord, "id" | "orgId" | "tokenVersion"> | null>;
  findRelayForToken(relayId: string): Promise<Pick<TRelayRecord, "id" | "orgId" | "tokenVersion"> | null>;
  // For telemetry, on a replica. A sub-org's gateways count toward its root org; only root orgs with a gateway.
  getUsageByRootOrg(): Promise<TGatewayRootOrgUsage[]>;
};

export type TGatewayRootOrgUsage = {
  rootOrgId: string;
  gateways: number;
  reachableGateways: number;
  directOnlyGateways: number;
  relayOnlyGateways: number;
  directAndRelayGateways: number;
  // Releases before 0.43.131 identify as the CLI without sending a version.
  gatewaysWithUnreportedCliVersion: number;
  gatewaysWithUnknownCliVersion: number;
  // By release order; a version that isn't a release number ("devel") is never oldest or newest.
  oldestCliVersion: string | null;
  newestCliVersion: string | null;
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
  kubernetesCertificateScan(args: {
    port: number;
    request: TKubernetesCertificateScanRequest;
  }): Promise<{ ok: true; result: unknown } | TKubernetesCertificateScanRpcFailure>;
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

// An Infrastructure Management project whose runs execute on the gateway or pool: id and name are the project's.
export type TGatewayConnectedIacProject = {
  id: string;
  name: string;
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
  [GatewayUsageKind.IacProjects]: TGatewayConnectedIacProject;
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

export enum GatewayProxyProtocol {
  Http = "http",
  Tcp = "tcp",
  Ping = "ping",
  Health = "health",
  Pam = "pam",
  PamRdpBrowser = "pam-rdp-browser",
  PamSessionCancellation = "pam-session-cancellation",
  Pkcs11 = "pkcs11",
  Adcs = "adcs",
  Discovery = "discovery",
  ConnectionTest = "connection-test",
  WinRm = "winrm",
  Sql = "sql"
}

export enum GatewayHttpProxyActions {
  InjectGatewayK8sServiceAccountToken = "inject-k8s-sa-auth-token",
  UseGatewayK8sServiceAccount = "use-k8s-sa"
}

export type TGatewayV2ConnectionDetails = {
  gatewayId: string;
  directAddress?: string;
  relayHost?: string;
  gateway: {
    clientCertificate: string;
    clientPrivateKey: string;
    serverCertificateChain: string;
  };
  relay?: {
    clientCertificate: string;
    clientPrivateKey: string;
    serverCertificateChain: string;
  };
};

export const GATEWAY_ROUTING_INFO_OID = "1.3.6.1.4.1.12345.100.1";
export const GATEWAY_ACTOR_OID = "1.3.6.1.4.1.12345.100.2";
export const PAM_INFO_OID = "1.3.6.1.4.1.12345.100.3";

export const GATEWAY_IDENTITY_URI_PREFIX = "urn:infisical:gateway:";
export const GATEWAY_PROXY_HOST = "127.0.0.1";

// The keys of the "connected resources" responses. Each is filled by the usage provider of that kind.
export enum GatewayUsageKind {
  AppConnections = "appConnections",
  DynamicSecrets = "dynamicSecrets",
  KubernetesAuths = "kubernetesAuths",
  PkiDiscoveryConfigs = "pkiDiscoveryConfigs",
  PamAccounts = "pamAccounts",
  PamAccountTemplates = "pamAccountTemplates",
  IacProjects = "iacProjects"
}

// Kinds that can bind to a pool; the pool "connected resources" response has exactly these keys.
export const POOL_USAGE_KINDS = [
  GatewayUsageKind.KubernetesAuths,
  GatewayUsageKind.PkiDiscoveryConfigs,
  GatewayUsageKind.AppConnections,
  GatewayUsageKind.DynamicSecrets,
  GatewayUsageKind.IacProjects
] as const;

export type TPoolUsageKind = (typeof POOL_USAGE_KINDS)[number];

// Older gateways send no kind, which the caller must treat as unclassified rather than as either outcome.
export type GatewayFailureKind = "auth" | "transport" | "unknown";

export type TestConnectionResponse =
  | { ok: true; status: number }
  | {
      ok: false;
      status: number;
      errorMessage: string;
      kind: GatewayFailureKind | null;
    };

export enum SshExecAuthMethod {
  Password = "password",
  PublicKey = "public-key",
  Certificate = "certificate"
}

export type SshExecCredentials = {
  authMethod: string;
  username: string;
  password?: string;
  privateKey?: string;
  passphrase?: string;
  certificate?: string;
};

export type SshExecResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

export type SshExecSuccess = {
  ok: true;
  status: number;
  result: SshExecResult;
};
export type SshExecFailure = {
  ok: false;
  status: number;
  errorMessage: string;
};
export type SshExecResponse = SshExecSuccess | SshExecFailure;

export type TSqlRpcResponse = { ok: true } | { ok: false; errorMessage: string; kind: GatewayFailureKind | null };

export enum CertificateScanRpcStatus {
  Busy = 503,
  Timeout = 504
}

export type TCertificateScanRequest = {
  searchFolderPaths: string[];
  skipFolderPaths: string[];
  maxFolderDepth: number;
  maxFileSizeBytes: number;
  filePaths: string[];
  keystorePasswords: { path: string; password: string }[];
};

export type TCertificateScanRpcFailure = {
  ok: false;
  status: number;
  kind: GatewayFailureKind | null;
  detail: string;
};

export enum KubernetesScanAuthMethod {
  Gateway = "gateway",
  Token = "token"
}

export enum KubernetesScanFailureKind {
  Auth = "auth",
  Transport = "transport",
  NotInCluster = "notInCluster",
  ServiceAccount = "serviceAccount",
  ClusterIdentity = "clusterIdentity",
  Unknown = "unknown"
}

export type TKubernetesCertificateScanRequest = {
  authMethod: KubernetesScanAuthMethod;
  token?: string;
  caCertificate?: string;
  insecure?: boolean;
  namespaces: string[];
  maxSecrets: number;
};

export type TKubernetesCertificateScanRpcFailure = {
  ok: false;
  status: number;
  kind: string | null;
  detail: string;
};

export enum WinRmRpcEndpoint {
  Test = "/v1/test-connection",
  DeliverFiles = "/v1/deliver-files",
  RemoveFiles = "/v1/remove-files",
  RunCommand = "/v1/run-command",
  EnumerateAccounts = "/v1/enumerate-accounts",
  EnumerateDependencies = "/v1/enumerate-dependencies",
  RotateCredential = "/v1/rotate-credential",
  SyncDependency = "/v1/sync-dependency",
  ValidateCredential = "/v1/validate-credential",
  ScanCertificates = "/v1/scan-certificates"
}

export type WinRmTransportParams = {
  useHttps?: boolean;
  insecure?: boolean;
  caCertificate?: string;
};

export type WinRmDeliverFile = {
  path: string;
  contentBase64: string;
};

export type WinRmRpcRequestBody = {
  username: string;
  password: string;
  params?: Record<string, unknown>;
};

export type WinRmTestResult = { ok: boolean };
export type WinRmDeliverResult = { delivered: number };
export type WinRmRemoveResult = { removed: number };
export type WinRmRunCommandResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

export type WinRmRpcSuccess<T> = { ok: true; status: number; result: T };
export type WinRmRpcFailure = {
  ok: false;
  status: number;
  errorMessage: string;
  // Older gateways send nothing.
  kind?: GatewayFailureKind | null;
};
export type WinRmRpcResponse<T> = WinRmRpcSuccess<T> | WinRmRpcFailure;

export type AdcsRpcEndpoint = "/v1/test" | "/v1/discover-ca" | "/v1/templates" | "/v1/enroll" | "/v1/revoke";

export enum AdcsRpcAuthMethod {
  UsernamePassword = "username-password",
  Kerberos = "kerberos"
}

// Codes the gateway sends with a failed operation. errorCode stays a string, so a code from a newer gateway reaches the
// caller's default branch.
export enum AdcsErrorCode {
  KerberosUserUnknown = "kerberos_user_unknown",
  KerberosSpnUnknown = "kerberos_spn_unknown",
  KerberosBadPassword = "kerberos_bad_password",
  KerberosAccountRevoked = "kerberos_account_revoked",
  KerberosPasswordExpired = "kerberos_password_expired",
  KerberosNoAesKeys = "kerberos_no_aes_keys",
  KerberosSpnNoAes = "kerberos_spn_no_aes",
  KerberosClockSkew = "kerberos_clock_skew",
  KerberosWrongRealm = "kerberos_wrong_realm",
  KerberosKdcNotFound = "kerberos_kdc_not_found",
  KerberosKdcUnreachable = "kerberos_kdc_unreachable",
  KerberosFailed = "kerberos_failed",
  NtlmRefused = "ntlm_refused"
}

export type AdcsRpcRequestBody = {
  authMethod: AdcsRpcAuthMethod;
  username: string;
  password: string;
  realm?: string;
  kdcAddress?: string;
  spn?: string;
  caName?: string;
  params?: Record<string, unknown>;
};

export type AdcsTemplate = { name: string };
export type AdcsTemplatesResult = { templates: AdcsTemplate[] };
export type AdcsEnrollResult = {
  disposition: number;
  requestId: number;
  certificatePem: string;
  chainPem: string;
  dispositionMessage?: string;
  hresult?: number;
};
export type AdcsRevokeResult = { ok: boolean };

export type AdcsRpcSuccess<T> = { ok: true; status: number; result: T };
export type AdcsRpcFailure = {
  ok: false;
  status: number;
  errorMessage: string;
  errorCode?: string;
  errorDetails?: Record<string, unknown>;
};
export type AdcsRpcResponse<T> = AdcsRpcSuccess<T> | AdcsRpcFailure;

export type Pkcs11RpcEndpoint =
  | "/v1/test"
  | "/v1/generate-key-pair"
  | "/v1/sign"
  | "/v1/get-public-key"
  | "/v1/find-keys";

export enum Pkcs11ErrorCode {
  KeyNotFound = "key_not_found",
  KeyAmbiguous = "key_ambiguous",
  KeyTypeMismatch = "key_type_mismatch",
  SignatureMismatch = "signature_mismatch",
  MechanismInvalid = "mechanism_invalid",
  BadRequest = "bad_request",
  Internal = "internal",
  DriverUnavailable = "driver_unavailable",
  GatewayTimeout = "gateway_timeout",
  NotSupported = "pkcs11_not_supported",
  UnsupportedGatewayVersion = "unsupported_gateway_version",
  GatewayUnreachable = "gateway_unreachable",
  GatewayNotFound = "gateway_not_found"
}

export type Pkcs11RpcRequestBody = {
  slotLabel: string;
  pin: string;
  params: Record<string, unknown>;
};

export type Pkcs11RpcSuccess<T> = { ok: true; status: number; result: T };
export type Pkcs11RpcFailure = {
  ok: false;
  status: number;
  errorCode: string;
  errorMessage: string;
};
export type Pkcs11RpcResponse<T> = Pkcs11RpcSuccess<T> | Pkcs11RpcFailure;
