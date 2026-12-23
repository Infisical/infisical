import * as x509 from "@peculiar/x509";

import { AppConnectionProvider, AWSRegion } from "@app/domains/platform/app-connections/ce/module";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { ActorType } from "@app/lib/auth/actor-types";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";
import { CertificateChangeVia } from "@app/services/certificate-common/certificate-change-attribution";
import { CertificateApplicationAlertEvent } from "@app/services/certificate/certificate-alert-events";
import { resolveCertificateStatus, revocationReasonToCrlCode } from "@app/services/certificate/certificate-fns";
import { CertStatus, CrlReason } from "@app/services/certificate/certificate-types";
import { PkiAlertEventType } from "@app/services/pki-alert-v2/pki-alert-v2-types";

import {
  TAcmCertificate,
  TAcmCertificateIdentity,
  TAcmPairCompleteness,
  TAcmPairSnapshot,
  TAcmRevocation
} from "./pki-discovery-aws-acm-reader";
import { AWS_ACM_SCAN, scanAwsAcmConnection } from "./pki-discovery-aws-acm-scan-fns";
import { computeCertFingerprint } from "./pki-discovery-fns";
import {
  buildHostScanMessage,
  TAppConnectionRow,
  THostScanDeps,
  THostScanOutcome,
  THostScanRun
} from "./pki-discovery-host-scan-fns";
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
const SECOND_CONNECTION_ID = "6e2f4a1b-3c5d-4e7f-9a21-3b4c5d6e7f80";
const REGION = AWSRegion.US_EAST_1;
const SCAN_TIME = new Date("2026-12-18T00:00:00Z");
const REVOKED_AT = new Date("2026-12-01T10:00:00Z");
const NOT_BEFORE = new Date("2025-01-01");
const NOT_AFTER = new Date("2099-01-01");
const ALB = `arn:aws:elasticloadbalancing:us-east-1:${ACCOUNT}:loadbalancer/app/web/50dc6c495c0c9188`;

const certArn = (id: string, region: AWSRegion = REGION) => `arn:aws:acm:${region}:${ACCOUNT}:certificate/${id}`;

let PEM = "";
let EXPIRED_PEM = "";
// Another certificate with PEM's serial number and dates, as two private CAs can issue.
let TWIN_PEM = "";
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
  [PEM, EXPIRED_PEM, TWIN_PEM] = await Promise.all([
    selfSigned("0a1b2c", "2099-01-01"),
    selfSigned("0a1b2d", "2025-06-01"),
    selfSigned("0a1b2c", "2099-01-01")
  ]);
});

const fingerprintOf = (pem: string) => computeCertFingerprint(Buffer.from(new x509.X509Certificate(pem).rawData));

const revocation = (overrides: Partial<TAcmRevocation> = {}): TAcmRevocation => ({
  revokedAt: REVOKED_AT,
  reason: CrlReason.KEY_COMPROMISE,
  bodyWithheld: false,
  ...overrides
});

// What AWS describes for PEM, for EXPIRED_PEM, and for a certificate that replaced one under its ARN.
const IDENTITY: TAcmCertificateIdentity = { serialNumber: "0a:1b:2c", notBefore: NOT_BEFORE, notAfter: NOT_AFTER };
const EXPIRED_IDENTITY = { ...IDENTITY, serialNumber: "0a:1b:2d", notAfter: new Date("2025-06-01") };
const REPLACED_IDENTITY = { ...IDENTITY, serialNumber: "0a:1b:2e" };

const cert = (id: string, overrides: Partial<TAcmCertificate> = {}): TAcmCertificate => ({
  arn: certArn(id),
  domainName: "shop.example.com",
  inUseBy: [],
  identity: IDENTITY,
  revocation: null,
  pem: PEM,
  chainPem: null,
  ...overrides
});

const withheld = (
  id: string,
  {
    arn = certArn(id),
    inUseBy = [],
    identity = IDENTITY,
    ...overrides
  }: Partial<TAcmRevocation> & Partial<Pick<TAcmCertificate, "arn" | "inUseBy" | "identity">> = {}
) => cert(id, { arn, inUseBy, identity, pem: null, revocation: revocation({ bodyWithheld: true, ...overrides }) });

const denied = (id: string, overrides: Partial<TAcmCertificate> = {}) => cert(id, { pem: null, ...overrides });

type TCertificateRow = {
  id: string;
  projectId: string;
  commonName: string;
  altNames?: string | null;
  serialNumber: string;
  fingerprintSha256: string;
  source: string | null;
  status: string;
  notBefore: Date;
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
  notBefore: NOT_BEFORE,
  notAfter: NOT_AFTER,
  deletedAt: null,
  applicationId: "application-1",
  ...overrides
});

type TFilter = Record<string, unknown> & { $notEqual?: Record<string, unknown>; $in?: Record<string, unknown[]> };

const comparable = (value: unknown) => (value instanceof Date ? value.getTime() : (value ?? null));

// Answers finds and conditional updates from the rows themselves, so a test sees what the scan's own condition lets through.
const certificateStore = (rows: TCertificateRow[]) => {
  const matching = ({ $notEqual = {}, $in = {}, ...filter }: TFilter) =>
    rows.filter(
      (row) =>
        Object.entries(filter).every(([key, value]) => comparable(Reflect.get(row, key)) === comparable(value)) &&
        Object.entries($in).every(([key, values]) => values.includes(Reflect.get(row, key))) &&
        Object.entries($notEqual).every(([key, value]) => Reflect.get(row, key) !== value)
    );
  let created = 0;
  return {
    primaryNode: vi.fn(() => "primary"),
    find: vi.fn(async (...[filter]: [TFilter, { tx?: unknown }?]) => matching(filter)),
    findOneLiveFirst: vi.fn(async (filter: TFilter) => matching(filter)[0]),
    create: vi.fn(async (data: Omit<TCertificateRow, "id" | "deletedAt" | "applicationId">) => {
      if (rows.some(({ serialNumber, deletedAt }) => serialNumber === data.serialNumber && !deletedAt)) {
        throw new DatabaseError({
          name: "Create",
          error: { code: DatabaseErrorCode.UniqueViolation, constraint: "certificates_serialnumber_live_unique" }
        });
      }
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
  regions = [REGION],
  job = { isActive: true, targetConfig: { connectionIds: [CONNECTION_ID], regions } },
  existing = []
}: {
  stored?: TCertificateRow[];
  regions?: AWSRegion[];
  job?: { isActive: boolean; targetConfig: TAwsAcmTargetConfig };
  existing?: { id: string; arn: string }[];
} = {}) => {
  const rows = stored.map((row) => ({ ...row }));
  const certificateDAL = certificateStore(rows);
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
  const findJob = vi.fn(async (): Promise<typeof job | undefined> => job);
  const notify = vi.fn();
  const queueCertificateEvent = vi.fn();
  const deps = {
    pkiDiscoveryConfigDAL: { findById: findJob },
    pkiCertificateInstallationDAL: {
      primaryNode: vi.fn(() => "primary"),
      findAwsAcmInstallations: vi.fn().mockResolvedValue(existing),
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

  type TReads = TAcmCertificate[] | Partial<Record<AWSRegion, TAcmCertificate[]>>;
  // Runs the connections in order as one run, then settles the run as executeHostScan does.
  const scanRun = async (reads: [string, TReads, TAcmPairCompleteness?][], run = startRun(), notes: string[] = []) => {
    acmReader.openAcmAccountSession.mockImplementation(async ({ connection }: { connection: { id: string } }) => ({
      connectionId: connection.id,
      accountId: ACCOUNT
    }));
    const outcomes: THostScanOutcome[] = [];
    for (const [connectionId, certificates, completeness = { kind: "complete" as const }] of reads) {
      acmReader.readAcmPair.mockImplementation(
        async (session: { connectionId: string }, region: AWSRegion): Promise<TAcmPairSnapshot> => ({
          accountId: ACCOUNT,
          region,
          connectionId: session.connectionId,
          certificates: Array.isArray(certificates) ? certificates : (certificates[region] ?? []),
          completeness,
          notes
        })
      );
      const name = connectionId === CONNECTION_ID ? "prod-aws" : "audit-aws";
      const connection = { id: connectionId, orgId: "org-1", app: AppConnectionProvider.AWS, name };
      // eslint-disable-next-line no-await-in-loop
      outcomes.push(await scanAwsAcmConnection(connection as unknown as TAppConnectionRow, name, run, deps));
    }
    const placedIssues = (await AWS_ACM_SCAN.settleRun?.(run, deps)) ?? [];
    return { outcomes, run, message: buildHostScanMessage([...outcomes, { issues: [], placedIssues }]) };
  };
  const scan = async (certificates: TReads, { run = startRun() } = {}) => {
    const { outcomes, message } = await scanRun([[CONNECTION_ID, certificates]], run);
    return { outcome: outcomes[0], run, message };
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
          locationDetails: { arn: string; inUse?: boolean };
        }
    );
  return {
    rows,
    certificateDAL,
    findJob,
    createAuditLog,
    queueCertificateEvent,
    scan,
    scanRun,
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
    ["imported into Infisical", { source: CertificateSource.Imported }]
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

    test.each(orders)("in two regions and new to the inventory alerts nobody, %s", async (_order, revoked) => {
      const regions = [AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1];
      const { scan, rows, announced } = setup({ regions });

      await scan(
        Object.fromEntries(
          regions.map((region, i) => [
            region,
            [cert("a", { arn: certArn("a", region), revocation: revoked[i] ? revocation() : null })]
          ])
        )
      );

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

    await scan([cert("a", { pem: EXPIRED_PEM, identity: EXPIRED_IDENTITY, revocation: revocation() })]);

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

  test("new to the inventory is saved as Revoked in the write that creates it, so no failure leaves it Active to alert later", async () => {
    const { scan, rows, certificateDAL, announced } = setup();
    certificateDAL.update.mockRejectedValue(new Error("db blip"));
    const certificates = [cert("a", { revocation: revocation() })];

    const { message } = await scan(certificates);
    await scan(certificates);

    expect(certificateDAL.create).toHaveBeenCalledWith(expect.objectContaining({ status: CertStatus.REVOKED }), "tx");
    expect(rows).toEqual([expect.objectContaining({ status: CertStatus.REVOKED, revokedAt: REVOKED_AT })]);
    expect(message).toBeNull();
    expect(announced()).toEqual(SILENT);
  });

  test("new to the inventory is not created when its save fails, and the next scan creates it as Revoked, silently", async () => {
    const { scan, rows, certificateDAL, announced } = setup();
    certificateDAL.transaction.mockRejectedValueOnce(new Error("db blip"));
    const certificates = [cert("a", { revocation: revocation() })];

    const first = await scan(certificates);
    expect(rows).toEqual([]);
    expect(first.message).toContain("could not be saved. The next scan reads it again.");

    await scan(certificates);
    expect(rows).toEqual([expect.objectContaining({ status: CertStatus.REVOKED })]);
    expect(announced()).toEqual(SILENT);
  });

  describe("whose body ACM no longer returns", () => {
    const NOTE =
      "1 certificate is revoked and AWS Certificate Manager no longer returns it, so Infisical couldn't add it. To stop this message, delete it from AWS Certificate Manager. If an AWS resource uses it, remove it from that resource first.";

    test("is noted once with what to do on every scan when Infisical never discovered it, and the region stays complete", async () => {
      const { scan, rows, upserts } = setup({ existing: [{ id: "stale-row", arn: certArn("gone") }] });

      const first = await scan([withheld("a")]);
      const second = await scan([withheld("a")]);

      const message = `AWS Certificate Manager in us-east-1 (prod-aws): ${NOTE}`;
      expect(first.message).toBe(message);
      expect(second.message).toBe(message);
      expect(first.outcome.scannedTargets?.[0].status).toBe("complete");
      expect([...first.run.removedInstallationIds]).toEqual(["stale-row"]);
      expect(rows).toEqual([]);
      expect(upserts()[0]).toMatchObject({ certificateIds: [], refreshOnly: true });
    });

    test("is counted with the others in the region", async () => {
      const { message } = await setup().scan([withheld("a"), withheld("b")]);

      expect(message).toBe(
        "AWS Certificate Manager in us-east-1 (prod-aws): 2 certificates are revoked and AWS Certificate Manager no longer returns them, so Infisical couldn't add them. To stop this message, delete them from AWS Certificate Manager. If an AWS resource uses one, remove it from that resource first."
      );
    });

    test("is marked, audited and not noted when any scan already discovered it, with or without an installation in ACM", async () => {
      const { scan, rows, certificateDAL, announced } = setup({ stored: [storedCertificate()] });

      const { message, run } = await scan([withheld("a")]);

      expect(rows).toEqual([expect.objectContaining({ status: CertStatus.REVOKED, revokedAt: REVOKED_AT })]);
      expect(announced().audits).toHaveLength(1);
      expect(announced().alerts).toHaveLength(1);
      expect(message).toBeNull();
      expect([...run.certificateIds]).toEqual(["cert-stored"]);
      expect(run.installationIds.size).toBe(1);
      expect(certificateDAL.find.mock.calls[0][1]).toEqual({ tx: "primary" });
    });

    const linksByArn = (upserts: { locationDetails: { arn: string }; certificateIds: string[] }[]) =>
      Object.fromEntries(upserts.map(({ locationDetails, certificateIds }) => [locationDetails.arn, certificateIds]));

    test.each([
      ["discovered by another scan", {}],
      ["issued by Infisical", { source: CertificateSource.Issued }],
      ["imported into Infisical", { source: CertificateSource.Imported }]
    ])(
      "and that was %s gets its ACM installation and its load balancer's link, each written once",
      async (_origin, overrides) => {
        const { scan, upserts } = setup({
          stored: [storedCertificate(overrides)],
          existing: [
            { id: "acm-row", arn: certArn("a") },
            { id: "alb-row", arn: ALB }
          ]
        });

        const { run } = await scan([
          withheld("a", { inUseBy: [ALB] }),
          cert("b", { pem: EXPIRED_PEM, identity: EXPIRED_IDENTITY, inUseBy: [ALB] })
        ]);

        expect(upserts()).toHaveLength(3);
        expect(linksByArn(upserts())).toEqual({
          [certArn("a")]: ["cert-stored"],
          [certArn("b")]: ["cert-new-1"],
          [ALB]: ["cert-stored", "cert-new-1"]
        });
        upserts().forEach((upsert) =>
          expect(upsert).toMatchObject({ refreshOnly: false, replaceCertificateLinks: true })
        );
        expect(run.installationIds.size).toBe(3);
        expect([...run.certificateIds].sort()).toEqual(["cert-new-1", "cert-stored"]);
        expect(run.removedInstallationIds.size).toBe(0);
      }
    );

    test("and that nobody knows leaves its load balancer the other certificate, without replacing links", async () => {
      const { scan, upserts } = setup();

      await scan([
        withheld("a", { inUseBy: [ALB] }),
        cert("b", { pem: EXPIRED_PEM, identity: EXPIRED_IDENTITY, inUseBy: [ALB] })
      ]);

      expect(upserts().find(({ locationDetails }) => locationDetails.arn === ALB)).toMatchObject({
        certificateIds: ["cert-new-1"],
        refreshOnly: false,
        replaceCertificateLinks: false
      });
    });

    test("is matched to the discovered record when Infisical also holds one it issued under another spelling", async () => {
      const issued = storedCertificate({
        id: "cert-issued",
        serialNumber: "0a1b2c",
        source: CertificateSource.Issued,
        fingerprintSha256: ""
      });
      const { scan, rows, upserts } = setup({ stored: [issued, storedCertificate()] });

      const { message } = await scan([withheld("a")]);

      expect(rows).toEqual([issued, expect.objectContaining({ status: CertStatus.REVOKED })]);
      expect(upserts()[0].certificateIds).toEqual(["cert-stored"]);
      expect(message).toBeNull();
    });

    test("writes nothing and is noted when the job can't be read at the end of the run", async () => {
      const before = storedCertificate();
      const { scan, rows, findJob, upserts } = setup({ stored: [before] });
      findJob.mockImplementationOnce(findJob.getMockImplementation()!).mockRejectedValue(new Error("db blip"));

      const { message } = await scan([withheld("a", { inUseBy: [ALB] })]);

      expect(rows).toEqual([before]);
      expect(upserts()).toEqual([]);
      expect(message).toContain("2 installations could not be saved. The next scan reads them again.");
    });

    test("is linked even when its revocation can't be saved", async () => {
      const { scan, certificateDAL, upserts } = setup({ stored: [storedCertificate()] });
      certificateDAL.update.mockRejectedValueOnce(new Error("db blip"));

      const { message } = await scan([withheld("a")]);

      expect(upserts()).toEqual([expect.objectContaining({ certificateIds: ["cert-stored"] })]);
      expect(message).toContain("could not save that 1 certificate was revoked in AWS");
    });

    test("is noted when its installation can't be saved", async () => {
      const { scan } = setup({ stored: [storedCertificate()] });
      upsertInstallationWithLinks.mockRejectedValueOnce(new Error("db blip"));

      const { message } = await scan([withheld("a")]);

      expect(message).toBe(
        "AWS Certificate Manager in us-east-1 (prod-aws): 1 installation could not be saved. The next scan reads it again."
      );
    });

    test("and that a second connection can download is written from that connection's read only", async () => {
      const { scanRun, upserts } = setup();
      const undownloaded = withheld("a", { bodyWithheld: false, inUseBy: [ALB] });

      const { run } = await scanRun(
        [
          [CONNECTION_ID, [undownloaded]],
          [SECOND_CONNECTION_ID, [cert("a", { revocation: revocation(), inUseBy: [ALB] })]]
        ],
        undefined,
        ["1 certificate could not be downloaded."]
      );

      expect(upserts()).toHaveLength(2);
      expect(linksByArn(upserts())).toEqual({ [certArn("a")]: ["cert-new-1"], [ALB]: ["cert-new-1"] });
      expect(run.installationIds.size).toBe(2);
    });

    test.each(["0a:1b:2c", "0A:1B:2C", "00:0a:1b:2c", "a:1b:2c"])("matches serial number %s", async (serialNumber) => {
      const { scan, rows } = setup({ stored: [storedCertificate()] });

      await scan([withheld("a", { identity: { ...IDENTITY, serialNumber } })]);

      expect(rows[0].status).toBe(CertStatus.REVOKED);
    });

    test.each([
      ["already Revoked", { status: CertStatus.REVOKED, revokedAt: new Date("2026-01-01") }],
      ["issued by Infisical", { source: CertificateSource.Issued }],
      ["imported into Infisical", { source: CertificateSource.Imported }]
    ])("is neither changed nor noted when the inventory holds it as %s", async (_state, overrides) => {
      const before = storedCertificate(overrides);
      const { scan, rows, announced } = setup({ stored: [before] });

      const { message } = await scan([withheld("a")]);

      expect(rows).toEqual([before]);
      expect(announced()).toEqual(SILENT);
      expect(message).toBeNull();
    });

    test.each<[string, Partial<TCertificateRow>[], TAcmCertificate["identity"]]>([
      ["another serial number", [{}], { ...IDENTITY, serialNumber: "0a:1b:2d" }],
      ["another start of validity", [{}], { ...IDENTITY, notBefore: new Date("2025-01-02") }],
      ["another end of validity", [{}], { ...IDENTITY, notAfter: new Date("2098-01-01") }],
      ["no identity from AWS", [{}], null],
      ["another project", [{ projectId: "project-2" }], IDENTITY],
      ["a deleted record", [{ deletedAt: new Date("2026-11-01") }], IDENTITY],
      ["two records", [{}, { id: "cert-other", serialNumber: "0a1b2c" }], IDENTITY]
    ])("marks nothing and is noted when the only match is on %s", async (_case, overrides, awsIdentity) => {
      const stored = overrides.map((override) => storedCertificate(override));
      const { scan, rows } = setup({ stored });

      const { message } = await scan([withheld("a", { identity: awsIdentity })]);

      expect(rows).toEqual(stored);
      expect(message).toContain(NOTE);
    });

    test.each([
      ["common name, in any letter case", "Shop.Example.com", {}],
      ["other names", "api.example.com", { altNames: "shop.example.com, API.example.com" }]
    ])("is marked when AWS's domain is one of the record's %s", async (_where, domainName, overrides) => {
      const { scan, rows } = setup({ stored: [storedCertificate(overrides)] });

      const { message } = await scan([{ ...withheld("a"), domainName }]);

      expect(rows[0].status).toBe(CertStatus.REVOKED);
      expect(message).toBeNull();
    });

    test.each([
      ["another domain", "other.example.com"],
      ["no domain", null]
    ])("is linked but not marked, and noted, when AWS gives %s", async (_case, domainName) => {
      const before = storedCertificate();
      const { scan, rows, announced, upserts } = setup({ stored: [before] });

      const { message } = await scan([{ ...withheld("a"), domainName }]);

      expect(rows).toEqual([before]);
      expect(announced()).toEqual(SILENT);
      expect(upserts()).toEqual([expect.objectContaining({ certificateIds: ["cert-stored"] })]);
      expect(message).toContain(NOTE);
    });

    test("is still marked, without a second note, when the body is missing for another reason", async () => {
      const { scan, rows } = setup({ stored: [storedCertificate()] });

      const known = await scan([withheld("a", { bodyWithheld: false })]);
      const unknown = await setup().scan([withheld("a", { bodyWithheld: false })]);

      expect(rows[0].status).toBe(CertStatus.REVOKED);
      expect(known.message).toBeNull();
      expect(unknown.message).toBeNull();
    });

    describe("while another entry in the same run still returns it", () => {
      const EU = AWSRegion.EU_WEST_1;
      const reads: [string, () => [string, TAcmCertificate[] | Partial<Record<AWSRegion, TAcmCertificate[]>>][]][] = [
        ["earlier in the region", () => [[CONNECTION_ID, { [REGION]: [cert("b"), withheld("a")] }]]],
        ["later in the region", () => [[CONNECTION_ID, { [REGION]: [withheld("a"), cert("b")] }]]],
        [
          "in a later region",
          () => [[CONNECTION_ID, { [REGION]: [withheld("a")], [EU]: [cert("b", { arn: certArn("b", EU) })] }]]
        ],
        [
          "in an earlier region",
          () => [[CONNECTION_ID, { [REGION]: [cert("b")], [EU]: [withheld("a", { arn: certArn("a", EU) })] }]]
        ]
      ];

      test.each(reads)(
        "%s is Revoked in that run, silently because the run added it, and not noted",
        async (_order, read) => {
          const { scanRun, rows, announced, upserts } = setup({ regions: [REGION, EU] });

          const { message } = await scanRun(read());

          expect(upserts()).toHaveLength(2);
          upserts().forEach(({ certificateIds }) => expect(certificateIds).toEqual([rows[0].id]));

          expect(rows).toEqual([expect.objectContaining({ status: CertStatus.REVOKED })]);
          expect(announced()).toEqual(SILENT);
          expect(message).toBeNull();
        }
      );
    });

    describe("when several connections read the region", () => {
      const NLB = `arn:aws:elasticloadbalancing:us-east-1:${ACCOUNT}:loadbalancer/net/edge/60dc6c495c0c9199`;
      const PARTIAL: TAcmPairCompleteness = { kind: "partial", reason: "capped" };
      const COMPLETE: TAcmPairCompleteness = { kind: "complete" };
      const DENIED = ["1 certificate could not be downloaded."];
      const revokedA = (inUseBy = [ALB]) => withheld("a", { inUseBy });
      const readableB = (inUseBy = [ALB]) => cert("b", { pem: EXPIRED_PEM, identity: EXPIRED_IDENTITY, inUseBy });
      const unreadableB = () => denied("b", { identity: EXPIRED_IDENTITY, inUseBy: [ALB] });

      // Certificates are built inside each test, because their PEM only exists once beforeAll ran.
      type TRead = [() => TAcmCertificate[], TAcmPairCompleteness];
      // Applies the run's writes in order as the database would. The load balancer already links a certificate no read
      // names, so a write that replaces links shows.
      const linksAfter = async (first: TRead, second: TRead, ...later: TRead[]) => {
        const { scanRun, rows, upserts } = setup({ stored: [storedCertificate()] });
        const connectionIds = [CONNECTION_ID, SECOND_CONNECTION_ID, CONNECTION_ID];
        const { message, run } = await scanRun(
          [first, second, ...later].map(([certificates, completeness], i) => [
            connectionIds[i],
            certificates(),
            completeness
          ]),
          undefined,
          DENIED
        );
        const idOf = (pem: string) => rows.find((row) => row.fingerprintSha256 === fingerprintOf(pem))?.id;
        const nameOf = (id: string) => ({ [`${idOf(PEM)}`]: "a", [`${idOf(EXPIRED_PEM)}`]: "b" })[id] ?? id;
        const links = new Map<string, Set<string>>([[ALB, new Set(["old"])]]);
        const inUse = new Map<string, boolean | undefined>();
        upserts().forEach(({ locationDetails, certificateIds, replaceCertificateLinks }) => {
          const { arn } = locationDetails;
          const kept = replaceCertificateLinks ? [] : (links.get(arn) ?? []);
          links.set(arn, new Set([...kept, ...certificateIds.map(nameOf)]));
          inUse.set(arn, locationDetails.inUse);
        });
        return { linksOf: (arn: string) => [...(links.get(arn) ?? [])].sort(), inUse, message, run };
      };

      const bothOrders = (one: TRead, other: TRead): [string, TRead, TRead][] => [
        ["in that order", one, other],
        ["in the other order", other, one]
      ];

      test.each(bothOrders([() => [revokedA(), readableB()], PARTIAL], [() => [revokedA()], PARTIAL]))(
        "a certificate only one of two partial reads names stays linked while the other waits, %s",
        async (_order, first, second) => {
          const { linksOf } = await linksAfter(first, second);

          expect(linksOf(ALB)).toEqual(["a", "b", "old"]);
        }
      );

      test.each(bothOrders([() => [revokedA()], PARTIAL], [() => [readableB()], PARTIAL]))(
        "a partial read that waits for nothing keeps what the other waits for, %s",
        async (_order, first, second) => {
          const { linksOf } = await linksAfter(first, second);

          expect(linksOf(ALB)).toEqual(["a", "b", "old"]);
          expect(linksOf(certArn("a"))).toEqual(["a"]);
        }
      );

      test.each(bothOrders([() => [revokedA(), unreadableB()], PARTIAL], [() => [revokedA(), readableB()], PARTIAL]))(
        "a certificate only one of two partial reads can download is linked, %s",
        async (_order, first, second) => {
          const { linksOf } = await linksAfter(first, second);

          expect(linksOf(ALB)).toEqual(["a", "b", "old"]);
        }
      );

      test.each(
        bothOrders(
          [() => [revokedA([ALB, NLB]), readableB([NLB])], PARTIAL],
          [() => [cert("a", { revocation: revocation(), inUseBy: [ALB] })], PARTIAL]
        )
      )(
        "a certificate one partial read downloads is linked to every resource the other named, %s",
        async (_order, first, second) => {
          const { linksOf } = await linksAfter(first, second);

          expect(linksOf(ALB)).toEqual(["a", "old"]);
          expect(linksOf(NLB)).toEqual(["a", "b"]);
        }
      );

      test("a later complete read takes over everything an earlier partial read left waiting", async () => {
        const { linksOf } = await linksAfter(
          [() => [revokedA([ALB, NLB]), readableB()], PARTIAL],
          [() => [revokedA(), readableB([])], COMPLETE]
        );

        expect(linksOf(ALB)).toEqual(["a"]);
        expect(linksOf(NLB)).toEqual([]);
      });

      test("a later complete read that no longer lists the revoked certificate leaves nothing waiting", async () => {
        const { linksOf, message } = await linksAfter(
          [() => [withheld("a", { inUseBy: [ALB], identity: null })], PARTIAL],
          [() => [readableB()], COMPLETE]
        );

        expect(linksOf(ALB)).toEqual(["b"]);
        expect(linksOf(certArn("a"))).toEqual([]);
        expect(message).not.toContain("is revoked and AWS Certificate Manager no longer returns it");
      });

      test.each([
        ["waits for the same certificate", () => [revokedA()]],
        ["waits for nothing", () => [denied("c", { identity: null, inUseBy: [NLB] })]]
      ])("an earlier complete read still replaces links when a later partial read %s", async (_later, certificates) => {
        const { linksOf } = await linksAfter([() => [revokedA(), readableB()], COMPLETE], [certificates, PARTIAL]);

        expect(linksOf(ALB)).toEqual(["a", "b"]);
      });

      test("a later partial read that names a certificate the complete read did not adds it and removes nothing", async () => {
        const { linksOf } = await linksAfter([() => [revokedA()], COMPLETE], [() => [readableB()], PARTIAL]);

        expect(linksOf(ALB)).toEqual(["a", "b", "old"]);
      });

      test.each([
        ["complete", COMPLETE],
        ["partial", PARTIAL]
      ])(
        "a certificate an earlier %s read downloaded is known to a complete read that could not, so it replaces links",
        async (_kind, completeness) => {
          const { linksOf } = await linksAfter(
            [() => [revokedA(), readableB()], completeness],
            [() => [revokedA(), unreadableB()], COMPLETE]
          );

          expect(linksOf(ALB)).toEqual(["a", "b"]);
        }
      );

      test("a later partial read that can't download it and calls it issued doesn't undo what AWS said of its revocation", async () => {
        const { linksOf, run } = await linksAfter(
          [() => [revokedA()], PARTIAL],
          [() => [denied("a", { inUseBy: [ALB] })], PARTIAL]
        );

        expect(linksOf(certArn("a"))).toEqual(["a"]);
        expect(linksOf(ALB)).toEqual(["a", "old"]);
        expect([...run.certificateIds]).toEqual(["cert-stored"]);
      });

      test("two partial reads that together name every certificate still remove nothing", async () => {
        const { linksOf } = await linksAfter([() => [revokedA()], PARTIAL], [() => [revokedA(), readableB()], PARTIAL]);

        expect(linksOf(ALB)).toContain("old");
      });

      test.each([
        ["an earlier complete read over a partial one", COMPLETE, PARTIAL, true],
        ["a later complete read over a partial one", PARTIAL, COMPLETE, false],
        ["the later of two partial reads", PARTIAL, PARTIAL, false]
      ])("whether it is in use comes from %s", async (_source, first, second, expected) => {
        const { inUse } = await linksAfter([() => [revokedA()], first], [() => [revokedA([])], second]);

        expect(inUse.get(certArn("a"))).toBe(expected);
      });

      test("the complete read still decides whether it is in use after two partial reads, one naming another certificate", async () => {
        const { inUse, linksOf } = await linksAfter(
          [() => [revokedA()], COMPLETE],
          [() => [revokedA([]), readableB()], PARTIAL],
          [() => [revokedA([])], PARTIAL]
        );

        expect(inUse.get(certArn("a"))).toBe(true);
        expect(linksOf(ALB)).toEqual(["a", "b", "old"]);
      });

      const replacedA = (inUseBy: string[]) => denied("a", { identity: REPLACED_IDENTITY, inUseBy });

      test.each(bothOrders([() => [cert("a", { inUseBy: [ALB] })], PARTIAL], [() => [replacedA([ALB, NLB])], PARTIAL]))(
        "a resource named only by the read that couldn't download the replacement is not linked to the replaced certificate, %s",
        async (_order, first, second) => {
          const { linksOf } = await linksAfter(first, second);

          expect(linksOf(NLB)).toEqual([]);
          expect(linksOf(ALB)).toEqual(["a", "old"]);
        }
      );

      test.each(
        bothOrders(
          [() => [cert("a", { inUseBy: [ALB] })], PARTIAL],
          [() => [denied("a", { identity: null, inUseBy: [ALB, NLB] })], PARTIAL]
        )
      )(
        "a resource named only by a read AWS gave no identity is not linked to what the other read found there, %s",
        async (_order, first, second) => {
          const { linksOf } = await linksAfter(first, second);

          expect(linksOf(NLB)).toEqual([]);
        }
      );

      test("a replacement that a complete read downloads takes the replaced certificate's links", async () => {
        const { linksOf } = await linksAfter(
          [() => [cert("a", { inUseBy: [ALB] })], COMPLETE],
          [() => [cert("a", { pem: EXPIRED_PEM, identity: EXPIRED_IDENTITY, inUseBy: [ALB, NLB] })], COMPLETE]
        );

        expect(linksOf(certArn("a"))).toEqual(["b"]);
        expect(linksOf(ALB)).toEqual(["b"]);
        expect(linksOf(NLB)).toEqual(["b"]);
      });

      test("a replacement known from another scan is linked in place of the replaced certificate", async () => {
        const { scanRun, upserts } = setup({
          stored: [storedCertificate({ id: "cert-replacement", serialNumber: "0A1B2E", fingerprintSha256: "other" })]
        });

        await scanRun(
          [
            [CONNECTION_ID, [cert("a", { inUseBy: [ALB] })]],
            [SECOND_CONNECTION_ID, [replacedA([ALB, NLB])]]
          ],
          undefined,
          DENIED
        );

        const last = Object.fromEntries(upserts().map((upsert) => [upsert.locationDetails.arn, upsert]));
        [certArn("a"), ALB, NLB].forEach((arn) =>
          expect(last[arn]).toMatchObject({ certificateIds: ["cert-replacement"], replaceCertificateLinks: true })
        );
      });

      const unknownA = (bodyWithheld: boolean) => withheld("a", { bodyWithheld, identity: null });
      test.each([
        ["first", () => [unknownA(true)], () => [unknownA(false)], "prod-aws"],
        ["second", () => [unknownA(false)], () => [unknownA(true)], "audit-aws"]
      ])("is noted once when only the %s read learned that ACM withholds it", async (_which, first, second, label) => {
        const { message } = await linksAfter([first, PARTIAL], [second, PARTIAL]);

        expect(message?.split(NOTE)).toHaveLength(2);
        expect(message).toContain(label);
      });

      test.each(
        bothOrders([() => [cert("a", { revocation: revocation() })], PARTIAL], [() => [withheld("a")], PARTIAL])
      )("is not noted as missing when one of the reads imported it, %s", async (_order, first, second) => {
        const { message, linksOf } = await linksAfter(first, second);

        expect(message).not.toContain(NOTE);
        expect(linksOf(certArn("a"))).toEqual(["a"]);
      });
    });

    test("does not make a second connection to the account read the region again", async () => {
      const { scanRun } = setup();

      const { outcomes, message } = await scanRun([
        [CONNECTION_ID, [withheld("a")]],
        [SECOND_CONNECTION_ID, [withheld("a")]]
      ]);

      expect(acmReader.readAcmPair).toHaveBeenCalledTimes(1);
      expect(outcomes[1].scannedTargets?.[0]).toMatchObject({ status: "complete", readBy: "prod-aws" });
      expect(message).toBe(`AWS Certificate Manager in us-east-1 (prod-aws): ${NOTE}`);
    });

    test("is noted as unsaved when it can't be looked up, and does not fail the scan", async () => {
      const { scan, rows, certificateDAL } = setup({ stored: [storedCertificate()] });
      certificateDAL.find.mockRejectedValueOnce(new Error("db blip"));

      const { message } = await scan([withheld("a")]);

      expect(message).toBe(
        "AWS Certificate Manager in us-east-1 (prod-aws): 1 installation could not be saved. The next scan reads it again."
      );
      expect(rows[0].status).toBe(CertStatus.ACTIVE);
    });

    test("is left alone when the job stopped scanning the region before the run ended", async () => {
      const before = storedCertificate();
      const { scan, rows, findJob, upserts } = setup({ stored: [before] });
      findJob.mockImplementationOnce(findJob.getMockImplementation()!).mockResolvedValue(undefined);

      const { message, run, outcome } = await scan([withheld("a", { inUseBy: [ALB] })]);

      expect(rows).toEqual([before]);
      expect(upserts()).toEqual([]);
      expect(run.installationIds.size).toBe(0);
      expect(outcome.scannedTargets?.[0].status).toBe("partial");
      expect(message).toBe(
        "AWS Certificate Manager in us-east-1 (prod-aws): The job changed while this region's results were being saved, so the rest were ignored."
      );
    });
  });

  // AWS returned these, so Infisical knows they are not the certificate that shares their serial number and dates.
  describe("that Infisical read but did not add", () => {
    const PARTIAL: TAcmPairCompleteness = { kind: "partial", reason: "capped" };
    const twin = (overrides: Partial<TAcmCertificate> = {}) =>
      cert("a", { pem: TWIN_PEM, inUseBy: [ALB], ...overrides });
    const expectNothingLinked = (upserts: ReturnType<ReturnType<typeof setup>["upserts"]>) => {
      expect(upserts.length).toBeGreaterThan(0);
      upserts.forEach((upsert) =>
        expect(upsert).toMatchObject({ certificateIds: [], refreshOnly: true, replaceCertificateLinks: false })
      );
    };
    const states = [
      ["issued", null],
      ["revoked", revocation()]
    ] as const;

    test.each(states)(
      "because of its serial number is named, and leaves the certificate that has it alone, when %s in ACM",
      async (_state, revoked) => {
        const before = storedCertificate();
        const { scan, rows, announced, upserts } = setup({ stored: [before] });

        const { message, run } = await scan([twin({ revocation: revoked })]);

        expect(rows).toEqual([before]);
        expect(announced()).toEqual(SILENT);
        expectNothingLinked(upserts());
        expect(run.certificateIds.size).toBe(0);
        expect(message).toBe(
          "AWS Certificate Manager in us-east-1 (prod-aws): Infisical couldn't add shop.example.com (a), because Infisical already has another certificate with the same serial number."
        );
      }
    );

    test.each(states)(
      "because its save failed leaves the certificate with its serial number alone, when %s in ACM",
      async (_state, revoked) => {
        const before = storedCertificate();
        const { scan, scanRun, rows, announced, upserts } = setup({ stored: [before] });
        const { run } = await scanRun([]);
        vi.mocked(run.ctx.kmsEncryptor).mockRejectedValue(new Error("KMS down"));

        await scan([twin({ revocation: revoked })], { run });

        expect(rows).toEqual([before]);
        expect(announced()).toEqual(SILENT);
        expectNothingLinked(upserts());
      }
    );

    const refused = (): TAcmCertificate[] => [twin({ revocation: revocation() })];
    const undownloaded = (): TAcmCertificate[] => [
      withheld("a", { inUseBy: [ALB] }),
      withheld("b", { arn: certArn("b"), inUseBy: [ALB], bodyWithheld: false })
    ];
    test.each([
      ["after", refused, undownloaded],
      ["before", undownloaded, refused]
    ])(
      "is not taken for that certificate by a connection that is denied its body %s the read that got it",
      async (_order, first, second) => {
        const before = storedCertificate();
        const { scanRun, rows, announced, upserts } = setup({ stored: [before] });

        await scanRun([
          [CONNECTION_ID, first(), PARTIAL],
          [SECOND_CONNECTION_ID, second(), PARTIAL]
        ]);

        expect(rows).toEqual([before]);
        expect(announced()).toEqual(SILENT);
        expectNothingLinked(upserts());
      }
    );

    describe("beside a revoked entry with the same serial number and dates that AWS withholds", () => {
      const EU = AWSRegion.EU_WEST_1;
      const WITHHELD = certArn("withheld");
      const euCert = (overrides: Partial<TAcmCertificate> = {}) => cert("b", { arn: certArn("b", EU), ...overrides });
      const linksOf = (upserts: ReturnType<ReturnType<typeof setup>["upserts"]>) =>
        upserts.find(({ locationDetails }) => locationDetails.arn === WITHHELD)?.certificateIds;
      // Scans both regions at once in one run whose saves go through `encrypt`.
      const scanBoth = async (
        harness: ReturnType<typeof setup>,
        us: TAcmCertificate,
        eu: TAcmCertificate,
        encrypt?: () => Promise<{ cipherTextBlob: Buffer }>
      ) => {
        const { run } = await harness.scanRun([]);
        if (encrypt) vi.mocked(run.ctx.kmsEncryptor).mockImplementation(encrypt);
        return harness.scan({ [REGION]: [us, withheld("withheld")], [EU]: [eu] }, { run });
      };
      const saved = { cipherTextBlob: Buffer.from("encrypted") };

      test.each([
        ["before", async () => {}],
        ["after", async (rows: TCertificateRow[]) => vi.waitFor(() => expect(rows).toHaveLength(1))]
      ])(
        "a failed save %s the same body is imported does not keep that entry from its certificate",
        async (order, untilFailure) => {
          const harness = setup({ regions: [REGION, EU] });
          const failure = Promise.withResolvers<void>();
          let saves = 0;

          await scanBoth(harness, cert("a"), euCert(), async () => {
            saves += 1;
            if (saves > 1) {
              if (order === "before") await failure.promise;
              return saved;
            }
            await untilFailure(harness.rows);
            setImmediate(failure.resolve);
            throw new Error("KMS down");
          });

          expect(saves).toBe(2);
          expect(harness.rows).toEqual([expect.objectContaining({ status: CertStatus.REVOKED })]);
          expect(linksOf(harness.upserts())).toEqual([harness.rows[0].id]);
        }
      );

      test("a body that could not be saved twice still keeps that entry from a certificate that looks the same", async () => {
        const before = storedCertificate();
        const harness = setup({ stored: [before], regions: [REGION, EU] });

        await scanBoth(harness, twin(), euCert({ pem: TWIN_PEM }), async () => {
          throw new Error("KMS down");
        });

        expect(harness.rows).toEqual([before]);
        expect(harness.announced()).toEqual(SILENT);
        expect(linksOf(harness.upserts())).toEqual([]);
      });

      test("another body refused for its serial number still keeps that entry from the body that was imported", async () => {
        const before = storedCertificate();
        const harness = setup({ stored: [before], regions: [REGION, EU] });

        await scanBoth(harness, cert("a"), euCert({ pem: TWIN_PEM }));

        expect(harness.rows).toEqual([before]);
        expect(harness.announced()).toEqual(SILENT);
        expect(linksOf(harness.upserts())).toEqual([]);
      });
    });

    test("because it was deleted from the inventory is named, not linked, counted or added again", async () => {
      const before = storedCertificate({ deletedAt: new Date("2026-11-01") });
      const { scan, rows, announced, upserts } = setup({ stored: [before] });

      const { message, run } = await scan([cert("a", { inUseBy: [ALB], revocation: revocation() })]);

      expect(rows).toEqual([before]);
      expect(announced()).toEqual(SILENT);
      expectNothingLinked(upserts());
      expect(run.certificateIds.size).toBe(0);
      expect(message).toBe(
        "AWS Certificate Manager in us-east-1 (prod-aws): Infisical didn't add shop.example.com (a), because it was deleted from the inventory."
      );
    });
  });

  describe("that isn't revoked and can't be downloaded", () => {
    const DENIAL = "1 certificate could not be downloaded, so it was not imported. Access denied.";
    const scanDenied = async (certificate: TAcmCertificate, stored: TCertificateRow[]) => {
      const harness = setup({ stored, existing: [{ id: "stale-row", arn: certArn("gone") }] });
      const { message, run } = await harness.scanRun([[CONNECTION_ID, [certificate]]], undefined, [DENIAL]);
      return { ...harness, message, run };
    };

    test.each([
      ["discovered by another scan", {}],
      ["issued by Infisical", { source: CertificateSource.Issued }],
      ["imported into Infisical", { source: CertificateSource.Imported }],
      ["revoked in Infisical", { status: CertStatus.REVOKED, revokedAt: new Date("2026-01-01") }]
    ])("is linked to its ACM entry and resources, and not changed, when it was %s", async (_origin, overrides) => {
      const before = storedCertificate(overrides);
      const { rows, upserts, announced, message, run } = await scanDenied(denied("a", { inUseBy: [ALB] }), [before]);

      expect(upserts().map(({ locationDetails }) => locationDetails.arn)).toEqual([certArn("a"), ALB]);
      upserts().forEach((upsert) =>
        expect(upsert).toMatchObject({
          certificateIds: ["cert-stored"],
          refreshOnly: false,
          replaceCertificateLinks: true
        })
      );
      expect([...run.certificateIds]).toEqual(["cert-stored"]);
      expect([...run.removedInstallationIds]).toEqual(["stale-row"]);
      expect(rows).toEqual([before]);
      expect(announced()).toEqual(SILENT);
      expect(message).toBe(`AWS Certificate Manager in us-east-1 (prod-aws): ${DENIAL}`);
    });

    test.each<[string, Partial<TCertificateRow>[], TAcmCertificateIdentity | null]>([
      ["nobody knows it", [], IDENTITY],
      ["AWS gives no identity", [{}], null],
      ["the inventory only holds the certificate it replaced", [{}], REPLACED_IDENTITY]
    ])("is noted, and neither created nor linked, when %s", async (_state, overrides, identity) => {
      const stored = overrides.map((override) => storedCertificate(override));
      const { rows, upserts, message, run } = await scanDenied(denied("a", { identity, inUseBy: [ALB] }), stored);

      expect(upserts()).toHaveLength(2);
      upserts().forEach((upsert) =>
        expect(upsert).toMatchObject({ certificateIds: [], refreshOnly: true, replaceCertificateLinks: false })
      );
      expect(rows).toEqual(stored);
      expect(run.certificateIds.size).toBe(0);
      expect([...run.removedInstallationIds]).toEqual(["stale-row"]);
      expect(message).toContain(DENIAL);
    });

    test("is looked up together with the others, not one query each", async () => {
      const serialOf = (i: number) => (0x100000 + i).toString(16);
      const count = 1200;
      const { scan, upserts, certificateDAL } = setup({
        stored: Array.from({ length: count }, (_, i) =>
          storedCertificate({ id: `cert-${i}`, serialNumber: serialOf(i), fingerprintSha256: `${i}` })
        )
      });

      await scan(
        Array.from({ length: count }, (_, i) =>
          denied(`${i}`, { identity: { ...IDENTITY, serialNumber: serialOf(i) } })
        )
      );

      expect(upserts().map(({ certificateIds }) => certificateIds)).toEqual(
        Array.from({ length: count }, (_, i) => [`cert-${i}`])
      );
      expect(certificateDAL.find.mock.calls.length).toBeLessThanOrEqual(3);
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
