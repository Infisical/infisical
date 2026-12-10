import { HttpStatusCode } from "axios";
import RE2 from "re2";
import { z } from "zod";

import { TPkiDiscoveryConfigs } from "@app/db/schemas";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { verifyHostInputValidity } from "@app/ee/services/dynamic-secret/dynamic-secret-fns";
import { ActorType } from "@app/lib/auth/actor-types";
import {
  callKubernetesCertificateScan,
  KubernetesScanAuthMethod,
  KubernetesScanFailureKind,
  TKubernetesCertificateScanRequest,
  TKubernetesCertificateScanRpcFailure
} from "@app/lib/gateway-v2/kubernetes-certificate-scan-rpc";
import { GatewayProxyProtocol } from "@app/lib/gateway-v2/types";
import { logger } from "@app/lib/logger";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import {
  getKubernetesClusterTarget,
  KUBERNETES_DEFAULT_API_PORT,
  KUBERNETES_IN_CLUSTER_API_HOST,
  KubernetesConnectionMethod,
  TKubernetesServiceAccountTokenCredentials
} from "@app/services/app-connection/kubernetes";

import { computeLocationFingerprint } from "./pki-discovery-fns";
import {
  HostScanCapability,
  importCertificateChains,
  resolveScanConnection,
  runGatewayScan,
  TAppConnectionRow,
  THostScanDefinition,
  THostScanDeps,
  THostScanOutcome,
  THostScanRun,
  THostScanType,
  toHostScanErrorMessage,
  TScanGateway,
  TWriteContext,
  upsertInstallationWithLinks,
  withConnectionScanSlot
} from "./pki-discovery-host-scan-fns";
import { createChainBudget, resolveStoreChains } from "./pki-discovery-pooled-chain-fns";
import { DB_SHORT_VARCHAR_LIMIT, truncateString } from "./pki-discovery-scan-run-fns";
import { KubernetesTargetConfigSchema } from "./pki-discovery-schemas";
import {
  HostCertificateChainKind,
  HostCertificateFileStatus,
  HostScanTruncationReason,
  KubernetesScanScopeStatus,
  PkiDiscoveryType,
  PkiInstallationLocationType,
  PkiInstallationType,
  TKubernetesTargetConfig,
  TPkiInstallationLocationDetails
} from "./pki-discovery-types";

export const MAX_KUBERNETES_SCAN_SECRETS = 5000;
const MAX_KUBERNETES_CHAINS_PER_SECRET = 10;
const MAX_KUBERNETES_CHAIN_LENGTH = 10;
const MAX_KUBERNETES_SCOPES = 101;
// Chains reference a shared pool, so a small response can still expand into far more certificate data.
const MAX_KUBERNETES_EXPANDED_CHAIN_BYTES = 64 * 1024 * 1024;
// Matches the gateway's Kubernetes scan slots, so one job never queues past them and reads as busy.
const KUBERNETES_CLUSTER_CONCURRENCY = 4;
const MAX_LISTED_ITEMS = 5;
const ALL_NAMESPACES = "";

const CLUSTER_ID = new RE2("^[A-Za-z0-9-]{1,64}$");

const KubernetesSecretScanSchema = z.object({
  namespace: z.string().min(1).max(63),
  name: z.string().min(1).max(253),
  status: z.nativeEnum(HostCertificateFileStatus).catch(HostCertificateFileStatus.ReadFailed),
  chains: z
    .array(
      z.object({
        kind: z.nativeEnum(HostCertificateChainKind).catch(HostCertificateChainKind.Ca),
        indexes: z
          .array(z.number().int().nonnegative())
          .max(MAX_KUBERNETES_CHAIN_LENGTH)
          .refine((indexes) => new Set(indexes).size === indexes.length)
      })
    )
    .max(MAX_KUBERNETES_CHAINS_PER_SECRET)
    .nullish()
});

export const KubernetesCertificateScanResponseSchema = z.object({
  cluster: z.object({ id: z.string().refine((value) => CLUSTER_ID.test(value)) }),
  // No response can reference more certificates than its secrets, chains and chain lengths allow.
  pool: z
    .array(z.string())
    .max(MAX_KUBERNETES_SCAN_SECRETS * MAX_KUBERNETES_CHAINS_PER_SECRET * MAX_KUBERNETES_CHAIN_LENGTH)
    .nullish(),
  secrets: z.array(KubernetesSecretScanSchema).max(MAX_KUBERNETES_SCAN_SECRETS).nullish(),
  scopes: z
    .array(
      z.object({
        namespace: z.string().max(63),
        // An unknown status must never read as a complete listing, because inventory is removed based on one.
        status: z.nativeEnum(KubernetesScanScopeStatus).catch(KubernetesScanScopeStatus.Failed)
      })
    )
    .min(1)
    .max(MAX_KUBERNETES_SCOPES),
  truncatedReason: z.string().max(64).optional()
});

export type TKubernetesCertificateScanResponse = z.infer<typeof KubernetesCertificateScanResponseSchema>;
type TKubernetesSecretScan = z.infer<typeof KubernetesSecretScanSchema>;

type TResolvedCluster = TScanGateway & {
  connectionId: string;
  clusterName: string;
  method: KubernetesConnectionMethod;
  targetHost: string;
  targetPort: number;
  auth: Pick<TKubernetesCertificateScanRequest, "authMethod" | "token" | "caCertificate" | "insecure">;
};

type TScannedCluster = TResolvedCluster & { clusterId: string };

const KUBERNETES_SCAN_TYPE: THostScanType = {
  discoveryType: PkiDiscoveryType.Kubernetes,
  label: "Kubernetes",
  app: AppConnection.Kubernetes,
  capability: HostScanCapability.KubernetesCertificateScan
};

export const resolveKubernetesCluster = async (
  connection: TAppConnectionRow | undefined,
  orgId: string,
  deps: THostScanDeps
): Promise<TResolvedCluster> => {
  const resolved = await resolveScanConnection<TKubernetesServiceAccountTokenCredentials | Record<string, never>>(
    connection,
    orgId,
    KUBERNETES_SCAN_TYPE,
    deps
  );
  const base = {
    ...resolved.gateway,
    connectionId: resolved.connection.id,
    clusterName: resolved.connection.name
  };

  if (resolved.connection.method === KubernetesConnectionMethod.GatewayServiceAccount) {
    return {
      ...base,
      method: KubernetesConnectionMethod.GatewayServiceAccount,
      targetHost: KUBERNETES_IN_CLUSTER_API_HOST,
      targetPort: KUBERNETES_DEFAULT_API_PORT,
      auth: { authMethod: KubernetesScanAuthMethod.Gateway }
    };
  }

  const credentials = resolved.credentials as TKubernetesServiceAccountTokenCredentials;
  const target = getKubernetesClusterTarget(credentials.url);
  const [targetHost] = await verifyHostInputValidity({ host: target.host, isGateway: true, isDynamicSecret: false });
  return {
    ...base,
    method: KubernetesConnectionMethod.ServiceAccountToken,
    targetHost,
    targetPort: target.port,
    auth: {
      authMethod: KubernetesScanAuthMethod.Token,
      token: credentials.token,
      insecure: credentials.sslRejectUnauthorized === false,
      ...(credentials.sslCertificate && { caCertificate: credentials.sslCertificate })
    }
  };
};

export const describeKubernetesScanFailure = (
  failure: TKubernetesCertificateScanRpcFailure,
  cluster: Pick<TResolvedCluster, "gatewayName" | "method">
): string => {
  const usesGatewayServiceAccount = cluster.method === KubernetesConnectionMethod.GatewayServiceAccount;
  if (failure.status === HttpStatusCode.NotFound) {
    return `Gateway '${cluster.gatewayName}' is too old for certificate scanning. Update it to the latest version.`;
  }
  if (failure.status === HttpStatusCode.PayloadTooLarge) {
    return "The scan found more certificate data than one scan can return. List fewer namespaces on the job.";
  }
  if (failure.status === HttpStatusCode.ServiceUnavailable) {
    return `Gateway '${cluster.gatewayName}' is busy with other certificate scans. Try again later.`;
  }
  if (failure.status === HttpStatusCode.GatewayTimeout) {
    return "The scan did not finish in time";
  }
  switch (failure.kind) {
    case KubernetesScanFailureKind.NotInCluster:
      return `Gateway '${cluster.gatewayName}' is not running inside a Kubernetes cluster, so it has no service account to scan with. Select a gateway that is deployed in the cluster on the connection.`;
    case KubernetesScanFailureKind.ServiceAccount:
      return `Gateway '${cluster.gatewayName}' runs in a Kubernetes cluster but can't read its service account token or CA certificate. Check that automountServiceAccountToken isn't turned off for its pod or service account.`;
    case KubernetesScanFailureKind.ClusterIdentity:
      return "The service account can't read the kube-system namespace, which identifies the cluster. Grant it get on that namespace.";
    case KubernetesScanFailureKind.Auth:
      return usesGatewayServiceAccount
        ? `The cluster rejected the service account token of gateway '${cluster.gatewayName}'. Restart the gateway so it reads a fresh token.`
        : "The cluster rejected the connection's service account token. Update the token on the connection.";
    case KubernetesScanFailureKind.Transport:
      return usesGatewayServiceAccount
        ? `Gateway '${cluster.gatewayName}' could not reach its cluster's API server`
        : `Gateway '${cluster.gatewayName}' could not reach the cluster's API server. Check the cluster URL and CA certificate on the connection.`;
    default:
      return `Gateway '${cluster.gatewayName}' could not scan the cluster`;
  }
};

const runKubernetesCertificateScan = (
  cluster: TResolvedCluster,
  namespaces: string[],
  deps: THostScanDeps
): Promise<TKubernetesCertificateScanResponse> =>
  runGatewayScan<TKubernetesCertificateScanRpcFailure, TKubernetesCertificateScanResponse>(
    cluster,
    {
      protocol: GatewayProxyProtocol.Discovery,
      call: (port) =>
        callKubernetesCertificateScan({
          port,
          request: { ...cluster.auth, namespaces, maxSecrets: MAX_KUBERNETES_SCAN_SECRETS }
        }),
      describeFailure: (failure) => describeKubernetesScanFailure(failure, cluster),
      schema: KubernetesCertificateScanResponseSchema,
      logLabel: "Kubernetes certificate scan"
    },
    deps
  );

export const kubernetesSecretPath = (namespace: string, name: string) => `${namespace}/${name}`;

// The gateway or pool is deliberately left out: the cluster ID is unique on its own, and a redeployed gateway
// gets a new ID.
export const computeKubernetesSecretFingerprint = (clusterId: string, namespace: string, name: string) =>
  computeLocationFingerprint(PkiInstallationLocationType.KubernetesSecret, {
    hostIdentifier: clusterId,
    filePath: kubernetesSecretPath(namespace, name)
  });

export const buildKubernetesInstallationName = ({
  clusterName,
  namespace,
  secretName
}: Pick<TPkiInstallationLocationDetails, "clusterName" | "namespace" | "secretName">) =>
  truncateString(`${clusterName}:${kubernetesSecretPath(namespace ?? "", secretName ?? "")}`, DB_SHORT_VARCHAR_LIMIT);

// A scan built the stored name if rebuilding it from the stored cluster label gives the same text, so it follows the
// connection's current name. Any other name was set by a user and is kept.
export const isGeneratedKubernetesInstallationName = (
  stored: { name: string | null; locationDetails: TPkiInstallationLocationDetails | null },
  namespace: string,
  secretName: string
) =>
  stored.name === null ||
  (Boolean(stored.locationDetails?.clusterName) &&
    stored.name ===
      buildKubernetesInstallationName({ clusterName: stored.locationDetails?.clusterName, namespace, secretName }));

const buildSecretLocationDetails = (
  cluster: TScannedCluster,
  secret: TKubernetesSecretScan
): TPkiInstallationLocationDetails => ({
  clusterId: cluster.clusterId,
  clusterName: cluster.clusterName,
  namespace: secret.namespace,
  secretName: secret.name,
  connectionId: cluster.connectionId,
  gatewayName: cluster.gatewayName
});

// The chains a secret's import reads, leaf first. A TLS secret's certificate is the one its key belongs to, so a CA
// certificate is imported like any other.
export const selectKubernetesSecretChains = (secret: TKubernetesSecretScan, pool: Buffer[]) =>
  secret.status === HostCertificateFileStatus.Ok ? resolveStoreChains(secret, pool, true) : [];

export const writeKubernetesSecret = async (
  cluster: TScannedCluster,
  secret: TKubernetesSecretScan,
  chains: Buffer[][],
  ctx: TWriteContext,
  deps: THostScanDeps
): Promise<{ installationId?: string; certificateIds: string[] }> => {
  if (chains.length === 0) return { certificateIds: [] };

  const certificateIds = [
    ...new Set(
      await importCertificateChains(
        chains,
        {
          clusterId: cluster.clusterId,
          clusterName: cluster.clusterName,
          namespace: secret.namespace,
          secretName: secret.name
        },
        ctx,
        deps
      )
    )
  ];
  if (certificateIds.length === 0) return { certificateIds: [] };

  const locationDetails = buildSecretLocationDetails(cluster, secret);
  const installationId = await upsertInstallationWithLinks(
    {
      fingerprint: computeKubernetesSecretFingerprint(cluster.clusterId, secret.namespace, secret.name),
      locationType: PkiInstallationLocationType.KubernetesSecret,
      locationDetails,
      name: buildKubernetesInstallationName(locationDetails),
      isGeneratedName: (stored) => isGeneratedKubernetesInstallationName(stored, secret.namespace, secret.name),
      installationType: PkiInstallationType.Container,
      certificateIds,
      refreshOnly: false,
      // Only when every certificate imported: after a failed import the old links are all that is known.
      replaceCertificateLinks: certificateIds.length === chains.length,
      linksAccumulate: false
    },
    ctx,
    deps
  );
  return { installationId, certificateIds };
};

const isScopeComplete = (response: TKubernetesCertificateScanResponse, namespace: string) =>
  response.scopes.some(
    (scope) =>
      scope.status === KubernetesScanScopeStatus.Ok &&
      (scope.namespace === ALL_NAMESPACES || scope.namespace === namespace)
  );

// A listed secret keeps its entry unless the listing shows it holds no certificate any more.
const KEPT_SECRET_STATUSES: readonly HostCertificateFileStatus[] = [
  HostCertificateFileStatus.Ok,
  HostCertificateFileStatus.ParseError,
  HostCertificateFileStatus.ReadFailed
];

export const selectKubernetesSecretsToRemove = (
  existing: { id: string; namespace: string | null; secretName: string | null }[],
  response: TKubernetesCertificateScanResponse
): string[] => {
  // A scan that stopped early removes nothing, even from namespaces it reports as listed completely.
  if (response.truncatedReason) return [];
  const kept = new Set(
    (response.secrets ?? [])
      .filter((secret) => KEPT_SECRET_STATUSES.includes(secret.status))
      .map((secret) => kubernetesSecretPath(secret.namespace, secret.name))
  );
  return existing
    .filter(
      ({ namespace, secretName }) =>
        Boolean(namespace && secretName) &&
        isScopeComplete(response, namespace as string) &&
        !kept.has(kubernetesSecretPath(namespace as string, secretName as string))
    )
    .map(({ id }) => id);
};

type TRemovedInstallation = { id: string; name?: string | null };

type TDiscoveryJobScope = Pick<TPkiDiscoveryConfigs, "isActive" | "targetConfig"> | undefined;

// The job can be paused, edited or deleted while the gateway lists the cluster, so a scan writes and removes only what
// the job scans when it gets there. Returns the namespaces the job scans through the connection now (empty for every
// namespace), or null when it scans nothing there: the job is gone or paused, or no longer lists the connection.
export const namespacesStillScanned = (job: TDiscoveryJobScope, connectionId: string): string[] | null => {
  if (!job?.isActive) return null;
  const target = KubernetesTargetConfigSchema.safeParse(job.targetConfig);
  if (!target.success || !target.data.connectionIds.includes(connectionId)) return null;
  return target.data.namespaces;
};

export const limitToNamespaces = (
  response: TKubernetesCertificateScanResponse,
  namespaces: string[]
): TKubernetesCertificateScanResponse => {
  if (namespaces.length === 0) return response;
  const everyNamespace = response.scopes.find((scope) => scope.namespace === ALL_NAMESPACES);
  return {
    ...response,
    // A listing of every namespace covers each namespace the job now names.
    scopes: everyNamespace
      ? namespaces.map((namespace) => ({ ...everyNamespace, namespace }))
      : response.scopes.filter((scope) => namespaces.includes(scope.namespace)),
    secrets: (response.secrets ?? []).filter((secret) => namespaces.includes(secret.namespace))
  };
};

export const selectStillScannedByJob = (
  job: TDiscoveryJobScope,
  connectionId: string,
  installations: { id: string; namespace: string | null }[]
): string[] => {
  const namespaces = namespacesStillScanned(job, connectionId);
  if (!namespaces) return [];
  return installations
    .filter(({ namespace }) => namespaces.length === 0 || (namespace !== null && namespaces.includes(namespace)))
    .map(({ id }) => id);
};

export const removeMissingKubernetesSecrets = async (
  scan: { projectId: string; discoveryId: string; connectionId: string; clusterId: string },
  response: TKubernetesCertificateScanResponse,
  scanTime: Date,
  deps: Pick<THostScanDeps, "pkiCertificateInstallationDAL" | "pkiDiscoveryConfigDAL">,
  onRemoved: (removed: TRemovedInstallation[]) => Promise<void>
): Promise<number> => {
  if (response.truncatedReason || !response.scopes.some((scope) => scope.status === KubernetesScanScopeStatus.Ok)) {
    return 0;
  }
  const existing = await deps.pkiCertificateInstallationDAL.findKubernetesSecretsByCluster(
    scan.projectId,
    scan.clusterId,
    deps.pkiCertificateInstallationDAL.primaryNode()
  );
  const idsToRemove = selectKubernetesSecretsToRemove(existing, response);
  if (idsToRemove.length === 0) return 0;
  const namespaceById = new Map(existing.map(({ id, namespace }) => [id, namespace]));
  // Another scan of the same cluster can finish first. An installation it saw after this scan started is newer than
  // this listing, so the check runs in the delete itself, against the row as it is then. The job is read in the same
  // transaction, under a lock that makes an edit or delete of the job wait for the batch.
  const removed = await deps.pkiCertificateInstallationDAL.deleteByIds(scan.projectId, idsToRemove, {
    lastSeenBefore: scanTime,
    removableInBatch: async (batchIds, tx) =>
      selectStillScannedByJob(
        await deps.pkiDiscoveryConfigDAL.findByIdForShare(scan.discoveryId, tx),
        scan.connectionId,
        batchIds.map((id) => ({ id, namespace: namespaceById.get(id) ?? null }))
      ),
    onBatchDeleted: async (batch) => {
      if (batch.length > 0) await onRemoved(batch);
    }
  });
  return removed.length;
};

// The installation is already gone when this runs, so a failure to record it is logged rather than failing the scan.
export const recordRemovedInstallations = async (
  run: Pick<THostScanRun<TKubernetesTargetConfig>, "discoveryId" | "discoveryName" | "projectId">,
  removed: TRemovedInstallation[],
  deps: Pick<THostScanDeps, "auditLogService">
) => {
  for (const installation of removed) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await deps.auditLogService.createAuditLog({
        projectId: run.projectId,
        actor: { type: ActorType.PLATFORM, metadata: {} },
        event: {
          type: EventType.DELETE_PKI_INSTALLATION,
          metadata: {
            installationId: installation.id,
            name: installation.name ?? null,
            discoveryJobId: run.discoveryId,
            discoveryJobName: run.discoveryName
          }
        }
      });
    } catch (error) {
      logger.error(
        error,
        `Failed to record a Kubernetes installation the scan removed [discoveryId=${run.discoveryId}] [installationId=${installation.id}]`
      );
    }
  }
};

// An empty list scans every namespace, so moving to one, or adding a namespace, lets a scan read more of the cluster.
export const widensKubernetesNamespaces = (previous: string[], next: string[]) =>
  previous.length > 0 && (next.length === 0 || next.some((namespace) => !previous.includes(namespace)));

// The gateway reports exactly the namespaces it was asked for, or one scope for every namespace when the job lists
// none. A response that names others is refused before anything is written, because removal trusts its scopes.
export const isWithinRequestedNamespaces = (response: TKubernetesCertificateScanResponse, namespaces: string[]) => {
  const requested = new Set(namespaces.length > 0 ? namespaces : [ALL_NAMESPACES]);
  const scopesMatch =
    response.scopes.length === requested.size && response.scopes.every((scope) => requested.has(scope.namespace));
  const secretsMatch =
    namespaces.length === 0 || (response.secrets ?? []).every((secret) => requested.has(secret.namespace));
  return scopesMatch && secretsMatch;
};

const listItems = (items: string[]) => {
  const listed = items.slice(0, MAX_LISTED_ITEMS).join(", ");
  const more = items.length - MAX_LISTED_ITEMS;
  return more > 0 ? `${listed} and ${more} more` : listed;
};

const SCAN_LIMIT = MAX_KUBERNETES_SCAN_SECRETS.toLocaleString("en-US");

// Messages come without the cluster's name, so a caller can use one as the cluster's failure or prefix it.
export const summarizeKubernetesScanIssues = (response: TKubernetesCertificateScanResponse): string[] => {
  const issues: string[] = [];
  const scopesWith = (status: KubernetesScanScopeStatus) =>
    response.scopes.filter((scope) => scope.status === status).map((scope) => scope.namespace);

  const forbidden = scopesWith(KubernetesScanScopeStatus.Forbidden);
  if (forbidden.includes(ALL_NAMESPACES)) {
    issues.push(
      "The service account can't list secrets across the cluster. Grant it list on secrets in every namespace, or list the namespaces it can read on the job."
    );
  } else if (forbidden.length > 0) {
    issues.push(`The service account can't list secrets in these namespaces: ${listItems(forbidden)}`);
  }

  const failed = scopesWith(KubernetesScanScopeStatus.Failed);
  if (failed.includes(ALL_NAMESPACES)) {
    issues.push("The cluster's secrets could not be listed");
  } else if (failed.length > 0) {
    issues.push(`The secrets in these namespaces could not be listed: ${listItems(failed)}`);
  }

  const unreadable = (response.secrets ?? [])
    .filter(
      (secret) =>
        secret.status !== HostCertificateFileStatus.Ok && secret.status !== HostCertificateFileStatus.NoCertificates
    )
    .map((secret) => kubernetesSecretPath(secret.namespace, secret.name));
  if (unreadable.length > 0) {
    issues.push(`The certificate in these secrets could not be read: ${listItems(unreadable)}`);
  }

  if (response.truncatedReason === HostScanTruncationReason.MaxFiles) {
    issues.push(
      `The scan stopped after ${SCAN_LIMIT} secrets, so some were not checked. List namespaces on the job to scan the cluster in smaller parts.`
    );
  } else if (response.truncatedReason === HostScanTruncationReason.ResponseSize) {
    issues.push(
      "The scan found more certificate data than one scan can return, so some secrets were not checked. List namespaces on the job to scan the cluster in smaller parts."
    );
  } else if (response.truncatedReason === HostScanTruncationReason.TimeLimit) {
    issues.push("The scan ran out of time, so some secrets were not checked");
  } else if (response.truncatedReason === HostScanTruncationReason.Incomplete) {
    const partial = scopesWith(KubernetesScanScopeStatus.Partial);
    if (partial.includes(ALL_NAMESPACES)) {
      issues.push("The listing of the cluster's secrets failed partway, so some secrets were not checked");
    } else if (partial.length > 0) {
      issues.push(
        `The listing of the secrets in these namespaces failed partway, so some secrets were not checked: ${listItems(partial)}`
      );
    } else {
      issues.push("The scan stopped early, so some secrets were not checked");
    }
  } else if (response.truncatedReason) {
    issues.push("The scan stopped early, so some secrets were not checked");
  }
  return issues;
};

const LISTED_SCOPE_STATUSES: readonly KubernetesScanScopeStatus[] = [
  KubernetesScanScopeStatus.Ok,
  KubernetesScanScopeStatus.Partial
];

const scanKubernetesConnection = async (
  connection: TAppConnectionRow | undefined,
  label: string,
  run: THostScanRun<TKubernetesTargetConfig>,
  deps: THostScanDeps
): Promise<THostScanOutcome> => {
  const issues: string[] = [];
  try {
    const cluster = await resolveKubernetesCluster(connection, run.orgId, deps);
    const listing = await withConnectionScanSlot(cluster.connectionId, AppConnection.Kubernetes, deps, () =>
      runKubernetesCertificateScan(cluster, run.targetConfig.namespaces, deps)
    );
    if (!isWithinRequestedNamespaces(listing, run.targetConfig.namespaces)) {
      return {
        issues,
        failure: {
          label,
          message: "The gateway returned results for namespaces the job does not scan, so Infisical ignored the scan."
        }
      };
    }
    // Every cluster in the run waits its turn to write, so the job is read again once this cluster's turn comes. It
    // can be paused, edited or deleted while the gateway lists the cluster, and only what it still scans is written.
    return await run.writeLimit(async () => {
      const readNamespacesStillScanned = async () =>
        namespacesStillScanned(
          await deps.pkiDiscoveryConfigDAL.findById(run.discoveryId, deps.pkiCertificateInstallationDAL.primaryNode()),
          cluster.connectionId
        );
      const namespaces = await readNamespacesStillScanned();
      const response = namespaces ? limitToNamespaces(listing, namespaces) : null;
      if (!response || response.scopes.length === 0) {
        return {
          issues,
          failure: {
            label,
            message: "The job changed while this cluster was being scanned, so Infisical ignored the results."
          }
        };
      }
      const scanIssues = summarizeKubernetesScanIssues(response);

      if (!response.scopes.some((scope) => LISTED_SCOPE_STATUSES.includes(scope.status))) {
        return { issues, failure: { label, message: scanIssues[0] ?? "The cluster's secrets could not be listed" } };
      }
      issues.push(...scanIssues.map((issue) => `${cluster.clusterName}: ${issue}`));

      const scannedCluster: TScannedCluster = { ...cluster, clusterId: response.cluster.id };
      const secrets = response.secrets ?? [];
      const pool = (response.pool ?? []).map((der) => Buffer.from(der, "base64"));
      const chainBudget = createChainBudget(MAX_KUBERNETES_EXPANDED_CHAIN_BYTES);

      for (const [index, secret] of secrets.entries()) {
        // Read again before each secret, so an edit to the job stops the writes it no longer covers.
        // eslint-disable-next-line no-await-in-loop
        const namespacesNow = await readNamespacesStillScanned();
        if (!namespacesNow) {
          issues.push(
            `${cluster.clusterName}: The job changed while this cluster's results were being saved, so the rest were ignored.`
          );
          return { issues };
        }
        if (namespacesNow.length > 0 && !namespacesNow.includes(secret.namespace)) continue;
        const chains = selectKubernetesSecretChains(secret, pool);
        // Secrets past the budget are still in the response, so removal treats them as present and keeps their installations.
        if (!chainBudget.charge(chains)) {
          issues.push(
            `${cluster.clusterName}: The certificate chains in this cluster add up to more than one scan can import, so ${(secrets.length - index).toLocaleString("en-US")} secrets were not checked. List namespaces on the job to scan the cluster in smaller parts.`
          );
          break;
        }
        try {
          // eslint-disable-next-line no-await-in-loop
          const result = await writeKubernetesSecret(scannedCluster, secret, chains, run.ctx, deps);
          chainBudget.markRead(chains);
          if (result.installationId) run.installationIds.add(result.installationId);
          result.certificateIds.forEach((id) => run.certificateIds.add(id));
        } catch (error) {
          const message = toHostScanErrorMessage(
            error,
            `Kubernetes discovery secret import failed [discoveryId=${run.discoveryId}] [clusterId=${scannedCluster.clusterId}] [namespace=${secret.namespace}] [secret=${secret.name}]`
          );
          issues.push(`${cluster.clusterName} (${kubernetesSecretPath(secret.namespace, secret.name)}): ${message}`);
        }
      }

      try {
        const removedCount = await removeMissingKubernetesSecrets(
          {
            projectId: run.projectId,
            discoveryId: run.discoveryId,
            connectionId: scannedCluster.connectionId,
            clusterId: scannedCluster.clusterId
          },
          response,
          run.ctx.scanTime,
          deps,
          async (removed) => {
            removed.forEach(({ id }) => run.removedInstallationIds.add(id));
            await recordRemovedInstallations(run, removed, deps);
          }
        );
        if (removedCount > 0) {
          logger.info(
            `Kubernetes discovery removed secrets that no longer hold a certificate [discoveryId=${run.discoveryId}] [clusterId=${scannedCluster.clusterId}] [removed=${removedCount}]`
          );
        }
      } catch (error) {
        const message = toHostScanErrorMessage(
          error,
          `Kubernetes discovery cleanup failed [discoveryId=${run.discoveryId}] [clusterId=${scannedCluster.clusterId}]`
        );
        issues.push(`${cluster.clusterName}: Secrets that were deleted could not be removed from the list. ${message}`);
      }
      return { issues };
    });
  } catch (error) {
    const message = toHostScanErrorMessage(
      error,
      `Kubernetes discovery cluster failed [discoveryId=${run.discoveryId}] [connection=${label}]`
    );
    return { issues, failure: { label, message } };
  }
};

export const KUBERNETES_SCAN: THostScanDefinition<TKubernetesTargetConfig> = {
  ...KUBERNETES_SCAN_TYPE,
  schema: KubernetesTargetConfigSchema,
  hostConcurrency: KUBERNETES_CLUSTER_CONCURRENCY,
  scanConnection: scanKubernetesConnection
};
