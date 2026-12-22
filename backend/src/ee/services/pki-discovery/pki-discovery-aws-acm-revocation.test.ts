import * as x509 from "@peculiar/x509";

import { AppConnectionProvider, AWSRegion } from "@app/domains/platform/app-connections/ce/module";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { ActorType } from "@app/lib/auth/actor-types";
import { CertificateChangeVia } from "@app/services/certificate-common/certificate-change-attribution";
import { CertificateApplicationAlertEvent } from "@app/services/certificate/certificate-alert-events";
import { resolveCertificateStatus, revocationReasonToCrlCode } from "@app/services/certificate/certificate-fns";
import { CertStatus, CrlReason } from "@app/services/certificate/certificate-types";
import { PkiAlertEventType } from "@app/services/pki-alert-v2/pki-alert-v2-types";

import { TAcmCertificate, TAcmPairSnapshot, TAcmRevocation } from "./pki-discovery-aws-acm-reader";
import { computeAwsAcmFingerprint, scanAwsAcmConnection } from "./pki-discovery-aws-acm-scan-fns";
import { computeCertFingerprint } from "./pki-discovery-fns";
import { buildHostScanMessage, TAppConnectionRow, THostScanDeps, THostScanRun } from "./pki-discovery-host-scan-fns";
import { CertificateSource, TAwsAcmTargetConfig } from "./pki-discovery-types";

const upsertInstallationWithLinks = vi.hoisted(() => vi.fn());
const acmReader = vi.hoisted(() => ({ openAcmAccountSession: vi.fn(), readAcmPair: vi.fn() }));
vi.mock("./pki-discovery-aws-acm-reader", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pki-discovery-aws-acm-reader")>()),
  ACM_READER: acmReader
}));
vi.mock("./pki-discovery-host-scan-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pki-discovery-host-scan-fns")>()),
  upsertInstallationWithLinks
}));
vi.mock("@app/lib/logger", () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

const ACCOUNT = "111122223333";
const CONNECTION_ID = "5d1e3f0a-2b4c-4d6e-8f10-2a3b4c5d6e7f";
const REGION = AWSRegion.US_EAST_1;
const SCAN_TIME = new Date("2026-12-18T00:00:00Z");
const REVOKED_AT = new Date("2026-12-01T10:00:00Z");
const ALB = `arn:aws:elasticloadbalancing:us-east-1:${ACCOUNT}:loadbalancer/app/web/50dc6c495c0c9188`;

const certArn = (id: string, region: AWSRegion = REGION) => `arn:aws:acm:${region}:${ACCOUNT}:certificate/${id}`;

let PEM = "";
let EXPIRED_PEM = "";
const selfSigned = async (serialNumber: string, notAfter: string) => {
  const keys = await globalThis.crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify"
  ]);
  const certificate = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber,
    name: "CN=shop.example.com",
    notBefore: new Date("2025-01-01"),
    notAfter: new Date(notAfter),
    keys,
    signingAlgorithm: { name: "ECDSA", hash: "SHA-256" }
  });
  return certificate.toString("pem");
};
beforeAll(async () => {
  [PEM, EXPIRED_PEM] = await Promise.all([selfSigned("0a1b2c", "2099-01-01"), selfSigned("0a1b2d", "2025-06-01")]);
});

const fingerprintOf = (pem: string) => computeCertFingerprint(Buffer.from(new x509.X509Certificate(pem).rawData));

const revocation = (overrides: Partial<TAcmRevocation> = {}): TAcmRevocation => ({
  revokedAt: REVOKED_AT,
  reason: CrlReason.KEY_COMPROMISE,
  serialNumber: "0a:1b:2c",
  ...overrides
});

const cert = (id: string, overrides: Partial<TAcmCertificate> = {}): TAcmCertificate => ({
  arn: certArn(id),
  domainName: "shop.example.com",
  inUseBy: [],
  revocation: null,
  pem: PEM,
  chainPem: null,
  ...overrides
});

type TCertificateRow = {
  id: string;
  projectId: string;
  commonName: string;
  serialNumber: string;
  fingerprintSha256: string;
  source: string | null;
  status: string;
  notAfter: Date;
  deletedAt: Date | null;
  applicationId: string | null;
  revokedAt?: Date | null;
  revocationReason?: number | null;
  revokedByActorType?: string;
  revokedVia?: string;
};

const storedCertificate = (overrides: Partial<TCertificateRow> = {}): TCertificateRow => ({
  id: "cert-stored",
  projectId: "project-1",
  commonName: "shop.example.com",
  serialNumber: "0A1B2C",
  fingerprintSha256: fingerprintOf(PEM),
  source: CertificateSource.Discovered,
  status: CertStatus.ACTIVE,
  notAfter: new Date("2099-01-01"),
  deletedAt: null,
  applicationId: "application-1",
  ...overrides
});

type TFilter = Record<string, unknown> & { $notEqual?: Record<string, unknown> };

// Answers finds and conditional updates from the rows themselves, so a test sees what the scan's own condition lets through.
const certificateStore = (rows: TCertificateRow[]) => {
  const matching = ({ $notEqual = {}, ...filter }: TFilter) =>
    rows.filter(
      (row) =>
        Object.entries(filter).every(([key, value]) => (Reflect.get(row, key) ?? null) === value) &&
        Object.entries($notEqual).every(([key, value]) => Reflect.get(row, key) !== value)
    );
  let created = 0;
  return {
    primaryNode: vi.fn(() => "primary"),
    findOneLiveFirst: vi.fn(async (filter: TFilter) => matching(filter)[0]),
    create: vi.fn(async (data: Omit<TCertificateRow, "id" | "deletedAt" | "applicationId">) => {
      created += 1;
      const row = { deletedAt: null, applicationId: null, ...data, id: `cert-new-${created}` };
      rows.push(row);
      return row;
    }),
    transaction: vi.fn(async (write: (tx: unknown) => unknown) => write("tx")),
    updateById: vi.fn(),
    update: vi.fn(async (filter: TFilter, data: Partial<TCertificateRow>) =>
      matching(filter).map((row) => Object.assign(row, data))
    )
  };
};

const setup = ({
  stored = [],
  linked = [],
  regions = [REGION],
  job = { isActive: true, targetConfig: { connectionIds: [CONNECTION_ID], regions } },
  existing = []
}: {
  stored?: TCertificateRow[];
  linked?: { id: string; serialNumber: string }[];
  regions?: AWSRegion[];
  job?: { isActive: boolean; targetConfig: TAwsAcmTargetConfig };
  existing?: { id: string; arn: string }[];
} = {}) => {
  const rows = stored.map((row) => ({ ...row }));
  const certificateDAL = certificateStore(rows);
  const findLinkedCertificates = vi.fn().mockResolvedValue(linked);
  const deleteByIds = vi.fn(
    async (
      _projectId: string,
      ids: string[],
      { onBatchDeleted }: { onBatchDeleted: (deleted: { id: string; name: string }[]) => Promise<void> }
    ) => {
      const deleted = ids.map((id) => ({ id, name: id }));
      await onBatchDeleted(deleted);
      return deleted;
    }
  );
  const createAuditLog = vi.fn();
  const notify = vi.fn();
  const queueCertificateEvent = vi.fn();
  const deps = {
    pkiDiscoveryConfigDAL: { findById: vi.fn().mockResolvedValue(job) },
    pkiCertificateInstallationDAL: {
      primaryNode: vi.fn(() => "primary"),
      findAwsAcmInstallations: vi.fn().mockResolvedValue(existing),
      findLinkedCertificates,
      deleteByIds
    },
    certificateDAL,
    certificateBodyDAL: { create: vi.fn() },
    connectionAccessService: {
      reveal: vi.fn(async (id: string) => ({ id, orgId: "org-1", app: AppConnectionProvider.AWS, name: "prod-aws" })),
      tryClaimJobSlot: vi.fn().mockResolvedValue(true),
      releaseJobSlot: vi.fn().mockResolvedValue(undefined)
    },
    instanceConfigService: {},
    auditLogService: { createAuditLog },
    certificateAlertEventEmitter: { notify },
    pkiAlertV2Queue: { queueCertificateEvent }
  } as unknown as THostScanDeps;

  const startRun = () =>
    ({
      discoveryId: "discovery-1",
      discoveryName: "acm",
      projectId: "project-1",
      orgId: "org-1",
      targetConfig: { connectionIds: [CONNECTION_ID], regions },
      ctx: {
        projectId: "project-1",
        discoveryId: "discovery-1",
        scanTime: SCAN_TIME,
        importStandaloneCaCertificates: false,
        kmsEncryptor: vi.fn().mockResolvedValue({ cipherTextBlob: Buffer.from("encrypted") }),
        importsByFingerprint: new Map(),
        importsByLeaf: new WeakMap()
      },
      writeLimit: (write: () => Promise<unknown>) => write(),
      certificateIds: new Set<string>(),
      installationIds: new Set<string>(),
      removedInstallationIds: new Set<string>()
    }) as unknown as THostScanRun<TAwsAcmTargetConfig>;

  const scan = async (
    certificates: TAcmCertificate[] | Partial<Record<AWSRegion, TAcmCertificate[]>>,
    { run = startRun(), connectionId = CONNECTION_ID, notes = [] as string[] } = {}
  ) => {
    acmReader.openAcmAccountSession.mockImplementation(async ({ connection }: { connection: { id: string } }) => ({
      connectionId: connection.id,
      accountId: ACCOUNT
    }));
    acmReader.readAcmPair.mockImplementation(
      async (session: { connectionId: string }, region: AWSRegion): Promise<TAcmPairSnapshot> => ({
        accountId: ACCOUNT,
        region,
        connectionId: session.connectionId,
        certificates: Array.isArray(certificates) ? certificates : (certificates[region] ?? []),
        completeness: { kind: "complete" },
        notes
      })
    );
    const connection = { id: connectionId, orgId: "org-1", app: AppConnectionProvider.AWS, name: "prod-aws" };
    const outcome = await scanAwsAcmConnection(connection as unknown as TAppConnectionRow, "prod-aws", run, deps);
    return { outcome, run, message: buildHostScanMessage([outcome]) };
  };

  const announced = () => ({
    audits: createAuditLog.mock.calls
      .map(([log]) => log as { event: { type: EventType } })
      .filter(({ event }) => event.type === EventType.REVOKE_CERT),
    alerts: notify.mock.calls.map(([input]) => input as unknown),
    queuedAlerts: queueCertificateEvent.mock.calls.map(([input]) => input as unknown)
  });
  const upserts = () =>
    upsertInstallationWithLinks.mock.calls.map(
      ([input]) =>
        input as {
          certificateIds: string[];
          refreshOnly: boolean;
          replaceCertificateLinks: boolean;
          locationDetails: { arn: string };
        }
    );
  return {
    rows,
    certificateDAL,
    findLinkedCertificates,
    createAuditLog,
    queueCertificateEvent,
    scan,
    announced,
    upserts
  };
};

const SILENT = { audits: [], alerts: [], queuedAlerts: [] };

beforeEach(() => {
  vi.clearAllMocks();
  upsertInstallationWithLinks.mockImplementation(async ({ fingerprint }: { fingerprint: string }) => fingerprint);
});

describe("a certificate revoked in ACM", () => {
  test("new to the inventory is imported as discovered and Revoked with AWS's date and reason, and alerts nobody", async () => {
    const { scan, rows, announced, upserts } = setup();

    const { message } = await scan([cert("a", { revocation: revocation() })]);

    expect(rows).toEqual([
      expect.objectContaining({
        source: CertificateSource.Discovered,
        status: CertStatus.REVOKED,
        revokedAt: REVOKED_AT,
        revocationReason: revocationReasonToCrlCode(CrlReason.KEY_COMPROMISE),
        revokedByActorType: ActorType.PLATFORM,
        revokedVia: CertificateChangeVia.CertificateAuthority
      })
    ]);
    expect(announced()).toEqual(SILENT);
    expect(upserts()).toEqual([expect.objectContaining({ certificateIds: [rows[0].id], refreshOnly: false })]);
    expect(message).toBeNull();
  });

  test("known and Active becomes Revoked, with one platform audit event and one revocation alert on each path", async () => {
    const { scan, rows, announced } = setup({ stored: [storedCertificate()] });

    await scan([cert("a", { revocation: revocation() })]);

    expect(rows[0]).toMatchObject({ status: CertStatus.REVOKED, revokedAt: REVOKED_AT });
    expect(announced()).toEqual({
      audits: [
        {
          projectId: "project-1",
          actor: { type: ActorType.PLATFORM, metadata: {} },
          event: {
            type: EventType.REVOKE_CERT,
            metadata: {
              certId: "cert-stored",
              cn: "shop.example.com",
              serialNumber: "0A1B2C",
              revocationReason: CrlReason.KEY_COMPROMISE
            }
          }
        }
      ],
      alerts: [
        {
          certificateId: "cert-stored",
          projectId: "project-1",
          eventType: CertificateApplicationAlertEvent.Revocation,
          applicationId: "application-1"
        }
      ],
      queuedAlerts: [
        {
          certificateId: "cert-stored",
          projectId: "project-1",
          eventType: PkiAlertEventType.REVOCATION,
          applicationId: "application-1"
        }
      ]
    });
  });

  test("stays marked, and the scan clean, when the audit log and the alert queue refuse the event", async () => {
    const { scan, rows, createAuditLog, queueCertificateEvent, announced } = setup({ stored: [storedCertificate()] });
    createAuditLog.mockRejectedValueOnce(new Error("audit stream down"));
    queueCertificateEvent.mockRejectedValueOnce(new Error("redis down"));

    const { message } = await scan([cert("a", { revocation: revocation() })]);

    expect(rows[0].status).toBe(CertStatus.REVOKED);
    expect(announced().queuedAlerts).toHaveLength(1);
    expect(message).toBeNull();
  });

  test.each([
    [
      "already Revoked, so its first date, reason and actor stay",
      {
        status: CertStatus.REVOKED,
        revokedAt: new Date("2026-01-01"),
        revocationReason: revocationReasonToCrlCode(CrlReason.SUPERSEDED),
        revokedByActorType: ActorType.USER
      }
    ],
    ["issued by Infisical", { source: CertificateSource.Issued }],
    ["issued by Infisical before sources were recorded", { source: null }],
    ["imported into Infisical", { source: CertificateSource.Imported }],
    ["deleted from the inventory", { deletedAt: new Date("2026-11-01") }]
  ])("is not changed when %s, but stays linked to its installation", async (_state, overrides) => {
    const before = storedCertificate(overrides);
    const { scan, rows, announced, upserts } = setup({ stored: [before] });

    await scan([cert("a", { revocation: revocation() })]);

    expect(rows).toEqual([before]);
    expect(announced()).toEqual(SILENT);
    expect(upserts()[0].certificateIds).toEqual(["cert-stored"]);
  });

  test("and revoked in Infisical stays Revoked when ACM says it is issued", async () => {
    const before = storedCertificate({ status: CertStatus.REVOKED, revokedAt: new Date("2026-01-01") });
    const { scan, rows, certificateDAL } = setup({ stored: [before] });

    await scan([cert("a")]);

    expect(rows).toEqual([before]);
    expect(certificateDAL.update).not.toHaveBeenCalled();
  });

  describe("under one ACM entry and not another", () => {
    const orders: [string, boolean[]][] = [
      ["revoked first", [true, false]],
      ["revoked second", [false, true]]
    ];

    test.each(orders)("in one region is Revoked, %s", async (_order, revoked) => {
      const { scan, rows, announced } = setup({ stored: [storedCertificate()] });

      await scan(revoked.map((isRevoked, i) => cert(`${i}`, { revocation: isRevoked ? revocation() : null })));

      expect(rows[0].status).toBe(CertStatus.REVOKED);
      expect(announced().audits).toHaveLength(1);
    });

    test.each(orders)("new to the inventory is Revoked without an alert, %s", async (_order, revoked) => {
      const { scan, rows, announced } = setup();

      await scan(revoked.map((isRevoked, i) => cert(`${i}`, { revocation: isRevoked ? revocation() : null })));

      expect(rows).toEqual([expect.objectContaining({ status: CertStatus.REVOKED })]);
      expect(announced()).toEqual(SILENT);
    });

    test.each(orders)("in two regions is Revoked, %s", async (_order, revoked) => {
      const regions = [AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1];
      const { scan, rows, announced } = setup({ stored: [storedCertificate()], regions });

      await scan(
        Object.fromEntries(
          regions.map((region, i) => [
            region,
            [cert("a", { arn: certArn("a", region), revocation: revoked[i] ? revocation() : null })]
          ])
        )
      );

      expect(rows[0].status).toBe(CertStatus.REVOKED);
      expect(announced().audits).toHaveLength(1);
    });
  });

  test("with no date is recorded at the scan's time", async () => {
    const { scan, rows } = setup({ stored: [storedCertificate()] });

    await scan([cert("a", { revocation: revocation({ revokedAt: null }) })]);

    expect(rows[0].revokedAt).toEqual(SCAN_TIME);
  });

  test("that has also expired is Revoked, not Expired", async () => {
    const { scan, rows } = setup();

    await scan([cert("a", { pem: EXPIRED_PEM, revocation: revocation() })]);

    expect(resolveCertificateStatus(rows[0])).toBe(CertStatus.REVOKED);
  });

  test("stays imported with a note when its revocation can't be saved, and the next read saves it", async () => {
    const { scan, rows, certificateDAL, announced, upserts } = setup({ stored: [storedCertificate()] });
    certificateDAL.update.mockRejectedValueOnce(new Error("db blip"));
    const certificates = [cert("a", { revocation: revocation() })];

    const first = await scan(certificates);
    const readsAfterFirst = acmReader.readAcmPair.mock.calls.length;
    expect(rows[0].status).toBe(CertStatus.ACTIVE);
    expect(announced()).toEqual(SILENT);
    expect(upserts()[0].certificateIds).toEqual(["cert-stored"]);
    expect(first.message).toBe(
      "AWS Certificate Manager in us-east-1 (prod-aws): Infisical could not save that 1 certificate was revoked in AWS. The next scan reads it again."
    );
    expect(first.outcome.failure).toBeUndefined();

    const second = await scan(certificates, { run: first.run });
    expect(acmReader.readAcmPair.mock.calls.length).toBeGreaterThan(readsAfterFirst);
    expect(rows[0].status).toBe(CertStatus.REVOKED);
    expect(announced().audits).toHaveLength(1);
    expect(second.message).toBeNull();
  });

  test("inserted by this scan alerts nobody even when a later read of the scan is the one that saves the revocation", async () => {
    const { scan, rows, certificateDAL, announced } = setup();
    certificateDAL.update.mockRejectedValueOnce(new Error("db blip"));
    const certificates = [cert("a", { revocation: revocation() })];

    const { run } = await scan(certificates);
    await scan(certificates, { run });

    expect(rows[0].status).toBe(CertStatus.REVOKED);
    expect(announced()).toEqual(SILENT);
  });

  describe("whose body ACM no longer returns", () => {
    const withheld = (overrides: Partial<TAcmRevocation> = {}) =>
      cert("a", { pem: null, revocation: revocation(overrides) });

    test("is not imported, but the certificate its installation already links is marked and the row refreshed", async () => {
      const { scan, rows, findLinkedCertificates, announced, upserts } = setup({
        stored: [storedCertificate()],
        linked: [{ id: "cert-stored", serialNumber: "0A1B2C" }]
      });

      const { message, run } = await scan([withheld()], { notes: ["1 certificate could not be downloaded."] });

      expect(findLinkedCertificates).toHaveBeenCalledWith(
        "project-1",
        computeAwsAcmFingerprint(ACCOUNT, REGION, certArn("a")),
        "primary"
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: CertStatus.REVOKED, revokedAt: REVOKED_AT });
      expect(announced().audits).toHaveLength(1);
      expect(upserts()).toEqual([expect.objectContaining({ certificateIds: [], refreshOnly: true })]);
      expect(run.certificateIds.size).toBe(0);
      expect(message).toContain("could not be downloaded");
    });

    // An ACM entry keeps its ARN when it is renewed, so its row can still link the certificate it held before.
    test.each([
      ["the entry was renewed since the link was made", { serialNumber: "0a:1b:2d" }],
      ["AWS gives no serial number", { serialNumber: null }]
    ])("leaves the linked certificate alone when %s", async (_case, overrides) => {
      const before = storedCertificate();
      const { scan, rows } = setup({ stored: [before], linked: [{ id: "cert-stored", serialNumber: "0A1B2C" }] });

      await scan([withheld(overrides)]);

      expect(rows).toEqual([before]);
    });

    test("is noted and read again when the linked certificate can't be looked up", async () => {
      const { scan, findLinkedCertificates } = setup();
      findLinkedCertificates.mockRejectedValueOnce(new Error("db blip"));

      const { message } = await scan([withheld()]);

      expect(message).toContain("could not save that 1 certificate was revoked in AWS");
    });
  });

  test("read by two scans at once is audited and alerted once", async () => {
    const { scan, rows, announced } = setup({ stored: [storedCertificate()] });
    const certificates = [cert("a", { revocation: revocation() })];

    await Promise.all([scan(certificates), scan(certificates)]);

    expect(rows[0].status).toBe(CertStatus.REVOKED);
    expect(announced().audits).toHaveLength(1);
    expect(announced().alerts).toHaveLength(1);
    expect(announced().queuedAlerts).toHaveLength(1);
  });

  test.each([
    ["paused", { isActive: false, targetConfig: { connectionIds: [CONNECTION_ID], regions: [REGION] } }],
    [
      "edited to other regions",
      { isActive: true, targetConfig: { connectionIds: [CONNECTION_ID], regions: [AWSRegion.EU_WEST_1] } }
    ]
  ])("is left as it was when the job was %s during the read", async (_change, job) => {
    const before = storedCertificate();
    const { scan, rows, announced } = setup({ stored: [before], job });

    await scan([cert("a", { revocation: revocation() })]);

    expect(rows).toEqual([before]);
    expect(announced()).toEqual(SILENT);
    expect(upsertInstallationWithLinks).not.toHaveBeenCalled();
  });

  test("keeps its installation while ACM lists it, and loses only that row once deleted from ACM", async () => {
    const { scan, rows } = setup({
      stored: [storedCertificate()],
      existing: [
        { id: "store-row", arn: certArn("a") },
        { id: "alb-row", arn: ALB }
      ]
    });

    const whileListed = await scan([cert("a", { revocation: revocation(), inUseBy: [ALB] })]);
    expect(whileListed.run.removedInstallationIds.size).toBe(0);

    const onceDeleted = await scan([]);
    expect([...onceDeleted.run.removedInstallationIds]).toEqual(["store-row", "alb-row"]);
    expect(rows).toEqual([expect.objectContaining({ status: CertStatus.REVOKED, deletedAt: null })]);
  });
});
