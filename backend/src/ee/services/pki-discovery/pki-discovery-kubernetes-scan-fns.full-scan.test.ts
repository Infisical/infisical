import * as x509 from "@peculiar/x509";
import { webcrypto } from "crypto";

import { KubernetesConnectionMethod } from "@app/domains/platform/app-connections/ce/module";

import { TAppConnectionRow, THostScanDeps, THostScanRun, TWriteContext } from "./pki-discovery-host-scan-fns";
import {
  isKubernetesReadInPart,
  KUBERNETES_SCAN,
  TKubernetesCertificateScanResponse
} from "./pki-discovery-kubernetes-scan-fns";
import {
  CertificateSource,
  HostCertificateChainKind,
  HostCertificateFileStatus,
  KubernetesScanScopeStatus,
  TKubernetesTargetConfig
} from "./pki-discovery-types";

// The gateway, the connection and the writes are stubbed, so these tests run the scan's own import loop and removal.
const hostScan = vi.hoisted(() => ({
  resolveScanConnection: vi.fn(),
  runGatewayScan: vi.fn(),
  importCertificateChains: vi.fn(),
  upsertInstallationWithLinks: vi.fn()
}));
vi.mock("./pki-discovery-host-scan-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pki-discovery-host-scan-fns")>()),
  ...hostScan,
  withConnectionScanSlot: (_connectionId: string, _app: string, _deps: unknown, scan: () => Promise<unknown>) => scan()
}));
vi.mock("@app/lib/logger", () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));

const CLUSTER_ID = "0b0f1c0e-6f1c-4f6e-9d53-2f3a1c9f7a11";
const CONNECTION_ID = "5d1e3f0a-2b4c-4d6e-8f10-2a3b4c5d6e7f";
const NOT_CHECKED = /add up to more than one scan can import, so 1 secrets were not checked/;

const MIB = 1024 * 1024;
// Over half of the 64 MiB a scan imports, so two chains that each carry it can't both fit.
const OVER_HALF_THE_BUDGET = Buffer.alloc(33 * MIB, 1).toString("base64");
const SMALL = Buffer.from("leaf").toString("base64");

const realCertificate = async (commonName: string, paddingBytes = 0) => {
  const keys = (await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify"
  ])) as CryptoKeyPair;
  const certificate = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: "0a0b0c",
    name: `CN=${commonName}`,
    notBefore: new Date("2026-01-01T00:00:00Z"),
    notAfter: new Date("2027-01-01T00:00:00Z"),
    keys,
    signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
    extensions: paddingBytes ? [new x509.Extension("1.3.6.1.4.1.99999.1", false, new Uint8Array(paddingBytes))] : []
  });
  return Buffer.from(certificate.rawData).toString("base64");
};

const tlsSecret = (name: string, indexes: number[]) => ({
  namespace: "prod",
  name,
  status: HostCertificateFileStatus.Ok,
  chains: [{ kind: HostCertificateChainKind.Leaf, indexes }]
});

const listing = (pool: string[], secrets: ReturnType<typeof tlsSecret>[]): TKubernetesCertificateScanResponse => ({
  cluster: { id: CLUSTER_ID },
  pool,
  secrets,
  scopes: [{ namespace: "", status: KubernetesScanScopeStatus.Ok }]
});

const scan = async (
  response: TKubernetesCertificateScanResponse,
  existing: { id: string; secretName: string }[] = [],
  // The namespaces the job lists at each read of it, the last one from then on. None means every namespace.
  namespacesAtReads: string[][] = [[]],
  extraDeps: Record<string, unknown> = {}
) => {
  hostScan.runGatewayScan.mockResolvedValue(response);
  const deleteByIds = vi.fn(async (_projectId: string, ids: string[]) => ids.map((id) => ({ id })));
  const targetConfig = { connectionIds: [CONNECTION_ID], namespaces: [] };
  const readJob = vi.fn();
  namespacesAtReads.forEach((namespaces, index) => {
    const job = { isActive: true, targetConfig: { ...targetConfig, namespaces } };
    if (index < namespacesAtReads.length - 1) readJob.mockResolvedValueOnce(job);
    else readJob.mockResolvedValue(job);
  });
  const deps = {
    pkiDiscoveryConfigDAL: { findById: readJob },
    pkiCertificateInstallationDAL: {
      primaryNode: vi.fn().mockReturnValue("primary"),
      findKubernetesSecretsByCluster: vi
        .fn()
        .mockResolvedValue(existing.map(({ id, secretName }) => ({ id, namespace: "prod", secretName }))),
      deleteByIds
    },
    auditLogService: { createAuditLog: vi.fn() },
    ...extraDeps
  } as unknown as THostScanDeps;
  const run = {
    discoveryId: "discovery-1",
    discoveryName: "clusters",
    projectId: "project-1",
    orgId: "org-1",
    targetConfig,
    ctx: {
      projectId: "project-1",
      scanTime: new Date(),
      importsByFingerprint: new Map(),
      importsByLeaf: new WeakMap()
    },
    writeLimit: (write: () => Promise<unknown>) => write(),
    certificateIds: new Set<string>(),
    installationIds: new Set<string>(),
    removedInstallationIds: new Set<string>()
  } as unknown as THostScanRun<TKubernetesTargetConfig>;

  const outcome = await KUBERNETES_SCAN.scanConnection({} as TAppConnectionRow, "prod-cluster", run, deps);
  return { outcome, deleteByIds };
};

beforeEach(() => {
  vi.clearAllMocks();
  hostScan.resolveScanConnection.mockResolvedValue({
    connection: { id: CONNECTION_ID, name: "prod-cluster", method: KubernetesConnectionMethod.GatewayServiceAccount },
    credentials: {},
    gateway: { gatewayId: "gateway-1", gatewayName: "gateway-1", fingerprintGatewayKey: "gateway-1" }
  });
  hostScan.importCertificateChains.mockImplementation(
    async (chains: Buffer[][], _metadata: unknown, ctx: TWriteContext) => {
      chains.forEach(([leaf]) =>
        ctx.importsByLeaf?.set(leaf, { kind: "imported", certificateId: "certificate-1", insertedStatus: null })
      );
      return { certificateIds: ["certificate-1"], hasUnsaved: false };
    }
  );
  hostScan.upsertInstallationWithLinks.mockResolvedValue("installation-1");
});

describe("a Kubernetes scan at the chain limit", () => {
  test("charges a chain once when a second secret holds the same certificate", async () => {
    const { outcome } = await scan(listing([OVER_HALF_THE_BUDGET], [tlsSecret("a-tls", [0]), tlsSecret("b-tls", [0])]));

    expect(hostScan.importCertificateChains).toHaveBeenCalledTimes(2);
    expect(outcome.issues.join("\n")).not.toMatch(NOT_CHECKED);
  });

  test("charges a chain once when its certificate was read but its details could not be updated", async () => {
    const { importCertificateChains } = await vi.importActual<typeof import("./pki-discovery-host-scan-fns")>(
      "./pki-discovery-host-scan-fns"
    );
    hostScan.importCertificateChains.mockImplementation(importCertificateChains);
    // Over half of the budget, like OVER_HALF_THE_BUDGET, but the real import only takes real certificates.
    const issuers = Array<number>(33).fill(1);
    const updateById = vi.fn().mockRejectedValue(new Error("database unavailable"));

    const { outcome } = await scan(
      listing(
        [await realCertificate("shared.example.com"), await realCertificate("issuer.example.com", MIB)],
        [tlsSecret("a-tls", [0, ...issuers]), tlsSecret("b-tls", [0, ...issuers])]
      ),
      [],
      [[]],
      {
        certificateDAL: {
          primaryNode: vi.fn(),
          findOneLiveFirst: vi
            .fn()
            .mockResolvedValue({ id: "certificate-1", source: CertificateSource.Discovered, keyAlgorithm: "outdated" }),
          updateById
        }
      }
    );

    expect(updateById).toHaveBeenCalledTimes(1);
    expect(hostScan.importCertificateChains).toHaveBeenCalledTimes(2);
    expect(outcome.issues.join("\n")).not.toMatch(NOT_CHECKED);
    expect(outcome.issues.join("\n")).toMatch(/could not save everything it found in these secrets: .*a-tls.*b-tls/);
  });

  test("charges a chain again when the first secret that held it failed to import", async () => {
    hostScan.importCertificateChains.mockRejectedValueOnce(new Error("import failed"));

    const { outcome } = await scan(listing([OVER_HALF_THE_BUDGET], [tlsSecret("a-tls", [0]), tlsSecret("b-tls", [0])]));

    expect(hostScan.importCertificateChains).toHaveBeenCalledTimes(1);
    expect(outcome.issues.join("\n")).toMatch(NOT_CHECKED);
  });

  test("keeps the installations of secrets it didn't import, and still removes deleted secrets", async () => {
    // b-tls has its own leaf, so its chain counts in full, issuer included.
    const { outcome, deleteByIds } = await scan(
      listing([OVER_HALF_THE_BUDGET, SMALL], [tlsSecret("a-tls", [0]), tlsSecret("b-tls", [1, 0])]),
      [
        { id: "a", secretName: "a-tls" },
        { id: "b", secretName: "b-tls" },
        { id: "deleted", secretName: "deleted-tls" }
      ]
    );

    expect(hostScan.importCertificateChains).toHaveBeenCalledTimes(1);
    expect(outcome.issues.join("\n")).toMatch(NOT_CHECKED);
    expect(outcome.issues.join("\n")).toMatch(/List namespaces on the job/);
    expect(deleteByIds).toHaveBeenCalledWith("project-1", ["deleted"], expect.anything());
  });
});

describe("whether a Kubernetes cluster was read in part", () => {
  const { Ok, Forbidden, Partial: PartlyListed } = KubernetesScanScopeStatus;
  const cluster = (part: Partial<TKubernetesCertificateScanResponse> = {}) => ({
    ...listing([SMALL], [tlsSecret("a-tls", [0])]),
    ...part
  });
  const withSecret = (status: HostCertificateFileStatus) => ({
    secrets: [{ namespace: "prod", name: "a-tls", status, chains: [] }]
  });

  test.each([
    ["everything was read", {}, false],
    ["the listing failed partway", { scopes: [{ namespace: "", status: PartlyListed }] }, true],
    ["a secret failed to read", withSecret(HostCertificateFileStatus.ReadFailed), true],
    ["a secret can't be parsed", withSecret(HostCertificateFileStatus.ParseError), false]
  ])("%s", async (_case, part, inPart) => {
    expect((await scan(cluster(part))).outcome.isReadInPart).toBe(inPart);
  });

  test("one of the job's namespaces is denied", () => {
    const scopes = [
      { namespace: "prod", status: Ok },
      { namespace: "staging", status: Forbidden }
    ];
    expect(isKubernetesReadInPart(cluster({ scopes }))).toBe(true);
  });

  test("a secret couldn't be saved", async () => {
    hostScan.importCertificateChains.mockRejectedValueOnce(new Error("import failed"));

    expect((await scan(cluster())).outcome.isReadInPart).toBe(true);
  });

  test("the chains add up to more than one scan can import", async () => {
    const response = listing([OVER_HALF_THE_BUDGET, SMALL], [tlsSecret("a-tls", [0]), tlsSecret("b-tls", [1, 0])]);

    expect((await scan(response)).outcome.isReadInPart).toBe(true);
  });
});

describe("a Kubernetes scan whose job stops listing a namespace", () => {
  const secrets = listing([SMALL], [tlsSecret("a-tls", [0]), { ...tlsSecret("b-tls", [0]), namespace: "staging" }]);
  const NOTE =
    "prod-cluster: The job changed during the scan, so Infisical did not save every secret in these namespaces: staging";

  test.each([
    ["before its results are saved", [["prod"]]],
    ["while its results are being saved", [[], [], ["prod"]]]
  ])("%s counts the cluster as read in part and names the namespace", async (_when, namespacesAtReads) => {
    const { outcome } = await scan(secrets, [], namespacesAtReads);

    expect(hostScan.importCertificateChains).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({ issues: [NOTE], isReadInPart: true });
  });

  test("says nothing when the namespace held no certificate", async () => {
    const { outcome } = await scan(listing([SMALL], [tlsSecret("a-tls", [0])]), [], [["prod"]]);

    expect(outcome).toEqual({ issues: [], isReadInPart: false });
  });
});
