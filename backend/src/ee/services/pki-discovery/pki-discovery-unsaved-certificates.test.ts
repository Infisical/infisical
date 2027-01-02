import * as x509 from "@peculiar/x509";
import { webcrypto } from "crypto";

import { TPkiDiscoveryConfigs } from "@app/db/schemas";
import {
  AppConnectionProvider,
  KubernetesConnectionMethod,
  SshConnectionMethod
} from "@app/domains/platform/app-connections/ce/module";
import { DatabaseErrorCode } from "@app/lib/error-codes";

import { parseCertificateDer, scanEndpoint } from "./pki-discovery-fns";
import { executeHostScan, LINUX_SERVER_SCAN, THostScanDefinition, THostScanDeps } from "./pki-discovery-host-scan-fns";
import { KUBERNETES_SCAN } from "./pki-discovery-kubernetes-scan-fns";
import { executeScan } from "./pki-discovery-scan-fns";
import {
  CertificateSource,
  HostCertificateChainKind,
  HostCertificateFileStatus,
  KubernetesScanScopeStatus,
  PkiDiscoveryScanStatus,
  WindowsCertificateStore
} from "./pki-discovery-types";
import { WINDOWS_SERVER_SCAN } from "./pki-discovery-windows-scan-fns";

vi.mock("@app/lib/logger", () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock("@app/lib/config/env", () => ({ getConfig: () => ({ isDevelopmentMode: true }) }));
vi.mock("./pki-discovery-fns", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  scanEndpoint: vi.fn()
}));

x509.cryptoProvider.set(webcrypto as Crypto);

const CONNECTION_ID = "5d1e3f0a-2b4c-4d6e-8f10-2a3b4c5d6e7f";
const { Ok } = HostCertificateFileStatus;
const chains = [{ kind: HostCertificateChainKind.Leaf, indexes: [0] }];

const selfSigned = async () => {
  const keys = (await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify"
  ])) as CryptoKeyPair;
  const { rawData } = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: "0a0b0c",
    name: "CN=web.example.com",
    notBefore: new Date("2026-01-01T00:00:00Z"),
    notAfter: new Date("2027-01-01T00:00:00Z"),
    keys,
    signingAlgorithm: { name: "ECDSA", hash: "SHA-256" }
  });
  return Buffer.from(rawData);
};

type TScanType = {
  definition: unknown;
  connection: Record<string, unknown>;
  result: (der: string) => unknown;
  targetConfig: Record<string, unknown>;
};

const credentials = { host: "10.1.2.3", username: "scanner", password: "pw" };
const HOST_TYPES: Record<string, TScanType> = {
  "Linux Server": {
    definition: LINUX_SERVER_SCAN,
    connection: {
      app: AppConnectionProvider.SSH,
      method: SshConnectionMethod.Password,
      credentials: { ...credentials, port: 22 }
    },
    targetConfig: { searchFolderPaths: ["/etc/ssl"], skipFolderPaths: [], maxFolderDepth: 8, maxFileSizeKb: 1024 },
    result: (der) => ({
      host: { hostname: "web-01" },
      files: [
        {
          path: "/etc/ssl/web.pem",
          realPath: "/etc/ssl/web.pem",
          status: Ok,
          chains: [{ kind: HostCertificateChainKind.Leaf, certificates: [der] }]
        }
      ]
    })
  },
  "Windows Server": {
    definition: WINDOWS_SERVER_SCAN,
    connection: { app: AppConnectionProvider.WinRM, credentials: { ...credentials, port: 5985 } },
    targetConfig: { certificateStores: [WindowsCertificateStore.Personal] },
    result: (der) => ({
      host: { hostname: "win-01" },
      pool: [der],
      certificates: [
        { store: WindowsCertificateStore.Personal, thumbprint: "AB12", hasPrivateKey: true, status: Ok, chains }
      ]
    })
  },
  Kubernetes: {
    definition: KUBERNETES_SCAN,
    connection: {
      app: AppConnectionProvider.Kubernetes,
      method: KubernetesConnectionMethod.GatewayServiceAccount,
      credentials: {}
    },
    targetConfig: { namespaces: [] },
    result: (der) => ({
      cluster: { id: "0b0f1c0e-6f1c-4f6e-9d53-2f3a1c9f7a11" },
      pool: [der],
      secrets: [{ namespace: "prod", name: "web-tls", status: Ok, chains }],
      scopes: [{ namespace: "", status: KubernetesScanScopeStatus.Ok }]
    })
  }
};

type TFault = "none" | "KMS is down" | "serial number held elsewhere" | "deleted by someone" | "update fails";

// Runs a whole scan that finds one certificate, and returns the run as its history shows it.
const scan = async (type: string, fault: TFault) => {
  const der = await selfSigned();
  const known = {
    "deleted by someone": { id: "certificate-1", deletedAt: new Date() },
    "update fails": { id: "certificate-1", source: CertificateSource.Discovered, keyAlgorithm: "old" }
  }[fault as string];
  const { connection, definition, result, targetConfig } = HOST_TYPES[type] ?? {
    targetConfig: { ipRanges: ["93.184.216.34"], ports: "443" }
  };
  const job = {
    id: "discovery-1",
    name: "job",
    projectId: "project-1",
    isActive: true,
    targetConfig: { ...targetConfig, connectionIds: [CONNECTION_ID] }
  } as unknown as TPkiDiscoveryConfigs;
  const row = { id: CONNECTION_ID, orgId: "org-1", name: "prod", gatewayId: "gateway-1", ...connection };
  const tx = { transaction: (write: (sp: unknown) => unknown) => write("savepoint") };
  const finish = vi.fn();
  const deps = {
    pkiDiscoveryConfigDAL: {
      findById: async () => job,
      findByIdForShare: async () => job,
      primaryNode: () => "primary",
      transaction: async (write: (trx: unknown) => Promise<unknown>) => write(tx),
      updateById: vi.fn(),
      recordScanOutcome: vi.fn().mockResolvedValue(true)
    },
    pkiDiscoveryScanHistoryDAL: { create: vi.fn(), updateById: finish },
    pkiCertificateInstallationDAL: {
      primaryNode: () => "primary",
      findByFingerprint: async () => undefined,
      findKeystoreCredentialsByHost: async () => [],
      findKubernetesSecretsByCluster: async () => [],
      create: async () => ({ id: "installation-1" })
    },
    pkiDiscoveryInstallationDAL: { upsertLink: async () => ({ id: "link-1" }) },
    pkiCertificateInstallationCertDAL: { upsertCertLink: vi.fn(), deleteLinksNotIn: vi.fn() },
    certificateDAL: {
      primaryNode: () => "primary",
      findOneLiveFirst: async () => known,
      updateById: vi.fn().mockRejectedValue(new Error("database unavailable")),
      create: async () => ({ id: "certificate-1" }),
      transaction: async (write: (trx: unknown) => Promise<unknown>) => {
        if (fault === "serial number held elsewhere") {
          throw Object.assign(new Error("duplicate key"), {
            code: DatabaseErrorCode.UniqueViolation,
            constraint: "certificates_serialnumber_live_unique"
          });
        }
        return write(tx);
      }
    },
    certificateBodyDAL: { create: vi.fn() },
    projectDAL: { findById: async () => ({ orgId: "org-1" }) },
    kmsDataKeyService: { getProjectCertificateKmsKeyId: async () => "kms-1" },
    kmsKeyService: {
      encryptWithKmsKey: async () => async () => {
        if (fault === "KMS is down") throw new Error("KMS is unavailable");
        return { cipherTextBlob: Buffer.from("encrypted") };
      }
    },
    connectionAccessService: {
      findByIds: async () => [row],
      reveal: async () => row,
      tryClaimJobSlot: async () => true,
      releaseJobSlot: async () => {}
    },
    gatewayReadService: {
      findGatewayById: async () => ({
        id: "gateway-1",
        name: "gw-east",
        capabilities: { certificateScan: true, windowsCertificateScan: true, kubernetesCertificateScan: true }
      })
    },
    gatewayConnectionService: {
      getPlatformConnectionDetailsByGatewayId: async () => ({}),
      withProxy: async () => ({ ok: true, result: result?.(der.toString("base64")) })
    }
  };

  if (definition) {
    const host = definition as THostScanDefinition;
    await executeHostScan(job, host, deps as unknown as THostScanDeps, "history-1");
  } else {
    vi.mocked(scanEndpoint).mockResolvedValue({
      host: "93.184.216.34",
      port: 443,
      success: true,
      certificates: [parseCertificateDer(der)!]
    });
    const { gatewayConnectionService, gatewayReadService, ...direct } = deps;
    await executeScan(job, direct as unknown as Parameters<typeof executeScan>[1], "history-1");
  }
  const [, run] = finish.mock.calls[0] as [string, Record<string, unknown>];
  return run;
};

const NOTES: [string, string][] = [
  [
    "Linux Server",
    "10.1.2.3: Infisical could not save everything it found in these files: /etc/ssl/web.pem. The next scan reads them again."
  ],
  [
    "Windows Server",
    "10.1.2.3: Infisical could not save everything it found in these certificates: Personal AB12. The next scan reads them again."
  ],
  [
    "Kubernetes",
    "prod: Infisical could not save everything it found in these secrets: prod/web-tls. The next scan reads them again."
  ],
  [
    "Network",
    "Infisical could not save everything it found at these endpoints: 93.184.216.34:443. The next scan reads them again."
  ]
];

describe.each(NOTES)("a %s scan", (type, note) => {
  test.each<TFault>(["KMS is down", "update fails"])(
    "counts its target and says so when a certificate isn't saved and a later scan could save it: %s",
    async (fault) => {
      expect(await scan(type, fault)).toMatchObject({
        status: PkiDiscoveryScanStatus.Completed,
        targetsScannedCount: 1,
        targetsFailedCount: 1,
        errorMessage: note
      });
    }
  );

  test.each<TFault>(["none", "serial number held elsewhere", "deleted by someone"])(
    "counts its target as whole when no later scan would change it: %s",
    async (fault) => {
      expect(await scan(type, fault)).toMatchObject({
        status: PkiDiscoveryScanStatus.Completed,
        targetsScannedCount: 1,
        targetsFailedCount: 0,
        errorMessage: null
      });
    }
  );
});
