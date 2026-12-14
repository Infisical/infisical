import { HttpStatusCode } from "axios";

import { KubernetesConnectionMethod } from "@app/domains/platform/app-connections/ce/module";
import { KubernetesScanFailureKind } from "@app/lib/gateway-v2/kubernetes-certificate-scan-rpc";

import {
  buildKubernetesInstallationName,
  computeKubernetesSecretFingerprint,
  describeKubernetesScanFailure,
  isGeneratedKubernetesInstallationName,
  isWithinRequestedNamespaces,
  KubernetesCertificateScanResponseSchema,
  limitToNamespaces,
  MAX_KUBERNETES_SCAN_SECRETS,
  namespacesStillScanned,
  recordRemovedInstallations,
  removeMissingKubernetesSecrets,
  selectKubernetesSecretChains,
  selectKubernetesSecretsToRemove,
  selectStillScannedByJob,
  summarizeKubernetesScanIssues,
  TKubernetesCertificateScanResponse,
  widensKubernetesNamespaces
} from "./pki-discovery-kubernetes-scan-fns";
import { DiscoveryTargetConfigInputSchema, KubernetesTargetConfigSchema } from "./pki-discovery-schemas";
import {
  HostCertificateChainKind,
  HostCertificateFileStatus,
  HostScanTruncationReason,
  KubernetesScanScopeStatus
} from "./pki-discovery-types";

vi.mock("@app/lib/logger", () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));

const CLUSTER_ID = "0b0f1c0e-6f1c-4f6e-9d53-2f3a1c9f7a11";
const CONNECTION_ID = "5d1e3f0a-2b4c-4d6e-8f10-2a3b4c5d6e7f";
const OTHER_CONNECTION_ID = "9a8b7c6d-5e4f-4a3b-9c1d-0e1f2a3b4c5d";
const ALL_NAMESPACES = "";

const response = (
  overrides: Partial<TKubernetesCertificateScanResponse> & Pick<TKubernetesCertificateScanResponse, "scopes">
): TKubernetesCertificateScanResponse => ({ cluster: { id: CLUSTER_ID }, pool: [], secrets: [], ...overrides });

const secret = (namespace: string, name: string, status = HostCertificateFileStatus.Ok) => ({
  namespace,
  name,
  status,
  chains: status === HostCertificateFileStatus.Ok ? [{ kind: HostCertificateChainKind.Leaf, indexes: [0] }] : []
});

const installation = (id: string, namespace: string | null, secretName: string | null) => ({
  id,
  namespace,
  secretName
});

describe("KubernetesTargetConfigSchema", () => {
  const connectionId = "4b6f2c1e-8a5d-4c3b-9e7f-1a2b3c4d5e6f";

  test("scans every namespace unless namespaces are listed", () => {
    expect(KubernetesTargetConfigSchema.parse({ connectionIds: [connectionId] }).namespaces).toEqual([]);
    expect(
      KubernetesTargetConfigSchema.parse({ connectionIds: [connectionId], namespaces: [" ingress-nginx "] }).namespaces
    ).toEqual(["ingress-nginx"]);
  });

  test("rejects names that are not namespaces, duplicates and other job types' fields", () => {
    const parse = (extra: Record<string, unknown>) =>
      KubernetesTargetConfigSchema.safeParse({ connectionIds: [connectionId], ...extra }).success;
    expect(parse({ namespaces: ["Prod"] })).toBe(false);
    expect(parse({ namespaces: ["prod/secrets"] })).toBe(false);
    expect(parse({ namespaces: ["-prod"] })).toBe(false);
    expect(parse({ namespaces: ["a".repeat(64)] })).toBe(false);
    expect(parse({ namespaces: ["prod", "prod"] })).toBe(false);
    expect(parse({ searchFolderPaths: ["/etc/ssl"] })).toBe(false);
    expect(KubernetesTargetConfigSchema.safeParse({ connectionIds: [connectionId, connectionId] }).success).toBe(false);
    expect(KubernetesTargetConfigSchema.safeParse({ connectionIds: [] }).success).toBe(false);
  });

  test("the shared router schema accepts namespaces without defaulting them onto other job types", () => {
    expect(DiscoveryTargetConfigInputSchema.parse({ connectionIds: [connectionId], namespaces: ["prod"] })).toEqual({
      connectionIds: [connectionId],
      namespaces: ["prod"]
    });
    expect(DiscoveryTargetConfigInputSchema.parse({ domains: ["example.com"] })).not.toHaveProperty("namespaces");
  });
});

describe("KubernetesCertificateScanResponseSchema pool", () => {
  test("refuses a pool larger than any response could reference", () => {
    const base = { cluster: { id: CLUSTER_ID }, scopes: [{ namespace: ALL_NAMESPACES, status: "ok" }] };
    expect(KubernetesCertificateScanResponseSchema.safeParse({ ...base, pool: ["AA=="] }).success).toBe(true);
    expect(
      KubernetesCertificateScanResponseSchema.safeParse({ ...base, pool: Array.from({ length: 500_001 }, () => "") })
        .success
    ).toBe(false);
  });
});

describe("KubernetesCertificateScanResponseSchema", () => {
  const valid = {
    cluster: { id: CLUSTER_ID },
    pool: ["MA=="],
    secrets: [secret("prod", "web-tls")],
    scopes: [{ namespace: ALL_NAMESPACES, status: KubernetesScanScopeStatus.Ok }]
  };

  test("accepts a complete scan and a scan with null lists", () => {
    expect(KubernetesCertificateScanResponseSchema.safeParse(valid).success).toBe(true);
    const parsed = KubernetesCertificateScanResponseSchema.parse({ ...valid, pool: null, secrets: null });
    expect(parsed.secrets ?? []).toHaveLength(0);
  });

  test("treats a scope status it does not know as failed, so nothing is removed because of it", () => {
    const parsed = KubernetesCertificateScanResponseSchema.parse({
      ...valid,
      scopes: [{ namespace: ALL_NAMESPACES, status: "someNewStatus" }]
    });
    expect(parsed.scopes[0].status).toBe(KubernetesScanScopeStatus.Failed);
  });

  test("treats a secret status it does not know as unreadable", () => {
    const parsed = KubernetesCertificateScanResponseSchema.parse({
      ...valid,
      secrets: [{ ...secret("prod", "web-tls"), status: "someNewStatus" }]
    });
    expect(parsed.secrets?.[0].status).toBe(HostCertificateFileStatus.ReadFailed);
  });

  test("rejects a scan without a usable cluster ID or without scopes", () => {
    expect(KubernetesCertificateScanResponseSchema.safeParse({ ...valid, cluster: { id: "" } }).success).toBe(false);
    expect(
      KubernetesCertificateScanResponseSchema.safeParse({ ...valid, cluster: { id: "prod cluster/1" } }).success
    ).toBe(false);
    expect(KubernetesCertificateScanResponseSchema.safeParse({ ...valid, scopes: [] }).success).toBe(false);
  });

  test("rejects a chain that repeats a certificate or more secrets than one scan requests", () => {
    const withIndexes = (indexes: number[]) => ({
      ...valid,
      secrets: [{ ...secret("prod", "web-tls"), chains: [{ kind: HostCertificateChainKind.Leaf, indexes }] }]
    });
    expect(KubernetesCertificateScanResponseSchema.safeParse(withIndexes([0, 0])).success).toBe(false);
    expect(
      KubernetesCertificateScanResponseSchema.safeParse({
        ...valid,
        secrets: Array.from({ length: MAX_KUBERNETES_SCAN_SECRETS + 1 }, (_, i) => secret("prod", `tls-${i}`))
      }).success
    ).toBe(false);
  });
});

describe("computeKubernetesSecretFingerprint", () => {
  test("depends only on the cluster, namespace and secret name", () => {
    const fingerprint = computeKubernetesSecretFingerprint(CLUSTER_ID, "prod", "web-tls");
    expect(computeKubernetesSecretFingerprint(CLUSTER_ID, "prod", "web-tls")).toBe(fingerprint);
    expect(computeKubernetesSecretFingerprint(CLUSTER_ID, "staging", "web-tls")).not.toBe(fingerprint);
    expect(computeKubernetesSecretFingerprint(CLUSTER_ID, "prod", "api-tls")).not.toBe(fingerprint);
    expect(computeKubernetesSecretFingerprint("7d3c2b1a-0f9e-4d8c-b7a6-5e4d3c2b1a09", "prod", "web-tls")).not.toBe(
      fingerprint
    );
  });
});

describe("selectKubernetesSecretChains", () => {
  const pool = [Buffer.from("leaf"), Buffer.from("issuer")];
  const withChains = (
    status: HostCertificateFileStatus,
    ...chains: { kind: HostCertificateChainKind; indexes: number[] }[]
  ) => ({
    ...secret("prod", "web-tls", status),
    chains
  });

  test("returns the chains the import reads, including a CA certificate's", () => {
    const leaf = { kind: HostCertificateChainKind.Leaf, indexes: [0, 1] };
    const ca = { kind: HostCertificateChainKind.Ca, indexes: [1] };
    expect(selectKubernetesSecretChains(withChains(HostCertificateFileStatus.Ok, leaf, ca), pool)).toEqual([
      [pool[0], pool[1]],
      [pool[1]]
    ]);
  });

  test("returns nothing for a secret that failed, even when it carries chains, and drops a chain outside the pool", () => {
    const leaf = { kind: HostCertificateChainKind.Leaf, indexes: [0, 1] };
    expect(selectKubernetesSecretChains(withChains(HostCertificateFileStatus.ReadFailed, leaf), pool)).toEqual([]);
    expect(selectKubernetesSecretChains(withChains(HostCertificateFileStatus.ParseError, leaf), pool)).toEqual([]);
    const outside = { kind: HostCertificateChainKind.Leaf, indexes: [0, 7] };
    expect(selectKubernetesSecretChains(withChains(HostCertificateFileStatus.Ok, outside), pool)).toEqual([]);
  });
});

describe("selectKubernetesSecretsToRemove", () => {
  const existing = [
    installation("kept", "prod", "web-tls"),
    installation("deleted", "prod", "old-tls"),
    installation("other-namespace", "staging", "web-tls")
  ];

  test("removes secrets missing from a complete listing of the whole cluster", () => {
    const scan = response({
      scopes: [{ namespace: ALL_NAMESPACES, status: KubernetesScanScopeStatus.Ok }],
      secrets: [secret("prod", "web-tls")]
    });
    expect(selectKubernetesSecretsToRemove(existing, scan)).toEqual(["deleted", "other-namespace"]);
  });

  test("only removes from namespaces that listed completely", () => {
    const scan = response({
      scopes: [
        { namespace: "prod", status: KubernetesScanScopeStatus.Ok },
        { namespace: "staging", status: KubernetesScanScopeStatus.Forbidden }
      ],
      secrets: [secret("prod", "web-tls")]
    });
    expect(selectKubernetesSecretsToRemove(existing, scan)).toEqual(["deleted"]);
  });

  test.each([
    KubernetesScanScopeStatus.Partial,
    KubernetesScanScopeStatus.Forbidden,
    KubernetesScanScopeStatus.Failed,
    KubernetesScanScopeStatus.Skipped
  ])("removes nothing when the listing is %s", (status) => {
    const scan = response({ scopes: [{ namespace: ALL_NAMESPACES, status }], secrets: [] });
    expect(selectKubernetesSecretsToRemove(existing, scan)).toEqual([]);
  });

  test("keeps a secret that is listed but could not be read, and removes one that no longer holds a certificate", () => {
    const scan = response({
      scopes: [{ namespace: "prod", status: KubernetesScanScopeStatus.Ok }],
      secrets: [
        secret("prod", "web-tls", HostCertificateFileStatus.ParseError),
        secret("prod", "old-tls", HostCertificateFileStatus.NoCertificates)
      ]
    });
    expect(selectKubernetesSecretsToRemove(existing, scan)).toEqual(["deleted"]);
  });

  test("ignores entries without a namespace or secret name", () => {
    const scan = response({ scopes: [{ namespace: ALL_NAMESPACES, status: KubernetesScanScopeStatus.Ok }] });
    expect(
      selectKubernetesSecretsToRemove([installation("a", null, "web-tls"), installation("b", "prod", null)], scan)
    ).toEqual([]);
  });

  test("removes nothing after a scan that stopped early, even from namespaces it listed completely", () => {
    const scan = response({
      scopes: [{ namespace: "prod", status: KubernetesScanScopeStatus.Ok }],
      secrets: [secret("prod", "web-tls")],
      truncatedReason: HostScanTruncationReason.MaxFiles
    });
    expect(selectKubernetesSecretsToRemove(existing, scan)).toEqual([]);
  });
});

describe("namespacesStillScanned", () => {
  test("returns the namespaces the job scans through the connection now", () => {
    const job = { isActive: true, targetConfig: { connectionIds: [CONNECTION_ID], namespaces: ["prod"] } };
    expect(namespacesStillScanned(job, CONNECTION_ID)).toEqual(["prod"]);
  });

  test("returns null once the job is gone, paused, or no longer scans the connection", () => {
    const targetConfig = { connectionIds: [CONNECTION_ID], namespaces: [] };
    expect(namespacesStillScanned(undefined, CONNECTION_ID)).toBeNull();
    expect(namespacesStillScanned({ isActive: false, targetConfig }, CONNECTION_ID)).toBeNull();
    expect(namespacesStillScanned({ isActive: true, targetConfig }, OTHER_CONNECTION_ID)).toBeNull();
  });
});

describe("limitToNamespaces", () => {
  test("drops the scopes and secrets of namespaces the job no longer scans", () => {
    const scan = response({
      scopes: [
        { namespace: "dev", status: KubernetesScanScopeStatus.Ok },
        { namespace: "prod", status: KubernetesScanScopeStatus.Forbidden }
      ],
      secrets: [secret("dev", "api-tls"), secret("prod", "db-tls")]
    });

    const limited = limitToNamespaces(scan, ["dev"]);
    expect(limited.scopes).toEqual([{ namespace: "dev", status: KubernetesScanScopeStatus.Ok }]);
    expect(limited.secrets?.map(({ name }) => name)).toEqual(["api-tls"]);
    expect(summarizeKubernetesScanIssues(limited).join(" ")).not.toContain("prod");
  });

  test("turns a listing of every namespace into one scope per namespace the job now names", () => {
    const scan = response({
      scopes: [{ namespace: ALL_NAMESPACES, status: KubernetesScanScopeStatus.Ok }],
      secrets: [secret("dev", "api-tls"), secret("prod", "db-tls")]
    });

    const limited = limitToNamespaces(scan, ["dev", "qa"]);
    expect(limited.scopes).toEqual([
      { namespace: "dev", status: KubernetesScanScopeStatus.Ok },
      { namespace: "qa", status: KubernetesScanScopeStatus.Ok }
    ]);
    expect(limited.secrets?.map(({ name }) => name)).toEqual(["api-tls"]);
    expect(selectKubernetesSecretsToRemove([installation("in-prod", "prod", "gone-tls")], limited)).toEqual([]);
  });

  test("keeps everything when the job scans every namespace", () => {
    const scan = response({
      scopes: [{ namespace: "dev", status: KubernetesScanScopeStatus.Ok }],
      secrets: [secret("dev", "api-tls")]
    });
    expect(limitToNamespaces(scan, [])).toBe(scan);
  });
});

describe("selectStillScannedByJob", () => {
  const job = (namespaces: string[], overrides: { isActive?: boolean; connectionIds?: string[] } = {}) => ({
    isActive: overrides.isActive ?? true,
    targetConfig: { connectionIds: overrides.connectionIds ?? [CONNECTION_ID], namespaces }
  });
  const installations = [
    { id: "in-prod", namespace: "prod" },
    { id: "in-staging", namespace: "staging" }
  ];

  test("keeps every installation while the job still scans the connection in every namespace", () => {
    expect(selectStillScannedByJob(job([]), CONNECTION_ID, installations)).toEqual(["in-prod", "in-staging"]);
  });

  test("keeps only installations in namespaces the job still scans", () => {
    expect(selectStillScannedByJob(job(["prod"]), CONNECTION_ID, installations)).toEqual(["in-prod"]);
  });

  test("keeps nothing once the job is deleted, paused, or no longer scans the connection", () => {
    expect(selectStillScannedByJob(undefined, CONNECTION_ID, installations)).toEqual([]);
    expect(selectStillScannedByJob(job([], { isActive: false }), CONNECTION_ID, installations)).toEqual([]);
    expect(
      selectStillScannedByJob(job([], { connectionIds: [OTHER_CONNECTION_ID] }), CONNECTION_ID, installations)
    ).toEqual([]);
    expect(selectStillScannedByJob({ isActive: true, targetConfig: {} }, CONNECTION_ID, installations)).toEqual([]);
  });
});

describe("removeMissingKubernetesSecrets", () => {
  const scanTime = new Date("2026-12-02T00:00:00Z");
  type TDeleteOptions = {
    lastSeenBefore?: Date;
    removableInBatch?: (batchIds: string[], tx: unknown) => Promise<string[]>;
    onBatchDeleted?: (rows: { id: string; name: string }[]) => Promise<void>;
  };
  const installationDAL = () => ({
    findKubernetesSecretsByCluster: vi.fn().mockResolvedValue([installation("deleted", "prod", "old-tls")]),
    deleteByIds: vi.fn(async (_projectId: string, ids: string[], options?: TDeleteOptions) => {
      const removable = options?.removableInBatch ? await options.removableInBatch(ids, "tx") : ids;
      const rows = removable.map((id) => ({ id, name: "prod/old-tls" }));
      await options?.onBatchDeleted?.(rows);
      return rows;
    }),
    primaryNode: vi.fn().mockReturnValue("primary")
  });
  const configDAL = (job: { isActive: boolean; targetConfig: unknown } | undefined) => ({
    findByIdForShare: vi.fn().mockResolvedValue(job)
  });
  const activeJob = { isActive: true, targetConfig: { connectionIds: [CONNECTION_ID], namespaces: [] } };
  const remove = (
    scan: TKubernetesCertificateScanResponse,
    dal: ReturnType<typeof installationDAL>,
    onRemoved = vi.fn().mockResolvedValue(undefined),
    jobs = configDAL(activeJob)
  ) =>
    removeMissingKubernetesSecrets(
      { projectId: "project-1", discoveryId: "discovery-1", connectionId: CONNECTION_ID, clusterId: CLUSTER_ID },
      scan,
      scanTime,
      { pkiCertificateInstallationDAL: dal, pkiDiscoveryConfigDAL: jobs } as unknown as Parameters<
        typeof removeMissingKubernetesSecrets
      >[3],
      onRemoved
    );

  test("deletes only installations that no other scan saw after this one started", async () => {
    const dal = installationDAL();
    const onRemoved = vi.fn().mockResolvedValue(undefined);
    const scan = response({ scopes: [{ namespace: "prod", status: KubernetesScanScopeStatus.Ok }] });

    await expect(remove(scan, dal, onRemoved)).resolves.toBe(1);
    const [projectId, ids, options] = dal.deleteByIds.mock.calls[0];
    expect([projectId, ids]).toEqual(["project-1", ["deleted"]]);
    expect(options?.lastSeenBefore).toBe(scanTime);
    expect(onRemoved).toHaveBeenCalledWith([{ id: "deleted", name: "prod/old-tls" }]);
  });

  test("rereads the job in each delete batch and removes nothing once it is gone", async () => {
    const dal = installationDAL();
    const jobs = configDAL(undefined);
    const onRemoved = vi.fn().mockResolvedValue(undefined);
    const scan = response({ scopes: [{ namespace: "prod", status: KubernetesScanScopeStatus.Ok }] });

    await expect(remove(scan, dal, onRemoved, jobs)).resolves.toBe(0);
    expect(jobs.findByIdForShare).toHaveBeenCalledWith("discovery-1", "tx");
    expect(onRemoved).not.toHaveBeenCalled();
  });

  test("reports each batch that committed before a later batch fails", async () => {
    const dal = installationDAL();
    dal.deleteByIds.mockImplementationOnce(async (_projectId, _ids, options) => {
      await options?.onBatchDeleted?.([{ id: "deleted", name: "prod/old-tls" }]);
      throw new Error("connection lost");
    });
    const onRemoved = vi.fn().mockResolvedValue(undefined);
    const scan = response({ scopes: [{ namespace: "prod", status: KubernetesScanScopeStatus.Ok }] });

    await expect(remove(scan, dal, onRemoved)).rejects.toThrow("connection lost");
    expect(onRemoved).toHaveBeenCalledWith([{ id: "deleted", name: "prod/old-tls" }]);
  });

  test("does not look for installations to remove after a scan that stopped early", async () => {
    const dal = installationDAL();
    const scan = response({
      scopes: [{ namespace: "prod", status: KubernetesScanScopeStatus.Ok }],
      truncatedReason: HostScanTruncationReason.TimeLimit
    });

    await expect(remove(scan, dal)).resolves.toBe(0);
    expect(dal.findKubernetesSecretsByCluster).not.toHaveBeenCalled();
    expect(dal.deleteByIds).not.toHaveBeenCalled();
  });
});

describe("recordRemovedInstallations", () => {
  const run = { discoveryId: "job-1", discoveryName: "prod-cluster-tls", projectId: "project-1" };

  test("records each removal as a deletion by the platform that names the discovery job", async () => {
    const createAuditLog = vi.fn().mockResolvedValue(undefined);

    await recordRemovedInstallations(
      run,
      [
        { id: "a", name: "prod/web-tls" },
        { id: "b", name: null }
      ],
      { auditLogService: { createAuditLog } }
    );

    expect(createAuditLog).toHaveBeenCalledTimes(2);
    expect(createAuditLog).toHaveBeenCalledWith({
      projectId: "project-1",
      actor: { type: "platform", metadata: {} },
      event: {
        type: "delete-pki-installation",
        metadata: {
          installationId: "a",
          name: "prod/web-tls",
          discoveryJobId: "job-1",
          discoveryJobName: "prod-cluster-tls"
        }
      }
    });
  });

  test("keeps recording the rest when one audit log fails", async () => {
    const createAuditLog = vi.fn().mockRejectedValueOnce(new Error("redis down")).mockResolvedValue(undefined);

    await expect(
      recordRemovedInstallations(
        run,
        [
          { id: "a", name: "prod/web-tls" },
          { id: "b", name: "prod/api-tls" }
        ],
        { auditLogService: { createAuditLog } }
      )
    ).resolves.toBeUndefined();
    expect(createAuditLog).toHaveBeenCalledTimes(2);
  });
});

describe("isGeneratedKubernetesInstallationName", () => {
  const stored = (name: string | null, clusterName?: string) => ({
    name,
    locationDetails: clusterName ? { clusterName } : null
  });

  test("treats a name built from the stored cluster label as generated, so it follows a connection rename", () => {
    expect(isGeneratedKubernetesInstallationName(stored("prod:ingress/web-tls", "prod"), "ingress", "web-tls")).toBe(
      true
    );
    expect(isGeneratedKubernetesInstallationName(stored(null), "ingress", "web-tls")).toBe(true);
  });

  test("keeps a name the user set, even one shaped like a generated name", () => {
    expect(isGeneratedKubernetesInstallationName(stored("public:ingress/web-tls", "prod"), "ingress", "web-tls")).toBe(
      false
    );
    expect(isGeneratedKubernetesInstallationName(stored("Storefront certificate", "prod"), "ingress", "web-tls")).toBe(
      false
    );
    expect(isGeneratedKubernetesInstallationName(stored("prod:ingress/web-tls"), "ingress", "web-tls")).toBe(false);
  });

  test("recognizes a generated name that was cut to the column length", () => {
    const secretName = "s".repeat(253);
    const generated = buildKubernetesInstallationName({ clusterName: "prod", namespace: "ingress", secretName }) ?? "";
    expect(generated.length).toBeLessThan(`prod:ingress/${secretName}`.length);
    expect(isGeneratedKubernetesInstallationName(stored(generated, "prod"), "ingress", secretName)).toBe(true);
  });
});

describe("widensKubernetesNamespaces", () => {
  test("is true when an edit scans every namespace or adds one", () => {
    expect(widensKubernetesNamespaces(["dev"], [])).toBe(true);
    expect(widensKubernetesNamespaces(["dev"], ["dev", "prod"])).toBe(true);
  });

  test("is false when the edit keeps or narrows the namespaces, or the job already scans every one", () => {
    expect(widensKubernetesNamespaces(["dev", "prod"], ["dev"])).toBe(false);
    expect(widensKubernetesNamespaces(["dev"], ["dev"])).toBe(false);
    expect(widensKubernetesNamespaces([], [])).toBe(false);
    expect(widensKubernetesNamespaces([], ["dev"])).toBe(false);
  });
});

describe("isWithinRequestedNamespaces", () => {
  test("accepts the namespaces the job asked for, or one cluster-wide scope when it asked for none", () => {
    const scoped = response({
      scopes: [
        { namespace: "dev", status: KubernetesScanScopeStatus.Ok },
        { namespace: "web", status: KubernetesScanScopeStatus.Forbidden }
      ],
      secrets: [secret("dev", "api-tls")]
    });
    expect(isWithinRequestedNamespaces(scoped, ["dev", "web"])).toBe(true);

    const clusterWide = response({
      scopes: [{ namespace: ALL_NAMESPACES, status: KubernetesScanScopeStatus.Ok }],
      secrets: [secret("prod", "web-tls")]
    });
    expect(isWithinRequestedNamespaces(clusterWide, [])).toBe(true);
  });

  test("refuses a broader scope, another namespace, or a secret from outside the request", () => {
    const clusterWide = response({ scopes: [{ namespace: ALL_NAMESPACES, status: KubernetesScanScopeStatus.Ok }] });
    expect(isWithinRequestedNamespaces(clusterWide, ["dev"])).toBe(false);

    const otherNamespace = response({ scopes: [{ namespace: "prod", status: KubernetesScanScopeStatus.Ok }] });
    expect(isWithinRequestedNamespaces(otherNamespace, ["dev"])).toBe(false);

    const strayed = response({
      scopes: [{ namespace: "dev", status: KubernetesScanScopeStatus.Ok }],
      secrets: [secret("prod", "web-tls")]
    });
    expect(isWithinRequestedNamespaces(strayed, ["dev"])).toBe(false);

    const scopedForClusterWide = response({ scopes: [{ namespace: "dev", status: KubernetesScanScopeStatus.Ok }] });
    expect(isWithinRequestedNamespaces(scopedForClusterWide, [])).toBe(false);
  });
});

describe("summarizeKubernetesScanIssues", () => {
  test("reports nothing for a complete scan", () => {
    expect(
      summarizeKubernetesScanIssues(
        response({
          scopes: [{ namespace: ALL_NAMESPACES, status: KubernetesScanScopeStatus.Ok }],
          secrets: [secret("prod", "web-tls"), secret("prod", "pending-tls", HostCertificateFileStatus.NoCertificates)]
        })
      )
    ).toEqual([]);
  });

  test("names the namespaces the service account cannot list", () => {
    const [issue] = summarizeKubernetesScanIssues(
      response({
        scopes: [
          { namespace: "prod", status: KubernetesScanScopeStatus.Ok },
          { namespace: "staging", status: KubernetesScanScopeStatus.Forbidden },
          { namespace: "dev", status: KubernetesScanScopeStatus.Forbidden }
        ]
      })
    );
    expect(issue).toBe("The service account can't list secrets in these namespaces: staging, dev");
  });

  test("explains a cluster-wide listing that is forbidden", () => {
    const [issue] = summarizeKubernetesScanIssues(
      response({ scopes: [{ namespace: ALL_NAMESPACES, status: KubernetesScanScopeStatus.Forbidden }] })
    );
    expect(issue).toMatch(/can't list secrets across the cluster/);
  });

  test("names the namespaces whose listing failed partway", () => {
    const issues = summarizeKubernetesScanIssues(
      response({
        scopes: [
          { namespace: "prod", status: KubernetesScanScopeStatus.Ok },
          { namespace: "staging", status: KubernetesScanScopeStatus.Partial }
        ],
        truncatedReason: HostScanTruncationReason.Incomplete
      })
    );
    expect(issues).toEqual([
      "The listing of the secrets in these namespaces failed partway, so some secrets were not checked: staging"
    ]);

    const [clusterWide] = summarizeKubernetesScanIssues(
      response({
        scopes: [{ namespace: ALL_NAMESPACES, status: KubernetesScanScopeStatus.Partial }],
        truncatedReason: HostScanTruncationReason.Incomplete
      })
    );
    expect(clusterWide).toBe("The listing of the cluster's secrets failed partway, so some secrets were not checked");
  });

  test("shortens a long list of unreadable secrets and reports a scan that stopped early", () => {
    const issues = summarizeKubernetesScanIssues(
      response({
        scopes: [{ namespace: ALL_NAMESPACES, status: KubernetesScanScopeStatus.Partial }],
        secrets: Array.from({ length: 7 }, (_, i) => secret("prod", `tls-${i}`, HostCertificateFileStatus.ParseError)),
        truncatedReason: HostScanTruncationReason.MaxFiles
      })
    );
    expect(issues[0]).toBe(
      "The certificate in these secrets could not be read: prod/tls-0, prod/tls-1, prod/tls-2, prod/tls-3, prod/tls-4 and 2 more"
    );
    expect(issues[1]).toMatch(/stopped after 5,000 secrets/);
  });
});

describe("describeKubernetesScanFailure", () => {
  const failure = (status: number, kind: string | null = null) => ({ ok: false as const, status, kind, detail: "" });
  const gatewayCluster = { gatewayName: "prod-gw", method: KubernetesConnectionMethod.GatewayServiceAccount };
  const tokenCluster = { gatewayName: "prod-gw", method: KubernetesConnectionMethod.ServiceAccountToken };

  test("tells an old gateway apart from a busy one", () => {
    expect(describeKubernetesScanFailure(failure(HttpStatusCode.NotFound), gatewayCluster)).toMatch(/too old/);
    expect(describeKubernetesScanFailure(failure(HttpStatusCode.ServiceUnavailable), gatewayCluster)).toMatch(/busy/);
  });

  test("says what to change for each kind of failure", () => {
    const describe = (kind: KubernetesScanFailureKind, cluster = gatewayCluster) =>
      describeKubernetesScanFailure(failure(HttpStatusCode.BadGateway, kind), cluster);
    expect(describe(KubernetesScanFailureKind.NotInCluster)).toMatch(/not running inside a Kubernetes cluster/);
    expect(describe(KubernetesScanFailureKind.ServiceAccount)).toMatch(/automountServiceAccountToken/);
    expect(describe(KubernetesScanFailureKind.ClusterIdentity)).toMatch(/kube-system namespace/);
    expect(describe(KubernetesScanFailureKind.Auth)).toMatch(/Restart the gateway/);
    expect(describe(KubernetesScanFailureKind.Auth, tokenCluster)).toMatch(/Update the token on the connection/);
    expect(describe(KubernetesScanFailureKind.Transport, tokenCluster)).toMatch(/cluster URL and CA certificate/);
  });

  test("falls back to a general message for a failure it cannot classify", () => {
    expect(describeKubernetesScanFailure(failure(HttpStatusCode.BadGateway, "somethingNew"), gatewayCluster)).toBe(
      "Gateway 'prod-gw' could not scan the cluster"
    );
  });
});
