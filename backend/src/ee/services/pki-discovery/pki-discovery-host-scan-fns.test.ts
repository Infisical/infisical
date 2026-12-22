import * as x509 from "@peculiar/x509";
import { webcrypto } from "crypto";

import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { AppConnectionProvider, AWSRegion } from "@app/domains/platform/app-connections/ce/module";
import { GatewayTransportError, NotFoundError } from "@app/lib/errors";

import { ACM_REGION_NOT_ENABLED } from "./pki-discovery-aws-acm-reader";
import { computeCertFingerprint, parseCertificateDer } from "./pki-discovery-fns";
import {
  buildHostScanMessage,
  collectScannedTargets,
  CONNECTION_SCAN_SLOT_RENEW_INTERVAL_MS,
  executeHostScan,
  HostScanCapability,
  LINUX_SERVER_SCAN,
  importCertificateChain,
  importCertificateChains,
  recordRemovedInstallations,
  resolveScanConnection,
  scanHost,
  THostScanDeps,
  toHostScanErrorMessage,
  TWriteContext,
  upsertInstallationWithLinks,
  withConnectionScanSlot,
  THostScanOutcome,
  writeHostFile
} from "./pki-discovery-host-scan-fns";
import { PkiDiscoveryScannedTargetStatus } from "./pki-discovery-scan-run-fns";
import {
  AwsAcmTargetConfigSchema,
  KubernetesTargetConfigSchema,
  LinuxServerTargetConfigSchema,
  WindowsServerTargetConfigSchema
} from "./pki-discovery-schemas";
import {
  HostCertificateChainKind,
  HostCertificateFileStatus,
  PkiDiscoveryScanStatus,
  PkiDiscoveryType,
  PkiInstallationLocationType
} from "./pki-discovery-types";

vi.mock("@app/lib/logger", () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));
vi.mock("./pki-discovery-fns", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./pki-discovery-fns")>();
  return { ...actual, parseCertificateDer: vi.fn(actual.parseCertificateDer) };
});
vi.mock("@app/lib/delay", () => ({ delay: vi.fn().mockResolvedValue(undefined) }));

x509.cryptoProvider.set(webcrypto as Crypto);

const host = {
  connectionId: "5f0c8a52-1b9e-4c2d-8f4a-7e6d5c4b3a21",
  hostIdentifier: "127.0.0.1:2222",
  hostAddress: "127.0.0.1",
  targetHost: "127.0.0.1",
  targetPort: 2222,
  gatewayId: "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d",
  gatewayName: "gw-east",
  fingerprintGatewayKey: "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d",
  credentials: {} as Parameters<typeof scanHost>[0]["credentials"]
};

const request = {
  searchFolderPaths: ["/etc/ssl"],
  skipFolderPaths: [],
  maxFolderDepth: 8,
  maxFileSizeBytes: 1024,
  filePaths: [],
  keystorePasswords: []
};

const scanDeps = (admitted: boolean) => {
  const connectionAccessService = {
    tryClaimJobSlot: vi.fn().mockResolvedValue(admitted),
    releaseJobSlot: vi.fn().mockResolvedValue(undefined)
  };
  const gatewayConnectionService = { getPlatformConnectionDetailsByGatewayId: vi.fn().mockResolvedValue(null) };
  return {
    connectionAccessService,
    gatewayConnectionService,
    deps: { connectionAccessService, gatewayConnectionService } as unknown as THostScanDeps
  };
};

describe("collectScannedTargets", () => {
  const target = (connectionName: string, region: string, status: PkiDiscoveryScannedTargetStatus) => ({
    connectionName,
    accountId: connectionName === "down" ? null : "111122223333",
    region,
    status
  });

  test("records nothing for scan types whose connections list no targets", () => {
    expect(collectScannedTargets([{ issues: [] }, { issues: ["a note"], failure: { label: "h", message: "m" } }])).toBe(
      null
    );
  });

  test("keeps every connection's targets in connection order, failed connections included", () => {
    const prod = [
      target("prod", "us-east-1", PkiDiscoveryScannedTargetStatus.Complete),
      target("prod", "eu-west-1", PkiDiscoveryScannedTargetStatus.Partial)
    ];
    const down = [
      target("down", "us-east-1", PkiDiscoveryScannedTargetStatus.Failed),
      target("down", "eu-west-1", PkiDiscoveryScannedTargetStatus.Failed)
    ];

    expect(
      collectScannedTargets([
        { issues: [], scannedTargets: prod },
        { issues: [], scannedTargets: down, failure: { label: "down", message: "busy" } }
      ])
    ).toEqual([...prod, ...down]);
  });
});

describe("buildHostScanMessage", () => {
  const acm = (target: string, places: string[], reason: string): THostScanOutcome => ({
    issues: [],
    placedIssues: places.map((place) => ({ target, subject: "AWS Certificate Manager", place, reason }))
  });

  test("is null when nothing went wrong", () => {
    expect(buildHostScanMessage([{ issues: [] }, { issues: [], placedIssues: [] }])).toBeNull();
  });

  test("keeps merging host failures by message and listing each connection's own notes", () => {
    expect(
      buildHostScanMessage([
        { issues: ["web-1 (/etc/ssl/a.pem): unreadable"], failure: { label: "web-1", message: "busy" } },
        { issues: ["web-1 (/etc/ssl/a.pem): unreadable"], failure: { label: "web-2", message: "busy" } },
        { issues: [], failure: { label: "web-3", message: "unreachable" } }
      ])
    ).toBe("web-1, web-2: busy; web-3: unreachable; web-1 (/etc/ssl/a.pem): unreadable");
  });

  test("names a reason once with every region and connection it happened in", () => {
    expect(
      buildHostScanMessage([
        acm("acm-dev-a", ["ap-east-1", "me-south-1"], ACM_REGION_NOT_ENABLED),
        acm("acm-dev-b", ["ap-east-1", "me-south-1"], ACM_REGION_NOT_ENABLED)
      ])
    ).toBe(`AWS Certificate Manager in ap-east-1, me-south-1 (acm-dev-a, acm-dev-b): ${ACM_REGION_NOT_ENABLED}`);
  });

  test("never lists a connection under a region where it was fine", () => {
    expect(
      buildHostScanMessage([
        acm("acm-dev-a", ["ap-east-1", "me-south-1"], ACM_REGION_NOT_ENABLED),
        acm("acm-dev-b", ["ap-east-1"], ACM_REGION_NOT_ENABLED),
        acm("acm-dev-c", ["ap-east-1"], "denied")
      ])
    ).toBe(
      [
        `AWS Certificate Manager in ap-east-1, me-south-1 (acm-dev-a) and in ap-east-1 (acm-dev-b): ${ACM_REGION_NOT_ENABLED}`,
        "AWS Certificate Manager in ap-east-1 (acm-dev-c): denied"
      ].join("; ")
    );
  });

  test("ten connections each missing different regions still fit in one short sentence", () => {
    const regions = Object.values(AWSRegion).slice(0, 29);
    const outcomes = Array.from({ length: 10 }, (_, index) =>
      acm(`acm-${index + 1}`, regions.slice(index, index + 20), ACM_REGION_NOT_ENABLED)
    );

    const message = buildHostScanMessage(outcomes);

    expect(message).toMatch(/\(acm-5\) and for 5 more connections: AWS rejected/);
    expect(message!.length).toBeLessThan(2048);
  });

  test("ten connections with 24 regions not enabled out of 29 fit in one short sentence", () => {
    const regions = Object.values(AWSRegion).slice(0, 29);
    expect(regions).toHaveLength(29);
    const notEnabled = regions.slice(5);
    const connections = Array.from({ length: 10 }, (_, index) => `acm-${index + 1}`);

    const message = buildHostScanMessage(
      connections.map((connection) => acm(connection, notEnabled, ACM_REGION_NOT_ENABLED))
    );

    expect(message).toBe(
      `AWS Certificate Manager in ${notEnabled.slice(0, 10).join(", ")} and 14 more (${connections.join(", ")}): ${ACM_REGION_NOT_ENABLED}`
    );
    expect(message!.length).toBeLessThan(1024);
  });

  test("caps a long connection list", () => {
    const connections = Array.from({ length: 12 }, (_, index) => `acm-${index + 1}`);

    const message = buildHostScanMessage(connections.map((connection) => acm(connection, ["ap-east-1"], "denied")));

    expect(message).toBe(
      `AWS Certificate Manager in ap-east-1 (${connections.slice(0, 10).join(", ")} and 2 more): denied`
    );
  });
});

describe("scanHost", () => {
  test("gives up on a busy connection without reaching the gateway", async () => {
    const { connectionAccessService, gatewayConnectionService, deps } = scanDeps(false);
    await expect(scanHost(host, request, deps)).rejects.toThrow("The SSH connection is busy");
    expect(gatewayConnectionService.getPlatformConnectionDetailsByGatewayId).not.toHaveBeenCalled();
    expect(connectionAccessService.releaseJobSlot).not.toHaveBeenCalled();
  });

  test("releases the connection slot when the scan fails", async () => {
    const { connectionAccessService, deps } = scanDeps(true);
    await expect(scanHost(host, request, deps)).rejects.toBeInstanceOf(NotFoundError);
    expect(connectionAccessService.releaseJobSlot).toHaveBeenCalledTimes(1);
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

describe("resolveScanConnection", () => {
  test("routes through the gateway of the same read its credentials come from", async () => {
    const orgId = "a0f1e2d3-c4b5-4a69-8778-695a4b3c2d1e";
    const cached = {
      id: host.connectionId,
      orgId,
      app: AppConnectionProvider.Kubernetes,
      name: "cluster",
      gatewayId: "gateway-a",
      gatewayPoolId: null
    };
    const revealed = { ...cached, gatewayId: "gateway-b", credentials: { token: "token-for-b" } };
    const findGatewayById = vi.fn(({ gatewayId }: { gatewayId: string }) =>
      Promise.resolve({ id: gatewayId, name: gatewayId, capabilities: { kubernetesCertificateScan: true } })
    );
    const deps = {
      connectionAccessService: { reveal: vi.fn().mockResolvedValue(revealed) },
      gatewayReadService: { findGatewayById }
    } as unknown as THostScanDeps;

    const resolved = await resolveScanConnection<{ token: string }>(
      cached as unknown as Parameters<typeof resolveScanConnection>[0],
      orgId,
      {
        discoveryType: PkiDiscoveryType.Kubernetes,
        label: "Kubernetes",
        app: AppConnectionProvider.Kubernetes,
        runsOn: { kind: "gateway", capability: HostScanCapability.KubernetesCertificateScan }
      },
      deps
    );

    expect(resolved.credentials).toEqual({ token: "token-for-b" });
    expect(resolved.gateway.gatewayId).toBe("gateway-b");
    expect(resolved.connection.gatewayId).toBe("gateway-b");
    expect(findGatewayById).toHaveBeenCalledWith({ gatewayId: "gateway-b" });
  });

  test("refuses a connection from another org without decrypting it", async () => {
    const reveal = vi.fn();
    const deps = { connectionAccessService: { reveal } } as unknown as THostScanDeps;
    const foreign = {
      id: host.connectionId,
      orgId: "other-org",
      app: AppConnectionProvider.Kubernetes,
      name: "cluster",
      gatewayId: "gateway-a",
      gatewayPoolId: null
    };

    await expect(
      resolveScanConnection(
        foreign as unknown as Parameters<typeof resolveScanConnection>[0],
        "a0f1e2d3-c4b5-4a69-8778-695a4b3c2d1e",
        {
          discoveryType: PkiDiscoveryType.Kubernetes,
          label: "Kubernetes",
          app: AppConnectionProvider.Kubernetes,
          runsOn: { kind: "gateway", capability: HostScanCapability.KubernetesCertificateScan }
        },
        deps
      )
    ).rejects.toThrow("no longer exists");
    expect(reveal).not.toHaveBeenCalled();
  });
});

test("unexpected errors are hidden behind a product message", () => {
  expect(toHostScanErrorMessage(new NotFoundError({ message: "Gateway not found" }), "ctx")).toBe("Gateway not found");
  expect(
    toHostScanErrorMessage(new GatewayTransportError({ message: "TLS connection error: connect ECONNREFUSED" }), "ctx")
  ).toBe("Could not reach the gateway through its relay. Check that the gateway and its relay are running.");
  expect(toHostScanErrorMessage(new Error('relation "x" does not exist'), "ctx")).toBe(
    "The scan failed unexpectedly. The next scan checks it again."
  );
});

test("writeHostFile names a new installation after the hostname and links its certificate", async () => {
  const keys = (await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify"
  ])) as CryptoKeyPair;
  const der = Buffer.from(
    (
      await x509.X509CertificateGenerator.createSelfSigned({
        serialNumber: "0a1b2c",
        name: "CN=a.example.com",
        notBefore: new Date("2026-01-01T00:00:00Z"),
        notAfter: new Date("2027-01-01T00:00:00Z"),
        keys,
        signingAlgorithm: { name: "ECDSA", hash: "SHA-256" }
      })
    ).rawData
  );
  const savepoint = {};
  const tx = { transaction: (callback: (trx: unknown) => unknown) => callback(savepoint) };
  const create = vi.fn().mockResolvedValue({ id: "installation-1" });
  const upsertCertLink = vi.fn().mockResolvedValue(undefined);
  const deps = {
    pkiDiscoveryConfigDAL: { transaction: (callback: (trx: unknown) => unknown) => callback(tx) },
    pkiCertificateInstallationDAL: { findByFingerprint: vi.fn().mockResolvedValue(undefined), create },
    pkiCertificateInstallationCertDAL: { upsertCertLink }
  } as unknown as THostScanDeps;
  const ctx = {
    projectId: "c2a1f0e9-8d7c-4b6a-9f5e-4d3c2b1a0f9e",
    scanTime: new Date("2026-10-07T00:00:00Z"),
    importStandaloneCaCertificates: false,
    kmsEncryptor: vi.fn(),
    importsByFingerprint: new Map([
      [computeCertFingerprint(der), { kind: "imported" as const, certificateId: "cert-1", insertedStatus: null }]
    ])
  } as unknown as Parameters<typeof writeHostFile>[2];

  await writeHostFile(
    { ...host, hostname: "web-01" },
    {
      path: "/etc/ssl/a.pem",
      realPath: "/etc/ssl/a.pem",
      status: HostCertificateFileStatus.Ok,
      isKeystore: false,
      chains: [{ kind: HostCertificateChainKind.Leaf, certificates: [der.toString("base64")] }]
    },
    ctx,
    deps
  );

  expect(create).toHaveBeenCalledWith(expect.objectContaining({ name: "web-01:/etc/ssl/a.pem" }), savepoint);
  expect(upsertCertLink).toHaveBeenCalledWith("installation-1", "cert-1", { lastSeenAt: ctx.scanTime }, tx);
});

describe("upsertInstallationWithLinks", () => {
  const scanTime = new Date("2026-10-07T00:00:00Z");
  const newer = new Date("2026-10-07T00:05:00Z");
  const older = new Date("2026-10-06T00:00:00Z");

  const writeOver = async ({
    storedLastSeenAt,
    replaceCertificateLinks,
    linksAccumulate,
    newerScanWritesFirst = false
  }: {
    storedLastSeenAt: Date;
    replaceCertificateLinks: boolean;
    linksAccumulate: boolean;
    newerScanWritesFirst?: boolean;
  }) => {
    const tx = { transaction: (callback: (trx: unknown) => unknown) => callback({}) };
    // A newer scan that writes after the read and before the update leaves no row for this update to change.
    const updateUnlessSeenAfter = vi
      .fn()
      .mockResolvedValue(newerScanWritesFirst ? undefined : { id: "installation-1" });
    const upsertCertLink = vi.fn().mockResolvedValue(undefined);
    const deleteLinksNotIn = vi.fn().mockResolvedValue(undefined);
    const upsertLink = vi.fn().mockResolvedValue({ id: "link-1" });
    const deps = {
      pkiDiscoveryConfigDAL: { transaction: (callback: (trx: unknown) => unknown) => callback(tx) },
      pkiCertificateInstallationDAL: {
        findByFingerprint: vi.fn().mockResolvedValue({
          id: "installation-1",
          name: "web-01:/etc/ssl/app/bundle.pem",
          lastSeenAt: storedLastSeenAt,
          metadata: null,
          locationDetails: {}
        }),
        updateUnlessSeenAfter
      },
      pkiCertificateInstallationCertDAL: { upsertCertLink, deleteLinksNotIn },
      pkiDiscoveryInstallationDAL: { upsertLink }
    } as unknown as THostScanDeps;
    const ctx = {
      projectId: "c2a1f0e9-8d7c-4b6a-9f5e-4d3c2b1a0f9e",
      discoveryId: "job-1",
      scanTime,
      importsByFingerprint: new Map()
    } as unknown as Parameters<typeof upsertInstallationWithLinks>[1];

    const installationId = await upsertInstallationWithLinks(
      {
        fingerprint: "fingerprint-1",
        locationType: linksAccumulate
          ? PkiInstallationLocationType.Filesystem
          : PkiInstallationLocationType.KubernetesSecret,
        locationDetails: {},
        name: "web-01:/etc/ssl/app/bundle.pem",
        certificateIds: ["leaf", "standalone-ca"],
        refreshOnly: false,
        replaceCertificateLinks,
        linksAccumulate
      },
      ctx,
      deps
    );
    return { installationId, tx, updateUnlessSeenAfter, upsertCertLink, deleteLinksNotIn, upsertLink };
  };

  test("keeps a newer scan's installation and links where links don't accumulate, and only links the job", async () => {
    const result = await writeOver({ storedLastSeenAt: newer, replaceCertificateLinks: true, linksAccumulate: false });

    expect(result.installationId).toBe("installation-1");
    expect(result.updateUnlessSeenAfter).not.toHaveBeenCalled();
    expect(result.upsertCertLink).not.toHaveBeenCalled();
    expect(result.deleteLinksNotIn).not.toHaveBeenCalled();
    expect(result.upsertLink).toHaveBeenCalledWith("job-1", "installation-1", scanTime, result.tx);
  });

  test("keeps a newer scan's links even when this scan imported only some certificates", async () => {
    const result = await writeOver({ storedLastSeenAt: newer, replaceCertificateLinks: false, linksAccumulate: false });

    expect(result.updateUnlessSeenAfter).not.toHaveBeenCalled();
    expect(result.upsertCertLink).not.toHaveBeenCalled();
    expect(result.upsertLink).toHaveBeenCalledWith("job-1", "installation-1", scanTime, result.tx);
  });

  test("still adds this scan's certificate links where links accumulate, without touching the installation", async () => {
    const result = await writeOver({ storedLastSeenAt: newer, replaceCertificateLinks: false, linksAccumulate: true });

    expect(result.installationId).toBe("installation-1");
    expect(result.updateUnlessSeenAfter).not.toHaveBeenCalled();
    expect(result.upsertCertLink).toHaveBeenCalledWith(
      "installation-1",
      "standalone-ca",
      { lastSeenAt: scanTime },
      result.tx
    );
    expect(result.deleteLinksNotIn).not.toHaveBeenCalled();
    expect(result.upsertLink).toHaveBeenCalledWith("job-1", "installation-1", scanTime, result.tx);
  });

  test("treats a newer scan that writes between the read and the update like one that wrote first", async () => {
    const result = await writeOver({
      storedLastSeenAt: older,
      replaceCertificateLinks: true,
      linksAccumulate: false,
      newerScanWritesFirst: true
    });

    expect(result.installationId).toBe("installation-1");
    expect(result.updateUnlessSeenAfter).toHaveBeenCalledWith(
      "installation-1",
      scanTime,
      expect.objectContaining({ lastSeenAt: scanTime }),
      result.tx
    );
    expect(result.upsertCertLink).not.toHaveBeenCalled();
    expect(result.deleteLinksNotIn).not.toHaveBeenCalled();
  });

  test("writes over an installation that an older scan wrote", async () => {
    const result = await writeOver({ storedLastSeenAt: older, replaceCertificateLinks: true, linksAccumulate: false });

    expect(result.installationId).toBe("installation-1");
    expect(result.updateUnlessSeenAfter).toHaveBeenCalledTimes(1);
    expect(result.upsertCertLink).toHaveBeenCalledTimes(2);
    expect(result.deleteLinksNotIn).toHaveBeenCalledWith("installation-1", ["leaf", "standalone-ca"], result.tx);
  });
});

test("importCertificateChain tries a certificate again after a save that failed, and links it once it saves", async () => {
  const keys = (await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify"
  ])) as CryptoKeyPair;
  const der = Buffer.from(
    (
      await x509.X509CertificateGenerator.createSelfSigned({
        serialNumber: "0e0f10",
        name: "CN=repeated.example.com",
        notBefore: new Date("2026-01-01T00:00:00Z"),
        notAfter: new Date("2027-01-01T00:00:00Z"),
        keys,
        signingAlgorithm: { name: "ECDSA", hash: "SHA-256" }
      })
    ).rawData
  );
  const findOneLiveFirst = vi.fn().mockResolvedValue(undefined);
  const deps = {
    certificateDAL: {
      findOneLiveFirst,
      primaryNode: vi.fn(),
      create: vi.fn().mockResolvedValue({ id: "cert-1" }),
      transaction: vi
        .fn()
        .mockRejectedValueOnce(new Error("database unavailable"))
        .mockImplementation((write: (tx: unknown) => unknown) => write("tx"))
    },
    certificateBodyDAL: { create: vi.fn() }
  } as unknown as THostScanDeps;
  const ctx = {
    projectId: "c2a1f0e9-8d7c-4b6a-9f5e-4d3c2b1a0f9e",
    scanTime: new Date("2026-10-07T00:00:00Z"),
    importStandaloneCaCertificates: false,
    kmsEncryptor: vi.fn().mockResolvedValue({ cipherTextBlob: Buffer.from("encrypted") }),
    importsByFingerprint: new Map()
  };

  await expect(importCertificateChain([der], {}, ctx, deps)).resolves.toEqual({ kind: "notSaved" });
  await expect(importCertificateChain([Buffer.from(der)], {}, ctx, deps)).resolves.toEqual({
    kind: "imported",
    certificateId: "cert-1",
    insertedStatus: "active"
  });
  await expect(importCertificateChains([[der], [Buffer.from(der)]], {}, ctx, deps)).resolves.toEqual([
    "cert-1",
    "cert-1"
  ]);
  expect(findOneLiveFirst).toHaveBeenCalledTimes(2);
});

describe("importCertificateChains with a serial number held by another live certificate", () => {
  const selfSigned = async () => {
    const keys = (await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify"
    ])) as CryptoKeyPair;
    return Buffer.from(
      (
        await x509.X509CertificateGenerator.createSelfSigned({
          serialNumber: "0a0b0c",
          name: "CN=shared.example.com",
          notBefore: new Date("2026-01-01T00:00:00Z"),
          notAfter: new Date("2027-01-01T00:00:00Z"),
          keys,
          signingAlgorithm: { name: "ECDSA", hash: "SHA-256" }
        })
      ).rawData
    );
  };

  const run = async (saveError: unknown, copies: "same buffer" | "own buffer" = "same buffer") => {
    const der = await selfSigned();
    const kmsEncryptor = vi.fn().mockResolvedValue({ cipherTextBlob: Buffer.from("encrypted") });
    const deps = {
      certificateDAL: {
        findOneLiveFirst: vi.fn().mockResolvedValue(undefined),
        primaryNode: vi.fn(),
        transaction: vi.fn().mockRejectedValue(saveError)
      },
      certificateBodyDAL: { create: vi.fn() }
    } as unknown as THostScanDeps;
    const ctx: TWriteContext = {
      projectId: "project-1",
      scanTime: new Date("2026-10-07T00:00:00Z"),
      importStandaloneCaCertificates: false,
      kmsEncryptor,
      importsByFingerprint: new Map(),
      importsByLeaf: new WeakMap()
    };
    // One leaf met in 50 places of one scan: pooled into one buffer, or read separately on each host, secret or region.
    const chains = Array.from({ length: 50 }, () => [copies === "same buffer" ? der : Buffer.from(der)]);
    await expect(importCertificateChains(chains, {}, ctx, deps)).resolves.toEqual([]);
    return kmsEncryptor;
  };

  test("is attempted at most once per run, not once per file", async () => {
    const kmsEncryptor = await run(
      Object.assign(new Error("duplicate key"), { code: "23505", constraint: "certificates_serialnumber_live_unique" })
    );
    expect(kmsEncryptor).toHaveBeenCalledTimes(1);
  });

  test("is attempted at most once per run when each place it was met read its own copy", async () => {
    const kmsEncryptor = await run(
      Object.assign(new Error("duplicate key"), { code: "23505", constraint: "certificates_serialnumber_live_unique" }),
      "own buffer"
    );
    expect(kmsEncryptor).toHaveBeenCalledTimes(1);
  });

  test("while a temporary save failure is still tried each time the scan meets it", async () => {
    const kmsEncryptor = await run(new Error("database unavailable"));
    expect(kmsEncryptor).toHaveBeenCalledTimes(50);
  });
});

test("parseCertificateDer reads subject and issuer fields without escaping", async () => {
  const keys = (await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify"
  ])) as CryptoKeyPair;
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: "0d0e0f",
    name: [{ CN: ["ca.example.com"] }, { O: ["Example, Inc."] }, { OU: ["one"] }, { OU: ["two"] }],
    notBefore: new Date("2026-01-01T00:00:00Z"),
    notAfter: new Date("2027-01-01T00:00:00Z"),
    keys,
    signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
    extensions: [
      new x509.BasicConstraintsExtension(true, 1, true),
      new x509.SubjectAlternativeNameExtension([{ type: "dns", value: "ca.example.com" }])
    ]
  });

  expect(parseCertificateDer(Buffer.from(cert.rawData))).toMatchObject({
    commonName: "ca.example.com",
    subjectOrganization: "Example, Inc.",
    subjectOrganizationalUnit: "one, two",
    issuerCommonName: "ca.example.com",
    issuerOrganization: "Example, Inc.",
    altNames: "ca.example.com",
    isCA: true,
    pathLength: 1
  });
  expect(parseCertificateDer(Buffer.from("not a certificate"))).toBeNull();
});

test("KMS Core domain errors keep their message", () => {
  expect(toHostScanErrorMessage(new EntityNotFoundError({ message: "KMS key not found" }), "ctx")).toBe(
    "KMS key not found"
  );
  expect(toHostScanErrorMessage(new RuleViolationError({ message: "Key is disabled" }), "ctx")).toBe("Key is disabled");
});

test("importCertificateChain answers a repeated leaf buffer from the scan's cache, and parses an unreadable one once", async () => {
  const pooledLeaf = Buffer.from("imported earlier in the scan");
  const unparsableLeaf = Buffer.from("not a certificate");
  const ctx = {
    projectId: "c2a1f0e9-8d7c-4b6a-9f5e-4d3c2b1a0f9e",
    scanTime: new Date("2026-10-07T00:00:00Z"),
    importStandaloneCaCertificates: false,
    kmsEncryptor: vi.fn(),
    importsByFingerprint: new Map(),
    importsByLeaf: new WeakMap([
      [pooledLeaf, { kind: "imported" as const, certificateId: "cert-1", insertedStatus: null }]
    ])
  };
  vi.mocked(parseCertificateDer).mockClear();

  await expect(importCertificateChain([pooledLeaf], {}, ctx, {} as THostScanDeps)).resolves.toEqual({
    kind: "imported",
    certificateId: "cert-1",
    insertedStatus: null
  });
  await expect(importCertificateChain([unparsableLeaf], {}, ctx, {} as THostScanDeps)).resolves.toEqual({
    kind: "unreadable"
  });
  await expect(importCertificateChain([unparsableLeaf], {}, ctx, {} as THostScanDeps)).resolves.toEqual({
    kind: "unreadable"
  });
  expect(parseCertificateDer).toHaveBeenCalledTimes(1);
});

test("importCertificateChain parses an unreadable body met again in another buffer only once", async () => {
  const ctx: TWriteContext = {
    projectId: "c2a1f0e9-8d7c-4b6a-9f5e-4d3c2b1a0f9e",
    scanTime: new Date("2026-10-07T00:00:00Z"),
    importStandaloneCaCertificates: false,
    kmsEncryptor: vi.fn(),
    importsByFingerprint: new Map(),
    importsByLeaf: new WeakMap()
  };
  vi.mocked(parseCertificateDer).mockClear();

  for (const leaf of [Buffer.from("not a certificate"), Buffer.from("not a certificate")]) {
    // eslint-disable-next-line no-await-in-loop
    await expect(importCertificateChain([leaf], {}, ctx, {} as THostScanDeps)).resolves.toEqual({
      kind: "unreadable"
    });
  }
  expect(parseCertificateDer).toHaveBeenCalledTimes(1);
});

test.each([
  ["Linux", LinuxServerTargetConfigSchema, { searchFolderPaths: ["/etc/ssl"] }],
  ["Windows", WindowsServerTargetConfigSchema, {}],
  ["Kubernetes", KubernetesTargetConfigSchema, {}],
  ["AWS Certificate Manager", AwsAcmTargetConfigSchema, { regions: [AWSRegion.US_EAST_1] }]
])("a %s job saves connection IDs in lower case, as Postgres returns them", (_type, schema, config) => {
  const connectionId = "5d1e3f0a-2b4c-4d6e-8f10-2a3b4c5d6e7f";

  const parsed = schema.parse({ ...config, connectionIds: [connectionId.toUpperCase()] }) as {
    connectionIds: string[];
  };

  expect(parsed.connectionIds).toEqual([connectionId]);
});

describe("withConnectionScanSlot", () => {
  const slotDeps = () => {
    const connectionAccessService = {
      tryClaimJobSlot: vi.fn().mockResolvedValue(true),
      releaseJobSlot: vi.fn().mockResolvedValue(undefined),
      renewJobSlot: vi.fn().mockResolvedValue(true)
    };
    return { connectionAccessService, deps: { connectionAccessService } as unknown as THostScanDeps };
  };

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("renews the slot while a long scan runs and stops once it finishes", async () => {
    const { connectionAccessService, deps } = slotDeps();
    let finish: (value: string) => void = () => {};
    const scan = withConnectionScanSlot("connection-1", AppConnectionProvider.AWS, deps, () => {
      return new Promise<string>((resolve) => {
        finish = resolve;
      });
    });
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(CONNECTION_SCAN_SLOT_RENEW_INTERVAL_MS * 3);
    expect(connectionAccessService.renewJobSlot).toHaveBeenCalledTimes(3);
    expect(connectionAccessService.renewJobSlot).toHaveBeenCalledWith("connection-1");

    finish("done");
    await expect(scan).resolves.toBe("done");
    await vi.advanceTimersByTimeAsync(CONNECTION_SCAN_SLOT_RENEW_INTERVAL_MS * 3);
    expect(connectionAccessService.renewJobSlot).toHaveBeenCalledTimes(3);
    expect(connectionAccessService.releaseJobSlot).toHaveBeenCalledTimes(1);
  });

  test("stops renewing when the scan fails", async () => {
    const { connectionAccessService, deps } = slotDeps();
    const scan = withConnectionScanSlot("connection-1", AppConnectionProvider.AWS, deps, async () => {
      throw new Error("scan failed");
    });

    await expect(scan).rejects.toThrow("scan failed");
    await vi.advanceTimersByTimeAsync(CONNECTION_SCAN_SLOT_RENEW_INTERVAL_MS * 3);
    expect(connectionAccessService.renewJobSlot).not.toHaveBeenCalled();
    expect(connectionAccessService.releaseJobSlot).toHaveBeenCalledTimes(1);
  });

  test("keeps the scan running when a renewal fails", async () => {
    const { connectionAccessService, deps } = slotDeps();
    connectionAccessService.renewJobSlot.mockRejectedValue(new Error("redis down"));
    const scan = withConnectionScanSlot("connection-1", AppConnectionProvider.AWS, deps, async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, CONNECTION_SCAN_SLOT_RENEW_INTERVAL_MS * 2 + 1);
      });
      return "done";
    });

    await vi.advanceTimersByTimeAsync(CONNECTION_SCAN_SLOT_RENEW_INTERVAL_MS * 2 + 1);
    await expect(scan).resolves.toBe("done");
    expect(connectionAccessService.renewJobSlot).toHaveBeenCalledTimes(2);
    expect(connectionAccessService.releaseJobSlot).toHaveBeenCalledTimes(1);
  });
});

describe("executeHostScan reads the job and its project where the scan was claimed", () => {
  const PRIMARY = "primary";
  const job = (connectionIds: string[]) => ({
    id: "discovery-1",
    name: "linux",
    projectId: "project-1",
    isActive: true,
    targetConfig: { connectionIds }
  });

  const scanWith = async ({
    jobOnPrimary,
    jobOnReplica,
    projectOnPrimary = { orgId: "org-1" }
  }: {
    jobOnPrimary: unknown;
    jobOnReplica: unknown;
    projectOnPrimary?: unknown;
  }) => {
    const recordScanOutcome = vi.fn();
    const scanned: string[] = [];
    const deps = {
      pkiDiscoveryConfigDAL: {
        findById: vi.fn(async (_id: string, tx?: unknown) => (tx === PRIMARY ? jobOnPrimary : jobOnReplica)),
        findByIdForShare: vi.fn().mockResolvedValue(jobOnPrimary),
        primaryNode: vi.fn(() => PRIMARY),
        transaction: vi.fn(async (write: (tx: unknown) => Promise<unknown>) => write("tx")),
        updateById: vi.fn(),
        recordScanOutcome
      },
      pkiDiscoveryScanHistoryDAL: {
        create: vi.fn().mockResolvedValue({ id: "history-1" }),
        updateById: vi.fn(),
        deleteById: vi.fn()
      },
      projectDAL: {
        findById: vi.fn(async (_id: string, tx?: unknown) => (tx === PRIMARY ? projectOnPrimary : undefined))
      },
      kmsDataKeyService: { getProjectCertificateKmsKeyId: vi.fn().mockResolvedValue("kms-1") },
      kmsKeyService: { encryptWithKmsKey: vi.fn().mockResolvedValue(vi.fn()) },
      connectionAccessService: {
        findByIds: vi.fn(async (ids: string[]) => ids.map((id) => ({ id, orgId: "org-1", name: id })))
      },
      telemetryService: { sendPostHogEvents: vi.fn() }
    } as unknown as THostScanDeps;
    const scan = executeHostScan(
      "discovery-1",
      {
        ...LINUX_SERVER_SCAN,
        scanConnection: async (connection) => {
          if (connection) scanned.push(connection.id);
          return { issues: [] };
        }
      },
      deps
    );
    return { scan, scanned, recordScanOutcome };
  };

  test("scans a job the replica hasn't received yet", async () => {
    const { scan, scanned } = await scanWith({ jobOnPrimary: job(["connection-a"]), jobOnReplica: undefined });

    await scan;

    expect(scanned).toEqual(["connection-a"]);
  });

  test("scans the target saved after the claim, not the replica's older one", async () => {
    const { scan, scanned } = await scanWith({
      jobOnPrimary: job(["connection-b"]),
      jobOnReplica: job(["connection-a"])
    });

    await scan;

    expect(scanned).toEqual(["connection-b"]);
  });

  test("fails a job scheduled for deletion with its project, with a reason a user can read", async () => {
    const { scan, recordScanOutcome } = await scanWith({
      jobOnPrimary: job(["connection-a"]),
      jobOnReplica: job(["connection-a"]),
      projectOnPrimary: null
    });

    await expect(scan).rejects.toThrow();
    expect(recordScanOutcome).toHaveBeenLastCalledWith(
      "discovery-1",
      { claimedAt: undefined },
      expect.objectContaining({
        lastScanStatus: PkiDiscoveryScanStatus.Failed,
        lastScanMessage: "The scan did not run because this discovery job is scheduled for deletion."
      }),
      "tx"
    );
  });
});

describe("executeHostScan write concurrency", () => {
  test("a scan type that sets no write concurrency writes one connection at a time", async () => {
    const connectionIds = ["connection-a", "connection-b", "connection-c"];
    const job = {
      id: "discovery-1",
      name: "linux",
      projectId: "project-1",
      isActive: true,
      targetConfig: { connectionIds }
    };
    const deps = {
      pkiDiscoveryConfigDAL: {
        findById: vi.fn().mockResolvedValue(job),
        findByIdForShare: vi.fn().mockResolvedValue(job),
        primaryNode: vi.fn(() => "primary"),
        transaction: vi.fn(async (write: (tx: unknown) => Promise<unknown>) => write("tx")),
        updateById: vi.fn(),
        recordScanOutcome: vi.fn()
      },
      pkiDiscoveryScanHistoryDAL: {
        create: vi.fn().mockResolvedValue({ id: "history-1" }),
        updateById: vi.fn(),
        deleteById: vi.fn()
      },
      projectDAL: { findById: vi.fn().mockResolvedValue({ orgId: "org-1" }) },
      kmsDataKeyService: { getProjectCertificateKmsKeyId: vi.fn().mockResolvedValue("kms-1") },
      kmsKeyService: { encryptWithKmsKey: vi.fn().mockResolvedValue(vi.fn()) },
      connectionAccessService: {
        findByIds: vi.fn(async (ids: string[]) => ids.map((id) => ({ id, orgId: "org-1", name: id })))
      },
      telemetryService: { sendPostHogEvents: vi.fn() }
    } as unknown as THostScanDeps;
    let inFlight = 0;
    let peak = 0;
    const write = async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      const { promise, resolve } = Promise.withResolvers<void>();
      setImmediate(resolve);
      await promise;
      inFlight -= 1;
    };

    await executeHostScan(
      "discovery-1",
      {
        ...LINUX_SERVER_SCAN,
        scanConnection: async (_connection, _label, run) => {
          await run.writeLimit(write);
          return { issues: [] };
        }
      },
      deps
    );

    expect(peak).toBe(1);
  });
});
