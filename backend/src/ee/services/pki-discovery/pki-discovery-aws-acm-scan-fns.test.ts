import * as x509 from "@peculiar/x509";
import pLimit from "p-limit";
import type { Mock } from "vitest";

import { TPkiDiscoveryConfigs } from "@app/db/schemas";
import { AppConnectionProvider, AWSRegion } from "@app/domains/platform/app-connections/ce/module";
import { BadRequestError } from "@app/lib/errors";
import { CrlReason } from "@app/services/certificate/certificate-types";

import {
  isCompleteAcmPair,
  TAcmAccountSession,
  TAcmCertificate,
  TAcmPairCompleteness,
  TAcmPairSnapshot,
  TAcmReader,
  TCompleteAcmPairSnapshot
} from "./pki-discovery-aws-acm-reader";
import {
  ACM_REGION_CONCURRENCY,
  acmPairStillScanned,
  AWS_ACM_SCAN,
  computeAwsAcmFingerprint,
  installationTypeForArn,
  planAcmInstallations,
  scanAwsAcmConnection,
  selectAcmInstallationsToRemove,
  widensAwsAcmRegions
} from "./pki-discovery-aws-acm-scan-fns";
import {
  buildHostScanMessage,
  executeHostScan,
  TAppConnectionRow,
  THostScanDeps,
  THostScanOutcome,
  THostScanRun
} from "./pki-discovery-host-scan-fns";
import { TPkiDiscoveryScannedTarget } from "./pki-discovery-scan-run-fns";
import { AwsAcmTargetConfigSchema } from "./pki-discovery-schemas";
import {
  PkiCloudLocationKind,
  PkiDiscoveryScanStatus,
  PkiInstallationLocationType,
  PkiInstallationType,
  TAwsAcmTargetConfig
} from "./pki-discovery-types";

const hostScan = vi.hoisted(() => ({ importCertificateChain: vi.fn(), upsertInstallationWithLinks: vi.fn() }));
const acmReader = vi.hoisted(() => ({ openAcmAccountSession: vi.fn(), readAcmPair: vi.fn() }));
vi.mock("./pki-discovery-aws-acm-reader", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pki-discovery-aws-acm-reader")>()),
  ACM_READER: acmReader
}));
vi.mock("./pki-discovery-host-scan-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pki-discovery-host-scan-fns")>()),
  ...hostScan
}));
vi.mock("@app/lib/logger", () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));
vi.mock("@app/lib/delay", () => ({ delay: vi.fn().mockResolvedValue(undefined) }));

const ACCOUNT = "111122223333";
const CONNECTION_ID = "5d1e3f0a-2b4c-4d6e-8f10-2a3b4c5d6e7f";
const SECOND_CONNECTION_ID = "6e2f4a1b-3c5d-4e7f-9a21-3b4c5d6e7f80";
const THIRD_CONNECTION_ID = "7f3a5b2c-4d6e-4f80-8b32-4c5d6e7f8091";
const ALB = `arn:aws:elasticloadbalancing:us-east-1:${ACCOUNT}:loadbalancer/app/web/50dc6c495c0c9188`;
const CLOUDFRONT = `arn:aws:cloudfront::${ACCOUNT}:distribution/E2QWRUHAPOMQZL`;

const certArn = (id: string, region: string = AWSRegion.US_EAST_1) =>
  `arn:aws:acm:${region}:${ACCOUNT}:certificate/${id}`;

let PEM = "";
beforeAll(async () => {
  const keys = await globalThis.crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify"
  ]);
  const certificate = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: "01",
    name: "CN=shop.example.com",
    notBefore: new Date("2026-01-01"),
    notAfter: new Date("2027-01-01"),
    keys,
    signingAlgorithm: { name: "ECDSA", hash: "SHA-256" }
  });
  PEM = certificate.toString("pem");
});

const cert = (id: string, overrides: Partial<TAcmCertificate> = {}): TAcmCertificate => ({
  arn: certArn(id),
  domainName: "shop.example.com",
  inUseBy: [],
  identity: null,
  revocation: null,
  pem: PEM,
  chainPem: null,
  ...overrides
});

const snapshot = (
  certificates: TAcmCertificate[],
  completeness: TAcmPairCompleteness = { kind: "complete" },
  region: AWSRegion = AWSRegion.US_EAST_1
): TAcmPairSnapshot => ({
  accountId: ACCOUNT,
  region,
  connectionId: CONNECTION_ID,
  certificates,
  completeness,
  notes: []
});

const completeSnapshot = (certificates: TAcmCertificate[]) => snapshot(certificates) as TCompleteAcmPairSnapshot;

const IMPORTED_A = new Map([[certArn("a"), { kind: "imported" as const, certificateId: "c1" }]]);

const session: TAcmAccountSession = {
  connectionId: CONNECTION_ID,
  accountId: ACCOUNT,
  createClient: () => {
    throw new Error("the reader is faked");
  },
  renew: async () => {},
  areCredentialsRejected: async () => false
};

type TFakeReader = {
  openAcmAccountSession: Mock<TAcmReader["openAcmAccountSession"]>;
  readAcmPair: Mock<TAcmReader["readAcmPair"]>;
};

const fakeReader = (byRegion: Partial<Record<AWSRegion, TAcmPairSnapshot>>): TFakeReader => ({
  openAcmAccountSession: vi.fn<TAcmReader["openAcmAccountSession"]>(async ({ connection }) => ({
    ...session,
    connectionId: connection.id
  })),
  readAcmPair: vi.fn<TAcmReader["readAcmPair"]>(
    async (_session: TAcmAccountSession, region: AWSRegion) => byRegion[region] ?? snapshot([], undefined, region)
  )
});

// Routes the mocked ACM_READER to the fake, so its calls are recorded on the fake.
const installReader = (reader: TFakeReader) => {
  acmReader.openAcmAccountSession.mockImplementation((...args: Parameters<TAcmReader["openAcmAccountSession"]>) =>
    reader.openAcmAccountSession(...args)
  );
  acmReader.readAcmPair.mockImplementation((...args: Parameters<TAcmReader["readAcmPair"]>) =>
    reader.readAcmPair(...args)
  );
  return reader;
};

type TJob = { isActive: boolean; targetConfig: TAwsAcmTargetConfig } | undefined;

const setup = (
  options: {
    regions?: AWSRegion[];
    job?: TJob;
    jobForShare?: TJob;
    existing?: { id: string; arn: string | null }[];
    claimSlot?: boolean;
    connectionDeleted?: boolean;
    connectionIds?: string[];
  } = {}
) => {
  const {
    regions = [AWSRegion.US_EAST_1],
    existing = [],
    claimSlot = true,
    connectionDeleted = false,
    connectionIds = [CONNECTION_ID]
  } = options;
  const job = "job" in options ? options.job : { isActive: true, targetConfig: { connectionIds, regions } };
  const jobForShare = "jobForShare" in options ? options.jobForShare : job;
  const connection = connectionDeleted
    ? undefined
    : { id: CONNECTION_ID, orgId: "org-1", app: AppConnectionProvider.AWS, name: "prod-aws" };
  const deleteByIds = vi.fn(
    async (
      _projectId: string,
      ids: string[],
      batch: {
        removableInBatch: (ids: string[], tx: unknown) => Promise<string[]>;
        onBatchDeleted: (rows: { id: string; name: string }[]) => Promise<void>;
      }
    ) => {
      const rows = (await batch.removableInBatch(ids, "tx")).map((id) => ({ id, name: id }));
      await batch.onBatchDeleted(rows);
      return rows;
    }
  );
  const deps = {
    pkiDiscoveryConfigDAL: {
      findById: vi.fn().mockResolvedValue(job),
      findByIdForShare: vi.fn().mockResolvedValue(jobForShare)
    },
    pkiCertificateInstallationDAL: {
      primaryNode: vi.fn().mockReturnValue("primary"),
      findAwsAcmInstallations: vi.fn().mockResolvedValue(existing),
      deleteByIds
    },
    certificateDAL: { updateById: vi.fn(), update: vi.fn() },
    connectionAccessService: {
      reveal: vi.fn(async (id: string) => connection && { ...connection, id }),
      tryClaimJobSlot: vi.fn().mockResolvedValue(claimSlot),
      releaseJobSlot: vi.fn().mockResolvedValue(undefined)
    },
    instanceConfigService: {},
    auditLogService: { createAuditLog: vi.fn() }
  } as unknown as THostScanDeps;
  const run = {
    discoveryId: "discovery-1",
    discoveryName: "acm",
    projectId: "project-1",
    orgId: "org-1",
    targetConfig: { connectionIds, regions },
    ctx: { projectId: "project-1", scanTime: new Date("2026-12-18T00:00:00Z"), importsByFingerprint: new Map() },
    writeLimit: (write: () => Promise<unknown>) => write(),
    certificateIds: new Set<string>(),
    installationIds: new Set<string>(),
    removedInstallationIds: new Set<string>()
  } as unknown as THostScanRun<TAwsAcmTargetConfig>;
  const scan = (reader: TFakeReader) => {
    installReader(reader);
    return scanAwsAcmConnection(connection as unknown as TAppConnectionRow, "prod-aws", run, deps);
  };
  const scanAs = (connectionId: string, label: string, reader: TFakeReader) => {
    installReader(reader);
    return scanAwsAcmConnection({ ...connection, id: connectionId } as unknown as TAppConnectionRow, label, run, deps);
  };
  return { deps, run, scan, scanAs, deleteByIds };
};

const settled = () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
};

const messageOf = (outcome: THostScanOutcome) => buildHostScanMessage([outcome]) ?? "";

const upsertCalls = () =>
  hostScan.upsertInstallationWithLinks.mock.calls.map(
    ([input]) => input as Record<string, unknown> & { locationDetails: Record<string, unknown> }
  );

beforeEach(() => {
  vi.clearAllMocks();
  let next = 0;
  hostScan.importCertificateChain.mockImplementation(async () => {
    next += 1;
    return { kind: "imported", certificateId: `certificate-${next}`, insertedStatus: "active" };
  });
  hostScan.upsertInstallationWithLinks.mockImplementation(
    async ({ fingerprint }: { fingerprint: string }) => `installation-${fingerprint.slice(0, 8)}`
  );
});

describe("scanAwsAcmConnection outcome", () => {
  test("a connection deleted before the scan fails with every region counted", async () => {
    const { scan } = setup({ regions: [AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1], connectionDeleted: true });

    const outcome = await scan(fakeReader({}));

    expect(outcome).toEqual({
      issues: [],
      scannedTargets: [
        { connectionName: "prod-aws", accountId: null, region: AWSRegion.US_EAST_1, status: "failed" },
        { connectionName: "prod-aws", accountId: null, region: AWSRegion.EU_WEST_1, status: "failed" }
      ],
      failure: { label: "prod-aws", message: "The AWS connection no longer exists" }
    });
  });

  test("lists each region it covered under the account, with how far each one was read", async () => {
    const regions = [AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1, AWSRegion.AP_EAST_1, AWSRegion.US_WEST_2];
    const { scan } = setup({ regions });
    const reader = fakeReader({
      [AWSRegion.US_EAST_1]: snapshot([cert("a")]),
      [AWSRegion.EU_WEST_1]: snapshot([], { kind: "partial", reason: "listing stopped" }, AWSRegion.EU_WEST_1),
      [AWSRegion.AP_EAST_1]: snapshot([], { kind: "failed", reason: "region not enabled" }, AWSRegion.AP_EAST_1)
    });
    const read = reader.readAcmPair.getMockImplementation()!;
    reader.readAcmPair.mockImplementation(async (readSession: TAcmAccountSession, region: AWSRegion) => {
      if (region === AWSRegion.US_WEST_2) throw new Error("socket hang up");
      return read(readSession, region, new Date());
    });

    const outcome = await scan(reader);

    expect(outcome.scannedTargets).toEqual([
      { connectionName: "prod-aws", accountId: ACCOUNT, region: AWSRegion.US_EAST_1, status: "complete" },
      { connectionName: "prod-aws", accountId: ACCOUNT, region: AWSRegion.EU_WEST_1, status: "partial" },
      { connectionName: "prod-aws", accountId: ACCOUNT, region: AWSRegion.AP_EAST_1, status: "failed" },
      { connectionName: "prod-aws", accountId: ACCOUNT, region: AWSRegion.US_WEST_2, status: "failed" }
    ]);
  });

  test("a failed account lookup fails every region with one reason and writes nothing", async () => {
    const { scan } = setup({ regions: [AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1] });
    const reader = fakeReader({});
    reader.openAcmAccountSession.mockRejectedValue(
      new BadRequestError({
        message: "AWS STS refused to let Infisical assume the AWS connection's role (AccessDenied)."
      })
    );

    const outcome = await scan(reader);

    expect(outcome.failure?.message).toMatch(/assume the AWS connection's role/);
    expect(outcome.scannedTargets).toHaveLength(2);
    expect(outcome.scannedTargets?.map(({ accountId, status }) => ({ accountId, status }))).toEqual([
      { accountId: null, status: "failed" },
      { accountId: null, status: "failed" }
    ]);
    expect(reader.readAcmPair).not.toHaveBeenCalled();
    expect(hostScan.upsertInstallationWithLinks).not.toHaveBeenCalled();
  });

  test("a connection busy with other jobs fails as busy", async () => {
    const { scan } = setup({ claimSlot: false });

    const outcome = await scan(fakeReader({}));

    expect(outcome.failure?.message).toMatch(/AWS connection is busy/);
  });

  test("fails only when every region failed, and otherwise notes the failed region by name", async () => {
    const regions = [AWSRegion.US_EAST_1, AWSRegion.AP_EAST_1];
    const notEnabled = snapshot(
      [],
      { kind: "failed", reason: "region not enabled for this account" },
      AWSRegion.AP_EAST_1
    );

    const mixed = await setup({ regions }).scan(
      fakeReader({ [AWSRegion.US_EAST_1]: snapshot([cert("a")]), [AWSRegion.AP_EAST_1]: notEnabled })
    );
    const allFailed = await setup({ regions }).scan(
      fakeReader({
        [AWSRegion.US_EAST_1]: snapshot([], { kind: "failed", reason: "region not enabled for this account" }),
        [AWSRegion.AP_EAST_1]: notEnabled
      })
    );

    expect(mixed.failure).toBeUndefined();
    expect(mixed.scannedTargets).toHaveLength(2);
    expect(messageOf(mixed)).toBe(
      "AWS Certificate Manager in ap-east-1 (prod-aws): region not enabled for this account"
    );
    expect(allFailed.failure).toEqual({
      label: "prod-aws",
      message: "AWS Certificate Manager could not be read in any region. region not enabled for this account"
    });
  });

  describe("when the job changed during the scan", () => {
    const regions = [AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1, AWSRegion.AP_EAST_1];
    const nowScanning = (still: AWSRegion[]) => ({
      isActive: true,
      targetConfig: { connectionIds: [CONNECTION_ID], regions: still }
    });
    const jobChanged =
      "The job changed while AWS Certificate Manager was being read, so Infisical ignored the results.";
    const refused = (region: AWSRegion) => snapshot([], { kind: "failed", reason: "access denied" }, region);

    test("fails when no region was saved, so the job can be scanned again at once", async () => {
      const { scan } = setup({ regions, job: nowScanning([AWSRegion.US_WEST_2]) });

      const outcome = await scan(fakeReader({}));

      expect(outcome.failure).toEqual({ label: "prod-aws", message: jobChanged });
      expect(messageOf(outcome)).toBe(`prod-aws: ${jobChanged}`);
      expect(outcome.scannedTargets).toHaveLength(3);
      expect(outcome.scannedTargets?.map(({ status }) => status)).toEqual(["ignored", "ignored", "ignored"]);
    });

    test("fails when the regions it did not ignore could not be read, and still says why", async () => {
      const { scan } = setup({ regions, job: nowScanning([AWSRegion.US_WEST_2]) });

      const outcome = await scan(fakeReader({ [AWSRegion.AP_EAST_1]: refused(AWSRegion.AP_EAST_1) }));

      expect(messageOf(outcome)).toBe(
        `prod-aws: ${jobChanged}; AWS Certificate Manager in ap-east-1 (prod-aws): access denied`
      );
      expect(outcome.scannedTargets?.map(({ status }) => status)).toEqual(["ignored", "ignored", "failed"]);
    });

    test.each([
      ["whole", snapshot([cert("a")])],
      ["in part", snapshot([cert("a")], { kind: "partial", reason: "listing stopped" })],
      ["whole and holds no certificates", snapshot([])]
    ])("does not fail when a region the job still scans was read %s", async (_label, saved) => {
      const { scan } = setup({ regions, job: nowScanning([AWSRegion.US_EAST_1]) });

      const outcome = await scan(
        fakeReader({ [AWSRegion.US_EAST_1]: saved, [AWSRegion.AP_EAST_1]: refused(AWSRegion.AP_EAST_1) })
      );

      expect(outcome.failure).toBeUndefined();
      expect(messageOf(outcome)).toMatch(/in eu-west-1 \(prod-aws\): The job changed/);
      expect(messageOf(outcome)).toContain("in ap-east-1 (prod-aws): access denied");
    });
  });

  test("never holds more snapshots than the region concurrency while writes are slow", async () => {
    const regions = [
      AWSRegion.US_EAST_1,
      AWSRegion.US_EAST_2,
      AWSRegion.US_WEST_1,
      AWSRegion.US_WEST_2,
      AWSRegion.EU_WEST_1,
      AWSRegion.EU_WEST_2
    ];
    const { run, scan } = setup({ regions });
    let inFlight = 0;
    let peak = 0;
    const reader = fakeReader({});
    reader.readAcmPair.mockImplementation(async (_session: TAcmAccountSession, region: AWSRegion) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      return snapshot([cert(region)], undefined, region);
    });
    const serial = pLimit(1);
    run.writeLimit = ((write: () => Promise<unknown>) =>
      serial(async () => {
        for (let tick = 0; tick < 20; tick += 1) {
          // eslint-disable-next-line no-await-in-loop
          await Promise.resolve();
        }
        const result = await write();
        inFlight -= 1;
        return result;
      })) as never;

    await scan(reader);

    expect(peak).toBeLessThanOrEqual(ACM_REGION_CONCURRENCY);
  });
});

describe("connections to one account in one run", () => {
  const connectionIds = [CONNECTION_ID, SECOND_CONNECTION_ID];

  // Each connection's read of a region returns what `reads` gives it, stamped with the connection.
  const readerBy = (
    reads: (connectionId: string, region: AWSRegion) => TAcmPairSnapshot | Promise<TAcmPairSnapshot>
  ) => {
    const reader = fakeReader({});
    reader.readAcmPair.mockImplementation(async (readSession: TAcmAccountSession, region: AWSRegion) => ({
      ...(await reads(readSession.connectionId, region)),
      connectionId: readSession.connectionId
    }));
    return reader;
  };
  const readsBy = (reader: { readAcmPair: Mock<TAcmReader["readAcmPair"]> }) =>
    reader.readAcmPair.mock.calls.map(([readSession, region]) => `${readSession.connectionId}:${region}`);

  test("a region read completely by one connection is not read or written again by the next, which reports it read through the first", async () => {
    const regions = [AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1];
    const { scanAs, deps, deleteByIds } = setup({
      regions,
      connectionIds,
      existing: [{ id: "deleted-cert", arn: certArn("gone") }]
    });
    const reader = readerBy((_connectionId, region) =>
      snapshot([cert(region, { arn: certArn("a", region), inUseBy: [ALB] })], undefined, region)
    );

    const first = await scanAs(CONNECTION_ID, "prod-aws", reader);
    const writesAfterFirst = vi.mocked(hostScan.upsertInstallationWithLinks).mock.calls.length;
    const second = await scanAs(SECOND_CONNECTION_ID, "prod-aws-2", reader);

    expect(readsBy(reader)).toEqual([`${CONNECTION_ID}:us-east-1`, `${CONNECTION_ID}:eu-west-1`]);
    expect(hostScan.upsertInstallationWithLinks).toHaveBeenCalledTimes(writesAfterFirst);
    expect(hostScan.importCertificateChain).toHaveBeenCalledTimes(2);
    expect(deps.pkiDiscoveryConfigDAL.findById).toHaveBeenCalledTimes(2);
    expect(deps.pkiCertificateInstallationDAL.findAwsAcmInstallations).toHaveBeenCalledTimes(2);
    expect(deleteByIds).toHaveBeenCalledTimes(2);
    expect(first.scannedTargets?.map(({ status }) => status)).toEqual(["complete", "complete"]);
    expect(second).toEqual({
      issues: [],
      placedIssues: [],
      scannedTargets: regions.map((region) => ({
        connectionName: "prod-aws-2",
        accountId: ACCOUNT,
        region,
        status: "complete",
        readBy: "prod-aws"
      }))
    });
    first.scannedTargets?.forEach((target) => expect(target).not.toHaveProperty("readBy"));
  });

  test("a complete read whose bodies could not be downloaded is read and imported again by a connection that can download them", async () => {
    const { scanAs } = setup({ connectionIds });
    const reader = readerBy((connectionId) =>
      connectionId === CONNECTION_ID
        ? {
            ...snapshot([cert("a", { pem: null })]),
            notes: ["1 certificate could not be downloaded, so they were not imported. Access denied."]
          }
        : snapshot([cert("a")])
    );

    await scanAs(CONNECTION_ID, "no-get-certificate", reader);
    const second = await scanAs(SECOND_CONNECTION_ID, "full-access", reader);

    expect(readsBy(reader)).toEqual([`${CONNECTION_ID}:us-east-1`, `${SECOND_CONNECTION_ID}:us-east-1`]);
    expect(hostScan.importCertificateChain).toHaveBeenCalledTimes(1);
    expect(second.scannedTargets).toEqual([
      { connectionName: "full-access", accountId: ACCOUNT, region: AWSRegion.US_EAST_1, status: "complete" }
    ]);
  });

  test("a connection that reuses another's read names that connection, so its status never claims a read it did not do", async () => {
    const reads = (connectionId: string) =>
      connectionId === CONNECTION_ID
        ? snapshot([cert("a")])
        : snapshot([], { kind: "failed", reason: "access denied" });
    const scanInOrder = async (order: [string, string][]) => {
      const { scanAs } = setup({ connectionIds });
      const reader = readerBy(reads);
      const targets: Record<string, TPkiDiscoveryScannedTarget | undefined> = {};
      for (const [id, label] of order) {
        // eslint-disable-next-line no-await-in-loop
        targets[label] = (await scanAs(id, label, reader)).scannedTargets?.[0];
      }
      return targets;
    };

    const healthyFirst = await scanInOrder([
      [CONNECTION_ID, "healthy"],
      [SECOND_CONNECTION_ID, "no-acm-access"]
    ]);
    const brokenFirst = await scanInOrder([
      [SECOND_CONNECTION_ID, "no-acm-access"],
      [CONNECTION_ID, "healthy"]
    ]);

    expect(healthyFirst["no-acm-access"]).toMatchObject({ status: "complete", readBy: "healthy" });
    expect(brokenFirst["no-acm-access"]).toMatchObject({ status: "failed" });
    expect(brokenFirst["no-acm-access"]).not.toHaveProperty("readBy");
    expect(brokenFirst.healthy).toMatchObject({ status: "complete" });
    expect(brokenFirst.healthy).not.toHaveProperty("readBy");
  });

  test.each([
    [
      "a cleanup that failed",
      (deps: THostScanDeps) =>
        vi
          .mocked(deps.pkiCertificateInstallationDAL.findAwsAcmInstallations)
          .mockRejectedValueOnce(new Error("db blip"))
    ],
    [
      "an installation that could not be saved",
      () => hostScan.upsertInstallationWithLinks.mockRejectedValueOnce(new Error("db blip"))
    ]
  ])("%s on a complete read is retried by the next connection's own read and write", async (_label, fail) => {
    const { scanAs, deps, deleteByIds } = setup({ connectionIds, existing: [{ id: "gone", arn: certArn("gone") }] });
    fail(deps);
    const reader = readerBy(() => snapshot([cert("a")]));

    const first = await scanAs(CONNECTION_ID, "prod-aws", reader);
    const second = await scanAs(SECOND_CONNECTION_ID, "prod-aws-2", reader);

    expect(messageOf(first)).not.toMatch(/try (the scan )?again/i);
    expect(readsBy(reader)).toHaveLength(2);
    expect(deleteByIds).toHaveBeenCalled();
    expect(second.scannedTargets?.[0]).not.toHaveProperty("readBy");
  });

  describe("through the real certificate import", () => {
    const useRealImport = async (deps: THostScanDeps, run: THostScanRun<TAwsAcmTargetConfig>) => {
      const actual = await vi.importActual<typeof import("./pki-discovery-host-scan-fns")>(
        "./pki-discovery-host-scan-fns"
      );
      hostScan.importCertificateChain.mockImplementation(actual.importCertificateChain);
      const transaction = vi.fn((write: (tx: unknown) => unknown) => write("tx"));
      Object.assign(deps.certificateDAL, {
        findOneLiveFirst: vi.fn().mockResolvedValue(undefined),
        primaryNode: vi.fn(),
        create: vi.fn().mockResolvedValue({ id: "cert-saved" }),
        transaction
      });
      Object.assign(deps, { certificateBodyDAL: { create: vi.fn() } });
      Object.assign(run.ctx, {
        kmsEncryptor: vi.fn().mockResolvedValue({ cipherTextBlob: Buffer.from("encrypted") }),
        importStandaloneCaCertificates: false
      });
      return { transaction };
    };

    test("a certificate the first connection could not save is saved and linked by the next connection's write", async () => {
      const { scanAs, deps, run } = setup({ connectionIds });
      const { transaction } = await useRealImport(deps, run);
      transaction.mockRejectedValueOnce(new Error("could not obtain a database connection"));
      const reader = readerBy(() => snapshot([cert("a")]));

      const first = await scanAs(CONNECTION_ID, "prod-aws", reader);
      const second = await scanAs(SECOND_CONNECTION_ID, "prod-aws-2", reader);

      expect(messageOf(first)).toBe(
        "AWS Certificate Manager in us-east-1 (prod-aws): Infisical read 1 certificate, but it could not be saved. The next scan reads it again."
      );
      expect(messageOf(second)).toBe("");
      expect(
        upsertCalls()
          .filter(({ locationDetails }) => locationDetails.kind === PkiCloudLocationKind.AwsAcmCertificate)
          .at(-1)
      ).toMatchObject({ certificateIds: ["cert-saved"], replaceCertificateLinks: true });
      expect([...run.certificateIds]).toEqual(["cert-saved"]);
    });

    test("a certificate body Infisical cannot parse is blamed on the body", async () => {
      const { scan, deps, run } = setup();
      await useRealImport(deps, run);

      const outcome = await scan(
        fakeReader({
          [AWSRegion.US_EAST_1]: snapshot([
            cert("a", { pem: "-----BEGIN CERTIFICATE-----\nbm90IGEgY2VydGlmaWNhdGU=\n-----END CERTIFICATE-----" })
          ])
        })
      );

      expect(messageOf(outcome)).toBe(
        "AWS Certificate Manager in us-east-1 (prod-aws): Infisical could not read the certificate body of 1 certificate, so it was not imported."
      );
      expect(deps.certificateDAL.findOneLiveFirst).not.toHaveBeenCalled();
    });
  });

  test("a partial read is read again by the next connection, whose complete read is the one that removes", async () => {
    const { scanAs, deleteByIds, run } = setup({
      connectionIds,
      existing: [{ id: "deleted-cert", arn: certArn("gone") }]
    });
    const reader = readerBy((connectionId) =>
      connectionId === CONNECTION_ID
        ? snapshot([cert("a")], { kind: "partial", reason: "1 certificate could not be read." })
        : snapshot([cert("a")])
    );

    const first = await scanAs(CONNECTION_ID, "prod-aws", reader);
    const second = await scanAs(SECOND_CONNECTION_ID, "prod-aws-2", reader);
    const third = await scanAs(THIRD_CONNECTION_ID, "prod-aws-3", reader);

    expect(readsBy(reader)).toEqual([`${CONNECTION_ID}:us-east-1`, `${SECOND_CONNECTION_ID}:us-east-1`]);
    expect(deleteByIds).toHaveBeenCalledTimes(1);
    expect([...run.removedInstallationIds]).toEqual(["deleted-cert"]);
    expect(first.scannedTargets?.[0].status).toBe("partial");
    expect(second.scannedTargets?.[0].status).toBe("complete");
    expect(third.scannedTargets?.[0].status).toBe("complete");
  });

  test("a failed read is read again by the next connection", async () => {
    const { scanAs } = setup({ connectionIds });
    const reader = readerBy((connectionId) =>
      connectionId === CONNECTION_ID ? snapshot([], { kind: "failed", reason: "access denied" }) : snapshot([cert("a")])
    );

    await scanAs(CONNECTION_ID, "prod-aws", reader);
    const second = await scanAs(SECOND_CONNECTION_ID, "prod-aws-2", reader);

    expect(readsBy(reader)).toHaveLength(2);
    expect(second.scannedTargets?.[0].status).toBe("complete");
  });

  test("a connection reaching a region another is reading waits for it, and reads only if that read was not complete", async () => {
    const { scanAs, deleteByIds } = setup({
      connectionIds: [CONNECTION_ID, SECOND_CONNECTION_ID, THIRD_CONNECTION_ID],
      existing: [{ id: "deleted-cert", arn: certArn("gone") }]
    });
    const firstRead = Promise.withResolvers<TAcmPairSnapshot>();
    const reader = readerBy((connectionId) =>
      connectionId === CONNECTION_ID ? firstRead.promise : snapshot([cert("a")])
    );

    const scans = Promise.all([
      scanAs(CONNECTION_ID, "prod-aws", reader),
      scanAs(SECOND_CONNECTION_ID, "prod-aws-2", reader),
      scanAs(THIRD_CONNECTION_ID, "prod-aws-3", reader)
    ]);
    await settled();
    expect(readsBy(reader)).toEqual([`${CONNECTION_ID}:us-east-1`]);

    firstRead.resolve(snapshot([cert("a")], { kind: "partial", reason: "1 certificate could not be read." }));
    const [first, second, third] = await scans;

    expect(readsBy(reader)).toEqual([`${CONNECTION_ID}:us-east-1`, `${SECOND_CONNECTION_ID}:us-east-1`]);
    expect(deleteByIds).toHaveBeenCalledTimes(1);
    expect([first, second, third].map((outcome) => outcome.scannedTargets?.[0].status)).toEqual([
      "partial",
      "complete",
      "complete"
    ]);
  });

  test("a connection waiting on a complete read in progress reuses it without reading", async () => {
    const { scanAs, deleteByIds } = setup({ connectionIds, existing: [{ id: "deleted-cert", arn: certArn("gone") }] });
    const firstRead = Promise.withResolvers<TAcmPairSnapshot>();
    const reader = readerBy(() => firstRead.promise);

    const scans = Promise.all([
      scanAs(CONNECTION_ID, "prod-aws", reader),
      scanAs(SECOND_CONNECTION_ID, "prod-aws-2", reader)
    ]);
    await settled();
    firstRead.resolve(snapshot([cert("a")]));
    await scans;

    expect(readsBy(reader)).toEqual([`${CONNECTION_ID}:us-east-1`]);
    expect(deleteByIds).toHaveBeenCalledTimes(1);
  });

  test("a complete read whose connection left the job still writes and removes while another connection to the account remains", async () => {
    const { scanAs, deleteByIds } = setup({
      connectionIds,
      job: { isActive: true, targetConfig: { connectionIds: [SECOND_CONNECTION_ID], regions: [AWSRegion.US_EAST_1] } },
      existing: [{ id: "deleted-cert", arn: certArn("gone") }]
    });
    const firstRead = Promise.withResolvers<TAcmPairSnapshot>();
    const reader = readerBy(() => firstRead.promise);

    const scans = Promise.all([
      scanAs(CONNECTION_ID, "prod-aws", reader),
      scanAs(SECOND_CONNECTION_ID, "prod-aws-2", reader)
    ]);
    await settled();
    firstRead.resolve(snapshot([cert("a")]));
    await scans;

    expect(readsBy(reader)).toEqual([`${CONNECTION_ID}:us-east-1`]);
    expect(hostScan.upsertInstallationWithLinks).toHaveBeenCalled();
    expect(deleteByIds).toHaveBeenCalledTimes(1);
  });

  test("a read skipped because the job dropped the account's only connection so far is read again by the next one", async () => {
    const { scanAs, deps } = setup({
      connectionIds,
      job: { isActive: true, targetConfig: { connectionIds: [SECOND_CONNECTION_ID], regions: [AWSRegion.US_EAST_1] } }
    });
    const reader = readerBy(() => snapshot([cert("a")]));

    const first = await scanAs(CONNECTION_ID, "prod-aws", reader);
    await scanAs(SECOND_CONNECTION_ID, "prod-aws-2", reader);

    expect(messageOf(first)).toMatch(/The job changed/);
    expect(readsBy(reader)).toHaveLength(2);
    expect(deps.pkiDiscoveryConfigDAL.findById).toHaveBeenCalledTimes(2);
    expect(hostScan.upsertInstallationWithLinks).toHaveBeenCalled();
  });

  test("a connection dropped from the job fails alone, and does not fail for a region another connection saved", async () => {
    const { scanAs } = setup({
      regions: [AWSRegion.US_EAST_1],
      connectionIds,
      job: { isActive: true, targetConfig: { connectionIds: [SECOND_CONNECTION_ID], regions: [AWSRegion.US_EAST_1] } }
    });
    const reader = readerBy(() => snapshot([cert("a")]));

    const dropped = await scanAs(CONNECTION_ID, "dropped", reader);
    const kept = await scanAs(SECOND_CONNECTION_ID, "kept", reader);
    const reusing = await scanAs(CONNECTION_ID, "dropped", reader);

    expect(dropped.failure?.message).toMatch(/The job changed/);
    expect(kept.failure).toBeUndefined();
    expect(reusing.failure).toBeUndefined();
    expect(reusing.scannedTargets?.[0]).toMatchObject({ status: "complete", readBy: "kept" });
  });

  test("a region whose only problem is a serial number held elsewhere is not read again by the next connection", async () => {
    const { scanAs } = setup({ connectionIds });
    hostScan.importCertificateChain.mockResolvedValue({ kind: "duplicateSerial" });
    const reader = readerBy(() => snapshot([cert("a")]));

    const first = await scanAs(CONNECTION_ID, "prod-aws", reader);
    const second = await scanAs(SECOND_CONNECTION_ID, "prod-aws-2", reader);

    expect(messageOf(first)).toContain("Infisical already has another certificate with the same serial number");
    expect(readsBy(reader)).toEqual([`${CONNECTION_ID}:us-east-1`]);
    expect(second.scannedTargets?.[0]).toMatchObject({ status: "complete", readBy: "prod-aws" });
  });

  test("a region whose only problem is a certificate body no attempt can read is not read again by the next connection", async () => {
    const { scanAs } = setup({ connectionIds });
    hostScan.importCertificateChain.mockResolvedValue({ kind: "unreadable" });
    const reader = readerBy(() => snapshot([cert("a")]));

    await scanAs(CONNECTION_ID, "prod-aws", reader);
    const second = await scanAs(SECOND_CONNECTION_ID, "prod-aws-2", reader);

    expect(readsBy(reader)).toEqual([`${CONNECTION_ID}:us-east-1`]);
    expect(second.scannedTargets?.[0]).toMatchObject({ readBy: "prod-aws" });
  });

  test("connections to different accounts each read their own regions", async () => {
    const { scanAs } = setup({ connectionIds });
    const reader = readerBy(() => snapshot([cert("a")]));
    reader.openAcmAccountSession.mockImplementation(async ({ connection }) => ({
      ...session,
      connectionId: connection.id,
      accountId: connection.id === CONNECTION_ID ? ACCOUNT : "999988887777"
    }));

    await scanAs(CONNECTION_ID, "prod-aws", reader);
    await scanAs(SECOND_CONNECTION_ID, "other-aws", reader);

    expect(readsBy(reader)).toHaveLength(2);
  });

  test("a body read again by a connection that waited on a partial read is parsed once, so the import sees the same leaf", async () => {
    const { scanAs } = setup({ connectionIds });
    const firstRead = Promise.withResolvers<TAcmPairSnapshot>();
    const reader = readerBy((connectionId) =>
      connectionId === CONNECTION_ID ? firstRead.promise : snapshot([cert("a")])
    );

    const scans = Promise.all([
      scanAs(CONNECTION_ID, "prod-aws", reader),
      scanAs(SECOND_CONNECTION_ID, "prod-aws-2", reader)
    ]);
    await settled();
    firstRead.resolve(snapshot([cert("a")], { kind: "partial", reason: "1 certificate could not be read." }));
    await scans;

    const [[firstChain], [secondChain]] = vi.mocked(hostScan.importCertificateChain).mock.calls as [Buffer[]][];
    expect(secondChain[0]).toBe(firstChain[0]);
  });

  test("a partial read with no connection waiting on it keeps no parsed bodies for the rest of the run", async () => {
    const { scanAs } = setup({ connectionIds });
    const reader = readerBy((connectionId) =>
      connectionId === CONNECTION_ID
        ? snapshot([cert("a")], { kind: "partial", reason: "1 certificate could not be read." })
        : snapshot([cert("a")])
    );

    await scanAs(CONNECTION_ID, "prod-aws", reader);
    await scanAs(SECOND_CONNECTION_ID, "prod-aws-2", reader);

    const [[firstChain], [secondChain]] = vi.mocked(hostScan.importCertificateChain).mock.calls as [Buffer[]][];
    expect(secondChain[0]).not.toBe(firstChain[0]);
  });
});

describe("writing a region", () => {
  test("an ALB serving three certificates is one load balancer linked to all three, plus a row per certificate", async () => {
    const { scan } = setup();

    await scan(
      fakeReader({ [AWSRegion.US_EAST_1]: snapshot(["a", "b", "c"].map((id) => cert(id, { inUseBy: [ALB] }))) })
    );

    const calls = upsertCalls();
    expect(calls).toHaveLength(4);
    const alb = calls.find(({ locationDetails }) => locationDetails.arn === ALB);
    expect(alb).toMatchObject({
      locationType: PkiInstallationLocationType.Cloud,
      installationType: PkiInstallationType.LoadBalancer,
      certificateIds: ["certificate-1", "certificate-2", "certificate-3"],
      replaceCertificateLinks: true,
      locationDetails: {
        kind: PkiCloudLocationKind.AwsResource,
        accountId: ACCOUNT,
        region: "us-east-1",
        awsService: "elasticloadbalancing"
      }
    });
    calls
      .filter(({ locationDetails }) => locationDetails.arn !== ALB)
      .forEach((call) =>
        expect(call).toMatchObject({
          installationType: PkiInstallationType.Unknown,
          locationDetails: { kind: PkiCloudLocationKind.AwsAcmCertificate, awsService: "acm" }
        })
      );
  });

  test("an SNI group where one certificate failed to import only adds links", async () => {
    hostScan.importCertificateChain
      .mockResolvedValueOnce({ kind: "imported", certificateId: "certificate-a", insertedStatus: "active" })
      .mockResolvedValueOnce({ kind: "unreadable" });
    const { scan } = setup();

    const outcome = await scan(
      fakeReader({ [AWSRegion.US_EAST_1]: snapshot(["a", "b"].map((id) => cert(id, { inUseBy: [ALB] }))) })
    );

    const alb = upsertCalls().find(({ locationDetails }) => locationDetails.arn === ALB);
    expect(alb).toMatchObject({
      certificateIds: ["certificate-a"],
      replaceCertificateLinks: false,
      refreshOnly: false
    });
    expect(messageOf(outcome)).toMatch(/Infisical could not read the certificate body of 1 certificate/);
  });

  test("a serial number held elsewhere names the certificate, without retry advice or who holds the number", async () => {
    hostScan.importCertificateChain
      .mockResolvedValueOnce({ kind: "duplicateSerial" })
      .mockResolvedValueOnce({ kind: "notSaved" });
    const { scan } = setup();

    const outcome = await scan(
      fakeReader({
        [AWSRegion.US_EAST_1]: snapshot([cert("7c1e3a5f-1234", { domainName: "api.acme.com" }), cert("b")])
      })
    );

    const [duplicate, notSaved, ...others] = outcome.placedIssues?.map(({ reason }) => reason) ?? [];
    expect(duplicate).toBe(
      "Infisical couldn't add api.acme.com (7c1e3a5f), because Infisical already has another certificate with the same serial number."
    );
    expect(notSaved).toBe("Infisical read 1 certificate, but it could not be saved. The next scan reads it again.");
    expect(others).toEqual([]);
  });

  test.each([
    [
      "duplicateSerial",
      "Infisical couldn't add these certificates, because Infisical already has another certificate with the same serial number as each of them: shop.example.com (0), shop.example.com (1), 2, shop.example.com (3), shop.example.com (4) and 2 more."
    ],
    [
      "deletedFromInventory",
      "Infisical didn't add these certificates, because they were deleted from the inventory: shop.example.com (0), shop.example.com (1), 2, shop.example.com (3), shop.example.com (4) and 2 more."
    ]
  ])("several certificates refused as %s are one note that names the first five", async (kind, note) => {
    hostScan.importCertificateChain.mockResolvedValue({ kind });
    const { scan, run } = setup();

    const outcome = await scan(
      fakeReader({
        [AWSRegion.US_EAST_1]: snapshot(
          Array.from({ length: 7 }, (_, i) => cert(`${i}`, i === 2 ? { domainName: null } : {}))
        )
      })
    );

    expect(outcome.placedIssues?.map(({ reason }) => reason)).toEqual([note]);
    expect(run.certificateIds.size).toBe(0);
  });

  test("a certificate that could not be downloaded is not imported and only refreshes rows that exist", async () => {
    const { scan } = setup();

    await scan(fakeReader({ [AWSRegion.US_EAST_1]: snapshot([cert("a", { pem: null, inUseBy: [ALB] })]) }));

    expect(hostScan.importCertificateChain).not.toHaveBeenCalled();
    expect(upsertCalls()).toHaveLength(2);
    upsertCalls().forEach((call) =>
      expect(call).toMatchObject({ certificateIds: [], refreshOnly: true, replaceCertificateLinks: false })
    );
  });

  test("imports every certificate through the shared import path, and leaves the status of one ACM did not revoke alone", async () => {
    const { scan, deps } = setup();

    await scan(
      fakeReader({
        [AWSRegion.US_EAST_1]: snapshot([cert("e"), cert("i")])
      })
    );

    expect(deps.certificateDAL.updateById).not.toHaveBeenCalled();
    expect(deps.certificateDAL.update).not.toHaveBeenCalled();
    expect(hostScan.importCertificateChain).toHaveBeenCalledTimes(2);
    expect(hostScan.importCertificateChain).toHaveBeenCalledWith(
      [expect.any(Buffer)],
      { awsAccountId: ACCOUNT, awsRegion: "us-east-1", acmCertificateArn: certArn("e") },
      expect.anything(),
      expect.anything(),
      undefined
    );
  });

  test("a partial region imports what it read and removes nothing", async () => {
    const { scan, deps, deleteByIds } = setup({ existing: [{ id: "old", arn: certArn("gone") }] });

    await scan(
      fakeReader({
        [AWSRegion.US_EAST_1]: snapshot([cert("a")], { kind: "partial", reason: "1 certificate could not be read." })
      })
    );

    expect(hostScan.upsertInstallationWithLinks).toHaveBeenCalled();
    expect(deps.pkiCertificateInstallationDAL.findAwsAcmInstallations).not.toHaveBeenCalled();
    expect(deleteByIds).not.toHaveBeenCalled();
  });

  test("a complete region removes rows gone from AWS, audits them and counts them, keeping what it saw", async () => {
    const { scan, run, deps, deleteByIds } = setup({
      existing: [
        { id: "kept", arn: certArn("a") },
        { id: "alb-kept", arn: ALB },
        { id: "deleted-cert", arn: certArn("gone") },
        { id: "deleted-alb", arn: `${ALB}-old` }
      ]
    });

    await scan(fakeReader({ [AWSRegion.US_EAST_1]: snapshot([cert("a", { inUseBy: [ALB] })]) }));

    expect(deps.pkiCertificateInstallationDAL.findAwsAcmInstallations).toHaveBeenCalledWith(
      "project-1",
      ACCOUNT,
      "us-east-1",
      "primary"
    );
    expect(deleteByIds).toHaveBeenCalledWith(
      "project-1",
      ["deleted-cert", "deleted-alb"],
      expect.objectContaining({ lastSeenBefore: run.ctx.scanTime })
    );
    expect([...run.removedInstallationIds]).toEqual(["deleted-cert", "deleted-alb"]);
    expect(deps.auditLogService.createAuditLog).toHaveBeenCalledTimes(2);
  });

  test("only the complete region of an account can remove rows", async () => {
    const regions = [AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1];
    const { scan, deps } = setup({ regions, existing: [{ id: "x", arn: certArn("gone") }] });

    await scan(
      fakeReader({
        [AWSRegion.US_EAST_1]: snapshot([cert("a")]),
        [AWSRegion.EU_WEST_1]: snapshot([], { kind: "failed", reason: "throttled" }, AWSRegion.EU_WEST_1)
      })
    );

    expect(deps.pkiCertificateInstallationDAL.findAwsAcmInstallations).toHaveBeenCalledTimes(1);
    expect(deps.pkiCertificateInstallationDAL.findAwsAcmInstallations).toHaveBeenCalledWith(
      "project-1",
      ACCOUNT,
      "us-east-1",
      "primary"
    );
  });

  test.each([
    ["paused", { isActive: false, targetConfig: { connectionIds: [CONNECTION_ID], regions: [AWSRegion.US_EAST_1] } }],
    [
      "no longer scanning the region",
      { isActive: true, targetConfig: { connectionIds: [CONNECTION_ID], regions: [AWSRegion.EU_WEST_1] } }
    ],
    [
      "no longer scanning the connection",
      {
        isActive: true,
        targetConfig: { connectionIds: ["9a8b7c6d-5e4f-4a3b-9c1d-0e1f2a3b4c5d"], regions: [AWSRegion.US_EAST_1] }
      }
    ],
    ["deleted", undefined]
  ])("a job %s by the time the region is written skips its writes and removal with a note", async (_label, job) => {
    const { scan, deleteByIds } = setup({ job });

    const outcome = await scan(fakeReader({ [AWSRegion.US_EAST_1]: snapshot([cert("a")]) }));

    expect(hostScan.importCertificateChain).not.toHaveBeenCalled();
    expect(hostScan.upsertInstallationWithLinks).not.toHaveBeenCalled();
    expect(deleteByIds).not.toHaveBeenCalled();
    expect(messageOf(outcome)).toMatch(/^prod-aws: The job changed/);
    expect(outcome.scannedTargets?.[0]?.status).toBe("ignored");
  });

  test("reads the job once per region before writing it, not once per row", async () => {
    const regions = [AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1];
    const { scan, deps } = setup({ regions });

    await scan(
      fakeReader({
        [AWSRegion.US_EAST_1]: snapshot(["a", "b", "c"].map((id) => cert(id, { inUseBy: [ALB] }))),
        [AWSRegion.EU_WEST_1]: snapshot(
          [cert("d", { arn: certArn("d", AWSRegion.EU_WEST_1) })],
          undefined,
          AWSRegion.EU_WEST_1
        )
      })
    );

    expect(hostScan.upsertInstallationWithLinks).toHaveBeenCalledTimes(5);
    expect(deps.pkiDiscoveryConfigDAL.findById).toHaveBeenCalledTimes(2);
    expect(deps.pkiDiscoveryConfigDAL.findById).toHaveBeenCalledWith("discovery-1", "primary");
  });

  const statusesOf = (outcome: THostScanOutcome) => outcome.scannedTargets?.map(({ status }) => status);

  test.each<[string, (deps: THostScanDeps) => unknown, Partial<TAcmPairSnapshot>]>([
    [
      "the connection may not download a certificate",
      () => {},
      { notes: ["1 certificate could not be downloaded, so it was not imported. Access denied."] }
    ],
    [
      "a certificate could not be saved",
      () => hostScan.importCertificateChain.mockResolvedValue({ kind: "notSaved" }),
      {}
    ],
    [
      "a certificate Infisical already had could not be updated",
      () =>
        hostScan.importCertificateChain.mockResolvedValue({
          kind: "imported",
          certificateId: "certificate-1",
          insertedStatus: null,
          refreshFailed: true
        }),
      {}
    ],
    [
      "an installation could not be saved",
      () => hostScan.upsertInstallationWithLinks.mockRejectedValue(new Error("db blip")),
      {}
    ],
    [
      "gone installations could not be removed",
      (deps) =>
        vi.mocked(deps.pkiCertificateInstallationDAL.findAwsAcmInstallations).mockRejectedValue(new Error("db down")),
      {}
    ]
  ])("a region listed whole is only partial when %s", async (_problem, fail, overrides) => {
    const { scan, deps } = setup();
    fail(deps);

    const outcome = await scan(fakeReader({ [AWSRegion.US_EAST_1]: { ...snapshot([cert("a")]), ...overrides } }));

    expect(statusesOf(outcome)).toEqual(["partial"]);
  });

  test("a region becomes partial when what waited for the end of the run could not be saved", async () => {
    const { scan, run, deps } = setup();
    hostScan.upsertInstallationWithLinks.mockRejectedValue(new Error("db blip"));
    Object.assign(deps.certificateDAL, { find: vi.fn().mockResolvedValue([]), primaryNode: vi.fn() });
    const identity = { serialNumber: "01", notBefore: new Date("2026-01-01"), notAfter: new Date("2027-01-01") };

    const outcome = await scan(
      fakeReader({
        [AWSRegion.US_EAST_1]: snapshot([
          cert("a", {
            pem: null,
            identity,
            revocation: { revokedAt: null, reason: CrlReason.UNSPECIFIED, bodyWithheld: true }
          })
        ])
      })
    );
    expect(statusesOf(outcome)).toEqual(["complete"]);
    await AWS_ACM_SCAN.settleRun?.(run, deps);

    expect(statusesOf(outcome)).toEqual(["partial"]);
  });

  test.each([
    ["has its serial number elsewhere in the inventory", { kind: "duplicateSerial" }, {}],
    ["was deleted from the inventory", { kind: "deletedFromInventory" }, {}],
    ["has a body no read can parse", { kind: "unreadable" }, {}],
    [
      "is revoked and withheld by AWS",
      null,
      { pem: null, revocation: { revokedAt: null, reason: CrlReason.UNSPECIFIED, bodyWithheld: true } }
    ]
  ])(
    "a region stays complete when a certificate %s, which no other scan changes",
    async (_state, refusal, overrides) => {
      if (refusal) hostScan.importCertificateChain.mockResolvedValue(refusal);
      const { scan, run, deps } = setup();

      const outcome = await scan(fakeReader({ [AWSRegion.US_EAST_1]: snapshot([cert("a", overrides)]) }));
      const settledIssues = (await AWS_ACM_SCAN.settleRun?.(run, deps)) ?? [];

      expect([...(outcome.placedIssues ?? []), ...settledIssues]).toHaveLength(1);
      expect(statusesOf(outcome)).toEqual(["complete"]);
    }
  );

  test("a job edited while rows are being removed keeps them, checked under the batch's lock", async () => {
    const { scan, run } = setup({
      existing: [{ id: "deleted-cert", arn: certArn("gone") }],
      jobForShare: { isActive: true, targetConfig: { connectionIds: [CONNECTION_ID], regions: [AWSRegion.EU_WEST_1] } }
    });

    await scan(fakeReader({ [AWSRegion.US_EAST_1]: snapshot([cert("a")]) }));

    expect(run.removedInstallationIds.size).toBe(0);
  });

  test("a cleanup that throws becomes a note, not a failed scan", async () => {
    const { scan, deps } = setup();
    vi.mocked(deps.pkiCertificateInstallationDAL.findAwsAcmInstallations).mockRejectedValue(new Error("db down"));

    const outcome = await scan(fakeReader({ [AWSRegion.US_EAST_1]: snapshot([cert("a")]) }));

    expect(outcome.failure).toBeUndefined();
    expect(messageOf(outcome)).toMatch(
      /^AWS Certificate Manager in us-east-1 \(prod-aws\): Installations .* could not be removed from the list/
    );
  });

  test("installation names come from AWS and never from the connection, and a stored name is never replaced", async () => {
    const { scan } = setup();

    await scan(fakeReader({ [AWSRegion.US_EAST_1]: snapshot([cert("7c1e3a5f-1234", { inUseBy: [ALB] })]) }));

    expect(upsertCalls().map(({ name }) => name)).toEqual([
      "us-east-1:acm/shop.example.com (7c1e3a5f)",
      `us-east-1:app/web (${ACCOUNT})`
    ]);
    upsertCalls().forEach((call) => {
      expect(call.name).not.toMatch(/prod-aws/);
      expect(call.isGeneratedName).toBeUndefined();
      expect(call.locationDetails).not.toHaveProperty("connectionId");
    });
  });
});

describe("planAcmInstallations", () => {
  const CERTIFICATE_ID = "7c1e3a5f-0b2d-4c4e-8f60-718293a4b5c6";
  const elb = (resource: string) => `arn:aws:elasticloadbalancing:us-east-1:${ACCOUNT}:loadbalancer/${resource}`;
  const nameOf = (certificate: TAcmCertificate, arn: string) =>
    planAcmInstallations(snapshot([certificate]), new Map()).find((plan) => plan.arn === arn)?.name;

  test.each([
    ["an application load balancer", elb("app/api-alb/50dc6c495c0c9188"), `us-east-1:app/api-alb (${ACCOUNT})`],
    ["a network load balancer", elb("net/edge/50dc6c495c0c9188"), `us-east-1:net/edge (${ACCOUNT})`],
    ["a gateway load balancer", elb("gwy/fw/50dc6c495c0c9188"), `us-east-1:gwy/fw (${ACCOUNT})`],
    ["a classic load balancer", elb("my-elb"), `us-east-1:elb/my-elb (${ACCOUNT})`],
    ["a CloudFront distribution", CLOUDFRONT, `cloudfront/E2QWRUHAPOMQZL (${ACCOUNT})`],
    [
      "another service's resource",
      `arn:aws:network-firewall:us-east-1:${ACCOUNT}:firewall/edge`,
      `us-east-1:network-firewall/firewall/edge (${ACCOUNT})`
    ],
    [
      "a resource that already starts with its service",
      `arn:aws:apprunner:us-east-1:${ACCOUNT}:apprunner/web`,
      `us-east-1:apprunner/web (${ACCOUNT})`
    ],
    [
      "a resource that starts with a slash",
      "arn:aws:apigateway:us-east-1::/domainnames/api.example.com",
      `us-east-1:apigateway/domainnames/api.example.com (${ACCOUNT})`
    ],
    ["a value that is not an ARN", "not-an-arn", `us-east-1:not-an-arn (${ACCOUNT})`]
  ])("names %s after its AWS resource", (_resource, arn, name) => {
    expect(nameOf(cert("a", { inUseBy: [arn] }), arn)).toBe(name);
  });

  test("names an ACM certificate after its domain and the start of its ID, or its whole ID without a domain", () => {
    const arn = certArn(CERTIFICATE_ID);

    expect(nameOf(cert(CERTIFICATE_ID, { domainName: "api.acme.com" }), arn)).toBe(
      "us-east-1:acm/api.acme.com (7c1e3a5f)"
    );
    expect(nameOf(cert(CERTIFICATE_ID, { domainName: null }), arn)).toBe(`us-east-1:acm/${CERTIFICATE_ID}`);
  });

  test("shortens a long domain or resource to fit 64 characters, and never the suffix", () => {
    const longDomain = `${"a".repeat(60)}.example.com`;
    const longFirewall = `arn:aws:network-firewall:us-east-1:${ACCOUNT}:firewall/${"f".repeat(128)}`;
    const certificate = cert(CERTIFICATE_ID, { domainName: longDomain, inUseBy: [longFirewall] });

    const certificateName = nameOf(certificate, certArn(CERTIFICATE_ID));
    const firewallName = nameOf(certificate, longFirewall);

    expect(certificateName).toMatch(/^us-east-1:acm\/a+\.\.\. \(7c1e3a5f\)$/);
    expect(certificateName).toHaveLength(64);
    expect(firewallName).toMatch(/^us-east-1:network-firewall\/firewall\/f+\.\.\. \(111122223333\)$/);
    expect(firewallName).toHaveLength(64);
  });

  test("a name of exactly 64 characters is kept whole", () => {
    const domainName = "d".repeat(64 - "us-east-1:acm/ (7c1e3a5f)".length);

    expect(nameOf(cert(CERTIFICATE_ID, { domainName }), certArn(CERTIFICATE_ID))).toBe(
      `us-east-1:acm/${domainName} (7c1e3a5f)`
    );
  });

  test("says whether an AWS resource uses a certificate on the certificate's own row, and never on the resource's", () => {
    const plans = planAcmInstallations(snapshot([cert("used", { inUseBy: [ALB] }), cert("unused")]), new Map());
    const detailsOf = (arn: string) => plans.find((plan) => plan.arn === arn)?.locationDetails;

    expect(detailsOf(certArn("used"))?.inUse).toBe(true);
    expect(detailsOf(certArn("unused"))?.inUse).toBe(false);
    expect(detailsOf(ALB)).not.toHaveProperty("inUse");
  });

  test("a CloudFront distribution is a CDN keyed under us-east-1", () => {
    const [, distribution] = planAcmInstallations(snapshot([cert("a", { inUseBy: [CLOUDFRONT] })]), IMPORTED_A);

    expect(distribution).toMatchObject({
      name: `cloudfront/E2QWRUHAPOMQZL (${ACCOUNT})`,
      installationType: PkiInstallationType.Cdn,
      locationDetails: { region: "us-east-1", awsService: "cloudfront", arn: CLOUDFRONT },
      fingerprint: computeAwsAcmFingerprint(ACCOUNT, AWSRegion.US_EAST_1, CLOUDFRONT)
    });
  });

  test.each([
    [`arn:aws:apigateway:us-east-1::/domainnames/api.example.com`, "apigateway"],
    [`arn:aws:network-firewall:us-east-1:${ACCOUNT}:firewall/edge`, "network-firewall"],
    [`arn:aws:someservice:us-east-1:${ACCOUNT}:thing/1`, "someservice"],
    ["not-an-arn", "unknown"]
  ])("%s is kept as an unknown installation with its service stored", (resource, service) => {
    const plans = planAcmInstallations(snapshot([cert("a", { inUseBy: [resource] })]), IMPORTED_A);
    const plan = plans.find(({ arn }) => arn === resource);

    expect(plan).toMatchObject({
      installationType: PkiInstallationType.Unknown,
      locationDetails: { awsService: service }
    });
  });

  test("links are only added, never replaced, from a partial read", () => {
    const plans = planAcmInstallations(
      snapshot([cert("a", { inUseBy: [ALB] })], { kind: "partial", reason: "capped" }),
      IMPORTED_A
    );

    expect(plans).toHaveLength(2);
    plans.forEach((plan) => expect(plan.replaceCertificateLinks).toBe(false));
  });
});

describe("computeAwsAcmFingerprint", () => {
  test("is stable for the same input and changes with the account, region or ARN", () => {
    const base = computeAwsAcmFingerprint(ACCOUNT, AWSRegion.US_EAST_1, certArn("a"));

    expect(computeAwsAcmFingerprint(ACCOUNT, AWSRegion.US_EAST_1, certArn("a"))).toBe(base);
    expect(computeAwsAcmFingerprint("999988887777", AWSRegion.US_EAST_1, certArn("a"))).not.toBe(base);
    expect(computeAwsAcmFingerprint(ACCOUNT, AWSRegion.EU_WEST_1, certArn("a"))).not.toBe(base);
    expect(computeAwsAcmFingerprint(ACCOUNT, AWSRegion.US_EAST_1, certArn("b"))).not.toBe(base);
  });

  test("two connections to one account plan the same rows", () => {
    const first = planAcmInstallations(snapshot([cert("a", { inUseBy: [ALB] })]), IMPORTED_A);
    const second = planAcmInstallations(
      { ...snapshot([cert("a", { inUseBy: [ALB] })]), connectionId: "another-connection" },
      IMPORTED_A
    );

    expect(second).toEqual(first);
  });
});

describe("selectAcmInstallationsToRemove", () => {
  test("keeps every listed certificate and every resource that uses one", () => {
    const removed = selectAcmInstallationsToRemove(completeSnapshot([cert("a", { inUseBy: [ALB] })]), [
      { id: "1", arn: certArn("a") },
      { id: "2", arn: ALB },
      { id: "3", arn: certArn("gone") },
      { id: "4", arn: null }
    ]);

    expect(removed).toEqual(["3"]);
  });

  test("takes only a complete read, which is the only one isCompleteAcmPair lets through", () => {
    const whole = snapshot([]);
    const partial = snapshot([], { kind: "partial", reason: "capped" });
    const failed = snapshot([], { kind: "failed", reason: "access denied" });

    // @ts-expect-error A read that wasn't checked for completeness never decides what is gone.
    const unchecked: Parameters<typeof selectAcmInstallationsToRemove>[0] = partial;

    expect([whole, unchecked, failed].filter(isCompleteAcmPair)).toEqual([whole]);
  });
});

describe("AwsAcmTargetConfigSchema regions", () => {
  test("refuses a list longer than the number of regions", () => {
    const all = Object.values(AWSRegion);
    const result = AwsAcmTargetConfigSchema.safeParse({ connectionIds: [CONNECTION_ID], regions: [...all, all[0]] });

    expect(result.error?.issues.map((issue) => issue.message)).toContain(`Select at most ${all.length} regions`);
  });
});

describe("executeHostScan connection IDs", () => {
  test("a job saved with an upper-case connection ID scans that connection", async () => {
    const regions = [AWSRegion.US_EAST_1];
    const upper = CONNECTION_ID.toUpperCase();
    const parsed = AwsAcmTargetConfigSchema.parse({ connectionIds: [upper], regions });
    expect(parsed.connectionIds).toEqual([CONNECTION_ID]);

    const { deps } = setup({ regions });
    const job = { id: "discovery-1", name: "acm", projectId: "project-1", isActive: true };
    const scanHistoryDAL = { create: vi.fn().mockResolvedValue({ id: "history-1" }), updateById: vi.fn() };
    Object.assign(deps, {
      pkiDiscoveryConfigDAL: {
        findById: vi.fn().mockResolvedValue({ ...job, targetConfig: { connectionIds: [upper], regions } }),
        findByIdForShare: vi.fn().mockResolvedValue({ ...job, targetConfig: parsed }),
        primaryNode: vi.fn(() => "primary"),
        transaction: vi.fn(async (write: (tx: unknown) => Promise<unknown>) => write("tx")),
        updateById: vi.fn(),
        recordScanOutcome: vi.fn()
      },
      pkiDiscoveryScanHistoryDAL: scanHistoryDAL,
      projectDAL: { findById: vi.fn().mockResolvedValue({ orgId: "org-1" }) },
      kmsDataKeyService: { getProjectCertificateKmsKeyId: vi.fn().mockResolvedValue("kms-1") },
      kmsKeyService: { encryptWithKmsKey: vi.fn().mockResolvedValue(vi.fn()) },
      connectionAccessService: {
        ...deps.connectionAccessService,
        findByIds: vi.fn(async (ids: string[]) =>
          ids.map((id) => ({ id: id.toLowerCase(), orgId: "org-1", app: AppConnectionProvider.AWS, name: "prod-aws" }))
        )
      },
      telemetryService: { sendPostHogEvents: vi.fn() }
    });
    const reader = installReader(fakeReader({ [AWSRegion.US_EAST_1]: snapshot([cert("a")]) }));

    await executeHostScan(
      { ...job, targetConfig: { connectionIds: [upper], regions } } as unknown as TPkiDiscoveryConfigs,
      AWS_ACM_SCAN,
      deps,
      "history-1"
    );

    expect(reader.readAcmPair).toHaveBeenCalled();
    expect(hostScan.upsertInstallationWithLinks).toHaveBeenCalled();
    expect(scanHistoryDAL.updateById).toHaveBeenCalledWith(
      "history-1",
      expect.objectContaining({ status: PkiDiscoveryScanStatus.Completed, errorMessage: null }),
      "tx"
    );
  });
});

describe("executeHostScan over a whole job", () => {
  // Gives setup's deps what a whole scan run needs, for a job over the given connections and regions.
  const runDeps = (connectionIds: string[], regions: AWSRegion[]) => {
    const { deps } = setup({ regions, connectionIds });
    const job = {
      id: "discovery-1",
      name: "acm",
      projectId: "project-1",
      isActive: true,
      targetConfig: { connectionIds, regions }
    };
    const scanHistoryDAL = {
      create: vi.fn().mockResolvedValue({ id: "history-1" }),
      updateById: vi.fn(),
      deleteById: vi.fn()
    };
    Object.assign(deps, {
      pkiDiscoveryConfigDAL: {
        findById: vi.fn().mockResolvedValue(job),
        findByIdForShare: vi.fn().mockResolvedValue(job),
        primaryNode: vi.fn(() => "primary"),
        transaction: vi.fn(async (write: (tx: unknown) => Promise<unknown>) => write("tx")),
        updateById: vi.fn(),
        recordScanOutcome: vi.fn()
      },
      pkiDiscoveryScanHistoryDAL: scanHistoryDAL,
      projectDAL: { findById: vi.fn().mockResolvedValue({ orgId: "org-1" }) },
      kmsDataKeyService: { getProjectCertificateKmsKeyId: vi.fn().mockResolvedValue("kms-1") },
      kmsKeyService: { encryptWithKmsKey: vi.fn().mockResolvedValue(vi.fn()) },
      connectionAccessService: {
        ...deps.connectionAccessService,
        findByIds: vi.fn(async (ids: string[]) =>
          ids.map((id) => ({ id, orgId: "org-1", app: AppConnectionProvider.AWS, name: id }))
        )
      },
      telemetryService: { sendPostHogEvents: vi.fn() }
    });
    return { deps, job: job as unknown as TPkiDiscoveryConfigs, scanHistoryDAL };
  };

  const finishedRun = async ({ deps, job }: Pick<ReturnType<typeof runDeps>, "deps" | "job">) => {
    await executeHostScan(job, AWS_ACM_SCAN, deps, "history-1");
    const updates = vi.mocked(deps.pkiDiscoveryConfigDAL.recordScanOutcome).mock.calls.map(([, , outcome]) => outcome);
    return updates[updates.length - 1];
  };
  const editedTo = (deps: THostScanDeps, connectionIds: string[], regions: AWSRegion[]) =>
    vi.mocked(deps.pkiDiscoveryConfigDAL.findById).mockResolvedValue({
      id: "discovery-1",
      isActive: true,
      targetConfig: { connectionIds, regions }
    } as never);

  test("a job edited to other regions while it was read ends failed and starts no 24-hour wait", async () => {
    const { deps, job: started } = runDeps([CONNECTION_ID], [AWSRegion.US_EAST_1]);
    const reader = installReader(fakeReader({}));
    reader.readAcmPair.mockImplementation(async (_session: TAcmAccountSession, region: AWSRegion) => {
      editedTo(deps, [CONNECTION_ID], [AWSRegion.EU_WEST_1]);
      return snapshot([cert("a")], undefined, region);
    });

    const job = await finishedRun({ deps, job: started });

    expect(job).toMatchObject({
      lastScanStatus: PkiDiscoveryScanStatus.Failed,
      lastScanMessage: expect.stringContaining("The job changed") as string
    });
    expect(job).not.toHaveProperty("lastScannedAt");
  });

  test("a job edited to drop one of two accounts completes with the other account's results", async () => {
    const connectionIds = [CONNECTION_ID, SECOND_CONNECTION_ID];
    const { deps, job: started } = runDeps(connectionIds, [AWSRegion.US_EAST_1]);
    const reader = installReader(fakeReader({}));
    reader.openAcmAccountSession.mockImplementation(async ({ connection }) => ({
      ...session,
      connectionId: connection.id,
      accountId: connection.id === CONNECTION_ID ? ACCOUNT : "999988887777"
    }));
    reader.readAcmPair.mockImplementation(async (readSession: TAcmAccountSession, region: AWSRegion) => {
      editedTo(deps, [SECOND_CONNECTION_ID], [AWSRegion.US_EAST_1]);
      return {
        ...snapshot([cert("a")], undefined, region),
        accountId: readSession.accountId,
        connectionId: readSession.connectionId
      };
    });

    const job = await finishedRun({ deps, job: started });

    expect(job).toMatchObject({
      lastScanStatus: PkiDiscoveryScanStatus.Completed,
      lastScannedAt: expect.any(Date) as Date,
      lastScanMessage: expect.stringContaining(`${CONNECTION_ID}: The job changed`) as string
    });
  });

  test("a revoked certificate no region of the run returns is noted once every connection is written", async () => {
    const { deps, job: started } = runDeps([CONNECTION_ID], [AWSRegion.US_EAST_1]);
    installReader(
      fakeReader({
        [AWSRegion.US_EAST_1]: snapshot([
          cert("a", {
            pem: null,
            revocation: { revokedAt: null, reason: CrlReason.UNSPECIFIED, bodyWithheld: true }
          })
        ])
      })
    );

    expect(await finishedRun({ deps, job: started })).toMatchObject({
      lastScanStatus: PkiDiscoveryScanStatus.Completed,
      lastScanMessage: expect.stringContaining(
        "To stop this message, delete it from AWS Certificate Manager. If an AWS resource uses it, remove it from that resource first."
      ) as string
    });
  });

  // A write that stays in flight until the event loop turns, so writes allowed to run together overlap.
  const overlapTracker = () => {
    let inFlight = 0;
    let peak = 0;
    return {
      write: async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await settled();
        inFlight -= 1;
      },
      peak: () => peak
    };
  };

  test("an ACM scan writes two regions at once, never more, and counts every region's installations", async () => {
    const regions = [AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1, AWSRegion.US_WEST_2];
    const { deps, job, scanHistoryDAL } = runDeps([CONNECTION_ID], regions);
    installReader(
      fakeReader(
        Object.fromEntries(
          regions.map((region) => [
            region,
            snapshot([cert(region, { arn: certArn(region, region) })], undefined, region)
          ])
        )
      )
    );
    const tracker = overlapTracker();
    hostScan.upsertInstallationWithLinks.mockImplementation(async ({ fingerprint }: { fingerprint: string }) => {
      await tracker.write();
      return `installation-${fingerprint}`;
    });

    await executeHostScan(job, AWS_ACM_SCAN, deps, "history-1");

    expect(tracker.peak()).toBe(2);
    expect(scanHistoryDAL.updateById).toHaveBeenCalledWith(
      "history-1",
      expect.objectContaining({ status: PkiDiscoveryScanStatus.Completed, installationsFoundCount: 3 }),
      "tx"
    );
  });
});

describe("job scope", () => {
  test("adding a region widens the job; removing or reordering regions does not", () => {
    const config = (regions: AWSRegion[]) => ({ connectionIds: [CONNECTION_ID], regions });

    expect(widensAwsAcmRegions(config([AWSRegion.US_EAST_1]), config([AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1]))).toBe(
      true
    );
    expect(widensAwsAcmRegions(config([AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1]), config([AWSRegion.US_EAST_1]))).toBe(
      false
    );
    expect(
      widensAwsAcmRegions(
        config([AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1]),
        config([AWSRegion.EU_WEST_1, AWSRegion.US_EAST_1])
      )
    ).toBe(false);
  });

  test("a region is still scanned only while the job is active and lists the region and one of the account's connections", () => {
    const job = { isActive: true, targetConfig: { connectionIds: [CONNECTION_ID], regions: [AWSRegion.US_EAST_1] } };

    expect(acmPairStillScanned(job, [CONNECTION_ID], AWSRegion.US_EAST_1)).toBe(true);
    expect(acmPairStillScanned(job, [SECOND_CONNECTION_ID, CONNECTION_ID], AWSRegion.US_EAST_1)).toBe(true);
    expect(acmPairStillScanned(job, [SECOND_CONNECTION_ID], AWSRegion.US_EAST_1)).toBe(false);
    expect(acmPairStillScanned(job, [CONNECTION_ID], AWSRegion.EU_WEST_1)).toBe(false);
    expect(acmPairStillScanned({ ...job, isActive: false }, [CONNECTION_ID], AWSRegion.US_EAST_1)).toBe(false);
    expect(acmPairStillScanned(undefined, [CONNECTION_ID], AWSRegion.US_EAST_1)).toBe(false);
  });

  test("the installation type follows the ARN's service", () => {
    expect(installationTypeForArn(ALB)).toBe(PkiInstallationType.LoadBalancer);
    expect(installationTypeForArn(CLOUDFRONT)).toBe(PkiInstallationType.Cdn);
    expect(installationTypeForArn(certArn("a"))).toBe(PkiInstallationType.Unknown);
  });
});
