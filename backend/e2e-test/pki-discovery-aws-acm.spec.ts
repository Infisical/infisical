import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID, webcrypto } from "node:crypto";

import * as x509 from "@peculiar/x509";
import { Knex } from "knex";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { TableName } from "@app/db/schemas";
import { AppConnectionProvider, AWSRegion } from "@app/domains/platform/app-connections/ce/module";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { pkiCertificateInstallationCertDALFactory } from "@app/ee/services/pki-discovery/pki-certificate-installation-cert-dal";
import { pkiCertificateInstallationDALFactory } from "@app/ee/services/pki-discovery/pki-certificate-installation-dal";
import {
  ACM_READER,
  TAcmAccountSession,
  TAcmCertificate,
  TAcmPairCompleteness,
  TAcmPairSnapshot,
  TAcmReader,
  TAcmRevocation
} from "@app/ee/services/pki-discovery/pki-discovery-aws-acm-reader";
import { AWS_ACM_SCAN } from "@app/ee/services/pki-discovery/pki-discovery-aws-acm-scan-fns";
import { pkiDiscoveryConfigDALFactory } from "@app/ee/services/pki-discovery/pki-discovery-config-dal";
import {
  executeHostScan,
  THostScanDefinition,
  THostScanDeps
} from "@app/ee/services/pki-discovery/pki-discovery-host-scan-fns";
import { pkiDiscoveryInstallationDALFactory } from "@app/ee/services/pki-discovery/pki-discovery-installation-dal";
import { pkiDiscoveryScanHistoryDALFactory } from "@app/ee/services/pki-discovery/pki-discovery-scan-history-dal";
import {
  PkiDiscoveryScanStatus,
  PkiDiscoveryType,
  TAwsAcmTargetConfig
} from "@app/ee/services/pki-discovery/pki-discovery-types";
import { initLogger } from "@app/lib/logger";
import { certificateBodyDALFactory } from "@app/services/certificate/certificate-body-dal";
import { certificateDALFactory } from "@app/services/certificate/certificate-dal";
import { CertStatus, CrlReason } from "@app/services/certificate/certificate-types";
import { projectDALFactory } from "@app/services/project/project-dal";

import { createIsolatedOrgAndProject } from "./testUtils/fixtures";
import { waitUntilBlockedBy } from "./testUtils/poll";

declare const testDb: Knex;

const ACCOUNT_A = "111122223333";
const ACCOUNT_B = "444455556666";

const certArn = (account: string, region: AWSRegion, id: string) =>
  `arn:aws:acm:${region}:${account}:certificate/${id}`;
const albArn = (account: string, region: AWSRegion, name: string) =>
  `arn:aws:elasticloadbalancing:${region}:${account}:loadbalancer/app/${name}/50dc6c495c0c9188`;

const makePem = async (commonName: string) => {
  const keys = (await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify"
  ])) as CryptoKeyPair;
  const certificate = await x509.X509CertificateGenerator.createSelfSigned(
    {
      serialNumber: randomUUID().replace(/-/g, "").slice(0, 16),
      name: `CN=${commonName}`,
      notBefore: new Date(Date.now() - 86_400_000),
      notAfter: new Date(Date.now() + 90 * 86_400_000),
      keys,
      signingAlgorithm: { name: "ECDSA", hash: "SHA-256" }
    },
    webcrypto as Crypto
  );
  return certificate.toString("pem");
};

let PEM_A = "";
let PEM_B = "";
let PEM_C = "";
beforeAll(async () => {
  // The spec calls the scan directly, outside the server's module graph, so its logger needs its own init.
  initLogger();
  [PEM_A, PEM_B, PEM_C] = await Promise.all([
    makePem("a.example.com"),
    makePem("b.example.com"),
    makePem("c.example.com")
  ]);
});

const acmCert = (
  arn: string,
  pem: string,
  inUseBy: string[] = [],
  revocation: TAcmRevocation | null = null
): TAcmCertificate => ({
  arn,
  domainName: null,
  inUseBy,
  identity: null,
  revocation,
  pem,
  chainPem: null
});

type TPairRead = { certificates: TAcmCertificate[]; completeness?: TAcmPairCompleteness };

// Stubs the reader at its boundary (no AWS SDK or STS): each connection maps to an account, and each (connection,
// region) read returns what the test set. `beforeReturn` runs inside the read, so a test can change the job between
// the read and the write.
const fakeReader = (
  accountByConnection: Record<string, string>,
  reads: (connectionId: string, region: AWSRegion) => TPairRead,
  beforeReturn?: (connectionId: string, region: AWSRegion) => Promise<void>
): TAcmReader => ({
  openAcmAccountSession: (async ({ connection }: { connection: { id: string } }) =>
    ({
      connectionId: connection.id,
      accountId: accountByConnection[connection.id],
      createClient: () => {
        throw new Error("The ACM reader is stubbed");
      },
      renew: async () => {},
      areCredentialsRejected: async () => false
    }) satisfies TAcmAccountSession) as unknown as TAcmReader["openAcmAccountSession"],
  readAcmPair: (async (session: TAcmAccountSession, region: AWSRegion): Promise<TAcmPairSnapshot> => {
    const { certificates, completeness = { kind: "complete" } } = reads(session.connectionId, region);
    await beforeReturn?.(session.connectionId, region);
    return {
      accountId: session.accountId,
      region,
      connectionId: session.connectionId,
      certificates,
      completeness,
      notes: []
    };
  }) as TAcmReader["readAcmPair"]
});

// A test can run one scan inside another's read with a different reader, so each scan carries its own reader in
// async context and the shared ACM_READER stubs look it up per call.
const scanReader = new AsyncLocalStorage<TAcmReader>();

const currentReader = (): TAcmReader => {
  const reader = scanReader.getStore();
  if (!reader) throw new Error("ACM read outside a scan built with definitionWith");
  return reader;
};

const stubAcmReader = () => {
  vi.spyOn(ACM_READER, "openAcmAccountSession").mockImplementation((...args) =>
    currentReader().openAcmAccountSession(...args)
  );
  vi.spyOn(ACM_READER, "readAcmPair").mockImplementation((...args) => currentReader().readAcmPair(...args));
};

const definitionWith = (reader: TAcmReader): THostScanDefinition<TAwsAcmTargetConfig> => ({
  ...AWS_ACM_SCAN,
  scanConnection: (...args) => scanReader.run(reader, () => AWS_ACM_SCAN.scanConnection(...args))
});

const pkiCertificateInstallationDAL = pkiCertificateInstallationDALFactory(testDb);
const pkiDiscoveryConfigDAL = pkiDiscoveryConfigDALFactory(testDb);

type TAuditCall = { projectId?: string; event: { type: EventType; metadata: Record<string, unknown> } };

const buildDeps = (orgId: string, connectionIds: string[]) => {
  const audits: TAuditCall[] = [];
  const connectionRow = (id: string) => ({
    id,
    orgId,
    app: AppConnectionProvider.AWS,
    name: `aws-${id.slice(0, 8)}`,
    credentials: {}
  });
  const deps = {
    pkiDiscoveryConfigDAL,
    pkiDiscoveryScanHistoryDAL: pkiDiscoveryScanHistoryDALFactory(testDb),
    pkiCertificateInstallationDAL,
    pkiDiscoveryInstallationDAL: pkiDiscoveryInstallationDALFactory(testDb),
    pkiCertificateInstallationCertDAL: pkiCertificateInstallationCertDALFactory(testDb),
    certificateDAL: certificateDALFactory(testDb),
    certificateBodyDAL: certificateBodyDALFactory(testDb),
    projectDAL: projectDALFactory(testDb),
    kmsDataKeyService: { getProjectCertificateKmsKeyId: async () => "test-kms-key" },
    kmsKeyService: {
      encryptWithKmsKey:
        async () =>
        async ({ plainText }: { plainText: Buffer }) => ({ cipherTextBlob: plainText })
    },
    connectionAccessService: {
      findByIds: async (ids: string[]) => ids.filter((id) => connectionIds.includes(id)).map(connectionRow),
      findById: async (id: string) => (connectionIds.includes(id) ? connectionRow(id) : undefined),
      reveal: async (id: string) => (connectionIds.includes(id) ? connectionRow(id) : undefined),
      tryClaimJobSlot: async () => true,
      releaseJobSlot: async () => {},
      saveRefreshedCredentials: async () => {}
    },
    instanceConfigService: {},
    gatewayConnectionService: {},
    gatewayReadService: {},
    gatewayRoutingService: {},
    telemetryService: { sendPostHogEvents: async () => {} },
    auditLogService: {
      createAuditLog: async (call: TAuditCall) => {
        audits.push(call);
      }
    },
    certificateAlertEventEmitter: { notify: async () => {} },
    pkiAlertV2Queue: { queueCertificateEvent: async () => {} }
  } as unknown as THostScanDeps;
  return { deps, audits };
};

const createJob = async (projectId: string, targetConfig: TAwsAcmTargetConfig) => {
  const [row] = await testDb(TableName.PkiDiscoveryConfig)
    .insert({
      projectId,
      name: `acm-${randomUUID().slice(0, 8)}`,
      discoveryType: PkiDiscoveryType.AwsAcm,
      targetConfig: JSON.stringify(targetConfig),
      isAutoScanEnabled: false,
      isActive: true
    })
    .returning("id");
  return (row as { id: string }).id;
};

type TInstallationRow = { id: string; name: string | null; arn: string; accountId: string; region: string };

// Sorted in JS so the order matches the expected arrays' .sort(), whatever the database collation.
const findInstallations = async (projectId: string): Promise<TInstallationRow[]> => {
  const rows: TInstallationRow[] = await testDb(TableName.PkiCertificateInstallation)
    .where({ projectId })
    .select(
      "id",
      "name",
      testDb.raw(`"locationDetails"->>'arn' as "arn"`),
      testDb.raw(`"locationDetails"->>'accountId' as "accountId"`),
      testDb.raw(`"locationDetails"->>'region' as "region"`)
    );
  return rows.sort((left, right) => (left.arn < right.arn ? -1 : 1));
};

const installationByArn = async (projectId: string, arn: string) =>
  (await findInstallations(projectId)).find((row) => row.arn === arn);

const linkedCertificateIds = async (installationId: string) =>
  (await testDb(TableName.PkiCertificateInstallationCert).where({ installationId }).select("certificateId")).map(
    (row: { certificateId: string }) => row.certificateId
  );

const findCertificates = async (projectId: string) =>
  testDb(TableName.Certificate)
    .where({ projectId })
    .select("id", "commonName", "status", "deletedAt")
    .orderBy("id") as unknown as Promise<{ id: string; commonName: string; status: string; deletedAt: Date | null }[]>;

const certificateIdByCommonName = async (projectId: string, commonName: string) => {
  const row = (await findCertificates(projectId)).find((certificate) => certificate.commonName === commonName);
  expect(row, `certificate ${commonName}`).toBeDefined();
  return row!.id;
};

const latestScan = async (discoveryConfigId: string) => {
  const scan = await testDb(TableName.PkiDiscoveryScanHistory)
    .where({ discoveryConfigId })
    .orderBy("startedAt", "desc")
    .first();
  if (!scan) throw new Error(`No scan run recorded for job ${discoveryConfigId}`);
  return scan;
};

// Runs one scan as the queue's worker does, once it has loaded the job.
const runScan = async (jobId: string, definition: THostScanDefinition<TAwsAcmTargetConfig>, deps: THostScanDeps) =>
  executeHostScan(await pkiDiscoveryConfigDAL.findById(jobId), definition, deps, randomUUID());

describe("AWS Certificate Manager discovery writes (postgres)", { timeout: 60_000 }, () => {
  let ctx: { orgId: string; projectId: string; cleanup: () => Promise<void> };
  let connectionA: string;
  let connectionB: string;

  beforeEach(async () => {
    ctx = await createIsolatedOrgAndProject("acm-discovery");
    connectionA = randomUUID();
    connectionB = randomUUID();
    stubAcmReader();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await ctx.cleanup();
  });

  test("same body in two regions and two accounts is one certificate with a store row per ARN", async () => {
    const { deps } = buildDeps(ctx.orgId, [connectionA, connectionB]);
    const regions = [AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1];
    const accounts = { [connectionA]: ACCOUNT_A, [connectionB]: ACCOUNT_B };
    const jobId = await createJob(ctx.projectId, { connectionIds: [connectionA, connectionB], regions });

    await runScan(
      jobId,
      definitionWith(
        fakeReader(accounts, (connectionId, region) => ({
          certificates: [acmCert(certArn(accounts[connectionId], region, "same-body"), PEM_A)]
        }))
      ),
      deps
    );

    const certificates = await findCertificates(ctx.projectId);
    expect(certificates).toHaveLength(1);
    const installations = await findInstallations(ctx.projectId);
    expect(installations.map(({ accountId, region }) => `${accountId}/${region}`).sort()).toEqual(
      [
        `${ACCOUNT_A}/${AWSRegion.EU_WEST_1}`,
        `${ACCOUNT_A}/${AWSRegion.US_EAST_1}`,
        `${ACCOUNT_B}/${AWSRegion.EU_WEST_1}`,
        `${ACCOUNT_B}/${AWSRegion.US_EAST_1}`
      ].sort()
    );
    for (const installation of installations) {
      // eslint-disable-next-line no-await-in-loop
      expect(await linkedCertificateIds(installation.id)).toEqual([certificates[0].id]);
    }

    const scan = await latestScan(jobId);
    expect(scan.status).toBe(PkiDiscoveryScanStatus.Completed);
    expect(scan.targetsScannedCount).toBe(4);
    expect(scan.certificatesFoundCount).toBe(1);
    expect(scan.installationsFoundCount).toBe(4);
  });

  test("two connections to one account write the same rows, without duplicates", async () => {
    const { deps } = buildDeps(ctx.orgId, [connectionA, connectionB]);
    const region = AWSRegion.US_EAST_1;
    const alb = albArn(ACCOUNT_A, region, "web");
    const read = (): TPairRead => ({
      certificates: [
        acmCert(certArn(ACCOUNT_A, region, "a"), PEM_A, [alb]),
        acmCert(certArn(ACCOUNT_A, region, "b"), PEM_B, [alb])
      ]
    });
    const jobId = await createJob(ctx.projectId, { connectionIds: [connectionA, connectionB], regions: [region] });
    const reader = fakeReader({ [connectionA]: ACCOUNT_A, [connectionB]: ACCOUNT_A }, read);

    await runScan(jobId, definitionWith(reader), deps);
    const afterFirst = await findInstallations(ctx.projectId);
    await runScan(jobId, definitionWith(reader), deps);
    const afterSecond = await findInstallations(ctx.projectId);

    expect(afterFirst.map(({ arn }) => arn)).toEqual(
      [certArn(ACCOUNT_A, region, "a"), certArn(ACCOUNT_A, region, "b"), alb].sort()
    );
    expect(afterSecond.map(({ id }) => id)).toEqual(afterFirst.map(({ id }) => id));
    expect(await findCertificates(ctx.projectId)).toHaveLength(2);
    const albRow = afterSecond.find(({ arn }) => arn === alb)!;
    expect((await linkedCertificateIds(albRow.id)).sort()).toEqual(
      [
        await certificateIdByCommonName(ctx.projectId, "a.example.com"),
        await certificateIdByCommonName(ctx.projectId, "b.example.com")
      ].sort()
    );
    expect(await testDb(TableName.PkiDiscoveryInstallation).where({ discoveryId: jobId })).toHaveLength(3);
    const scan = await latestScan(jobId);
    expect(scan.installationsRemovedCount).toBe(0);
  });

  test("an ALB switched from certificate A to B is linked to B only once read whole; A stays in inventory", async () => {
    const { deps } = buildDeps(ctx.orgId, [connectionA]);
    const region = AWSRegion.US_EAST_1;
    const alb = albArn(ACCOUNT_A, region, "web");
    const arnA = certArn(ACCOUNT_A, region, "a");
    const arnB = certArn(ACCOUNT_A, region, "b");
    const jobId = await createJob(ctx.projectId, { connectionIds: [connectionA], regions: [region] });
    let pairRead: TPairRead = { certificates: [acmCert(arnA, PEM_A, [alb]), acmCert(arnB, PEM_B)] };
    const reader = fakeReader({ [connectionA]: ACCOUNT_A }, () => pairRead);

    await runScan(jobId, definitionWith(reader), deps);
    const certificateA = await certificateIdByCommonName(ctx.projectId, "a.example.com");
    const certificateB = await certificateIdByCommonName(ctx.projectId, "b.example.com");
    const albRow = (await installationByArn(ctx.projectId, alb))!;
    expect(await linkedCertificateIds(albRow.id)).toEqual([certificateA]);

    // A partial read only adds links, so A stays linked until a whole read shows the switch.
    pairRead = {
      certificates: [acmCert(arnA, PEM_A), acmCert(arnB, PEM_B, [alb])],
      completeness: { kind: "partial", reason: "Some certificates could not be described." }
    };
    await runScan(jobId, definitionWith(reader), deps);
    expect((await linkedCertificateIds(albRow.id)).sort()).toEqual([certificateA, certificateB].sort());

    pairRead = { certificates: [acmCert(arnA, PEM_A), acmCert(arnB, PEM_B, [alb])] };
    await runScan(jobId, definitionWith(reader), deps);

    expect((await installationByArn(ctx.projectId, alb))!.id).toBe(albRow.id);
    expect(await linkedCertificateIds(albRow.id)).toEqual([certificateB]);
    const certificates = await findCertificates(ctx.projectId);
    expect(certificates.map(({ id }) => id).sort()).toEqual([certificateA, certificateB].sort());
    expect(await installationByArn(ctx.projectId, arnA)).toBeDefined();
  });

  test("an ALB and an ACM certificate gone from a whole read are removed, audited and counted; certificates stay", async () => {
    const { deps, audits } = buildDeps(ctx.orgId, [connectionA]);
    const region = AWSRegion.US_EAST_1;
    const alb = albArn(ACCOUNT_A, region, "web");
    const otherRegionAlb = albArn(ACCOUNT_A, AWSRegion.EU_WEST_1, "eu");
    const arnA = certArn(ACCOUNT_A, region, "a");
    const arnC = certArn(ACCOUNT_A, region, "c");
    const arnEu = certArn(ACCOUNT_A, AWSRegion.EU_WEST_1, "eu");
    const jobId = await createJob(ctx.projectId, {
      connectionIds: [connectionA],
      regions: [region, AWSRegion.EU_WEST_1]
    });
    let reads: Partial<Record<AWSRegion, TPairRead>> = {
      [region]: { certificates: [acmCert(arnA, PEM_A, [alb]), acmCert(arnC, PEM_C)] },
      [AWSRegion.EU_WEST_1]: { certificates: [acmCert(arnEu, PEM_B, [otherRegionAlb])] }
    };
    const reader = fakeReader({ [connectionA]: ACCOUNT_A }, (_connectionId, pairRegion) => reads[pairRegion]!);

    await runScan(jobId, definitionWith(reader), deps);
    const albRow = (await installationByArn(ctx.projectId, alb))!;
    const storeRowC = (await installationByArn(ctx.projectId, arnC))!;
    const certificatesBefore = await findCertificates(ctx.projectId);
    expect(certificatesBefore).toHaveLength(3);

    // us-east-1 is read whole without the ALB and certificate C; eu-west-1 fails, so its rows can't be judged gone.
    reads = {
      [region]: { certificates: [acmCert(arnA, PEM_A)] },
      [AWSRegion.EU_WEST_1]: { certificates: [], completeness: { kind: "failed", reason: "AWS limited requests." } }
    };
    await runScan(jobId, definitionWith(reader), deps);

    expect((await findInstallations(ctx.projectId)).map(({ arn }) => arn)).toEqual(
      [arnA, arnEu, otherRegionAlb].sort()
    );
    const scan = await latestScan(jobId);
    expect(scan.status).toBe(PkiDiscoveryScanStatus.Completed);
    expect(scan.installationsRemovedCount).toBe(2);
    const removals = audits.filter(({ event }) => event.type === EventType.DELETE_PKI_INSTALLATION);
    expect(removals.map(({ event }) => event.metadata.installationId).sort()).toEqual([albRow.id, storeRowC.id].sort());
    removals.forEach(({ projectId, event }) => {
      expect(projectId).toBe(ctx.projectId);
      expect(event.metadata.discoveryJobId).toBe(jobId);
      expect(event.metadata.name).toEqual(expect.any(String));
    });
    const certificatesAfter = await findCertificates(ctx.projectId);
    expect(certificatesAfter).toEqual(certificatesBefore);
  });

  test("a discovered certificate later revoked in ACM becomes Revoked, and stays so once deleted from ACM", async () => {
    const { deps, audits } = buildDeps(ctx.orgId, [connectionA]);
    const region = AWSRegion.US_EAST_1;
    const alb = albArn(ACCOUNT_A, region, "web");
    const arnA = certArn(ACCOUNT_A, region, "a");
    const arnB = certArn(ACCOUNT_A, region, "b");
    const jobId = await createJob(ctx.projectId, { connectionIds: [connectionA], regions: [region] });
    let pairRead: TPairRead = { certificates: [acmCert(arnA, PEM_A, [alb]), acmCert(arnB, PEM_B)] };
    const reader = fakeReader({ [connectionA]: ACCOUNT_A }, () => pairRead);

    await runScan(jobId, definitionWith(reader), deps);
    const certificateA = await certificateIdByCommonName(ctx.projectId, "a.example.com");
    const revokedAt = new Date("2026-12-01T10:00:00Z");

    pairRead = {
      certificates: [
        acmCert(arnA, PEM_A, [], { revokedAt, reason: CrlReason.SUPERSEDED, bodyWithheld: false }),
        acmCert(arnB, PEM_B)
      ]
    };
    // Two jobs reading the same revocation at once record it once.
    const otherJobId = await createJob(ctx.projectId, { connectionIds: [connectionA], regions: [region] });
    await Promise.all([jobId, otherJobId].map((id) => runScan(id, definitionWith(reader), deps)));

    expect((await findInstallations(ctx.projectId)).map(({ arn }) => arn)).toEqual([arnA, arnB].sort());
    const revoked = await testDb(TableName.Certificate).where({ id: certificateA }).first();
    expect(revoked).toMatchObject({ status: CertStatus.REVOKED, revokedAt, deletedAt: null });
    expect(
      audits.filter(({ event }) => event.type === EventType.REVOKE_CERT).map(({ event }) => event.metadata.certId)
    ).toEqual([certificateA]);

    pairRead = { certificates: [acmCert(arnB, PEM_B)] };
    await runScan(jobId, definitionWith(reader), deps);

    expect((await findInstallations(ctx.projectId)).map(({ arn }) => arn)).toEqual([arnB]);
    const afterDeletion = await testDb(TableName.Certificate).where({ id: certificateA }).first();
    expect(afterDeletion).toEqual(revoked);
  });

  // The scheduler starts a second scan of a job whose scan looks lost, and the first can turn out to be alive.
  test.each([
    ["another job", false],
    ["the same job", true]
  ])("a row a later scan of %s saw is not removed by an earlier scan that finishes after it", async (_, sameJob) => {
    const { deps } = buildDeps(ctx.orgId, [connectionA]);
    const region = AWSRegion.US_EAST_1;
    const arnA = certArn(ACCOUNT_A, region, "a");
    const seenOnlyEarlier = albArn(ACCOUNT_A, region, "retired");
    const seenLater = albArn(ACCOUNT_A, region, "new");
    const target = { connectionIds: [connectionA], regions: [region] };
    const olderJob = await createJob(ctx.projectId, target);
    const newerJob = sameJob ? olderJob : await createJob(ctx.projectId, target);
    const accounts = { [connectionA]: ACCOUNT_A };

    await runScan(
      olderJob,
      definitionWith(fakeReader(accounts, () => ({ certificates: [acmCert(arnA, PEM_A, [seenOnlyEarlier])] }))),
      deps
    );

    // The newer job's scan starts and finishes while the older job's scan is reading. Its read is partial, so it
    // removes nothing itself, but it sees a new ALB the older read doesn't know about.
    const newerScan = definitionWith(
      fakeReader(accounts, () => ({
        certificates: [acmCert(arnA, PEM_A, [seenLater])],
        completeness: { kind: "partial", reason: "Some certificates could not be described." }
      }))
    );
    await runScan(
      olderJob,
      definitionWith(
        fakeReader(
          accounts,
          () => ({ certificates: [acmCert(arnA, PEM_A)] }),
          async () => {
            await runScan(newerJob, newerScan, deps);
          }
        )
      ),
      deps
    );

    const arns = (await findInstallations(ctx.projectId)).map(({ arn }) => arn);
    expect(arns).toContain(seenLater);
    expect(arns).not.toContain(seenOnlyEarlier);
    expect(arns).toHaveLength(2);
    const runs = await testDb(TableName.PkiDiscoveryScanHistory).where({ discoveryConfigId: olderJob });
    expect(runs.every(({ status }) => status === PkiDiscoveryScanStatus.Completed)).toBe(true);
    expect(runs.reduce((total, { installationsRemovedCount }) => total + installationsRemovedCount, 0)).toBe(1);
  });

  describe("job changed mid-scan", () => {
    const region = AWSRegion.US_EAST_1;
    const alb = () => albArn(ACCOUNT_A, region, "web");
    const arnA = () => certArn(ACCOUNT_A, region, "a");
    const arnB = () => certArn(ACCOUNT_A, region, "b");

    const seedFirstScan = async (deps: THostScanDeps, jobId: string) => {
      await runScan(
        jobId,
        definitionWith(
          fakeReader({ [connectionA]: ACCOUNT_A }, () => ({ certificates: [acmCert(arnA(), PEM_A, [alb()])] }))
        ),
        deps
      );
      return findInstallations(ctx.projectId);
    };

    // The second read drops the ALB and certificate A and adds certificate B, so a scan that wrote and removed
    // would import B and delete both earlier rows.
    const secondRead = (): TPairRead => ({ certificates: [acmCert(arnB(), PEM_B)] });

    test.each([
      { change: "paused", update: { isActive: false } },
      {
        change: "edited to drop the region",
        update: (connectionId: string) => ({
          targetConfig: JSON.stringify({ connectionIds: [connectionId], regions: [AWSRegion.EU_WEST_1] })
        })
      }
    ])(
      "$change while removal waits on the job's lock: the removal re-reads the job and deletes nothing",
      async ({ update }) => {
        const { deps, audits } = buildDeps(ctx.orgId, [connectionA]);
        const jobId = await createJob(ctx.projectId, { connectionIds: [connectionA], regions: [region] });
        const seeded = await seedFirstScan(deps, jobId);
        expect(seeded).toHaveLength(2);

        // The edit is written before the scan writes but commits only once the removal batch is waiting on the
        // job's row, so the writes see the old job and only the FOR SHARE re-read can see the new one.
        let editCommitted: Promise<void> = Promise.resolve();
        const reader = fakeReader({ [connectionA]: ACCOUNT_A }, secondRead, async () => {
          const edit = await testDb.transaction();
          await edit(TableName.PkiDiscoveryConfig)
            .where({ id: jobId })
            .update(typeof update === "function" ? update(connectionA) : update);
          const { rows } = await edit.raw("select pg_backend_pid() as pid");
          editCommitted = waitUntilBlockedBy(rows[0].pid as number).then(
            async () => {
              await edit.commit();
            },
            async (error: unknown) => {
              await edit.commit();
              throw error;
            }
          );
        });

        await runScan(jobId, definitionWith(reader), deps);
        await editCommitted;

        const arns = (await findInstallations(ctx.projectId)).map(({ arn }) => arn);
        expect(arns).toEqual(expect.arrayContaining([alb(), arnA()]));
        expect(arns).toContain(arnB());
        const scan = await latestScan(jobId);
        expect(scan.installationsRemovedCount).toBe(0);
        expect(audits.filter(({ event }) => event.type === EventType.DELETE_PKI_INSTALLATION)).toHaveLength(0);
      }
    );

    test("paused before the scan writes: writes and removal skipped, and the scan fails without a new 24-hour wait", async () => {
      const { deps, audits } = buildDeps(ctx.orgId, [connectionA]);
      const jobId = await createJob(ctx.projectId, { connectionIds: [connectionA], regions: [region] });
      const seeded = await seedFirstScan(deps, jobId);
      const scanTimes = async () => (await pkiDiscoveryConfigDAL.findScanTimes([jobId], testDb)).get(jobId);
      const before = await scanTimes();
      expect(before?.lastFullScanAt).toBeInstanceOf(Date);

      await runScan(
        jobId,
        definitionWith(
          fakeReader({ [connectionA]: ACCOUNT_A }, secondRead, async () => {
            await testDb(TableName.PkiDiscoveryConfig).where({ id: jobId }).update({ isActive: false });
          })
        ),
        deps
      );

      expect(await findInstallations(ctx.projectId)).toEqual(seeded);
      expect(await findCertificates(ctx.projectId)).toHaveLength(1);
      const scan = await latestScan(jobId);
      expect(scan.status).toBe(PkiDiscoveryScanStatus.Failed);
      expect(scan.installationsRemovedCount).toBe(0);
      expect(scan.errorMessage).toContain("The job changed while AWS Certificate Manager was being read");
      expect(await scanTimes()).toEqual(before);
      expect(audits).toHaveLength(0);
    });

    test("deleted mid-scan: nothing written or removed and the scan run is discarded", async () => {
      const { deps, audits } = buildDeps(ctx.orgId, [connectionA]);
      const jobId = await createJob(ctx.projectId, { connectionIds: [connectionA], regions: [region] });
      const seeded = await seedFirstScan(deps, jobId);

      await runScan(
        jobId,
        definitionWith(
          fakeReader({ [connectionA]: ACCOUNT_A }, secondRead, async () => {
            await testDb(TableName.PkiDiscoveryConfig).where({ id: jobId }).delete();
          })
        ),
        deps
      );

      expect(await findInstallations(ctx.projectId)).toEqual(seeded);
      expect(await findCertificates(ctx.projectId)).toHaveLength(1);
      expect(await testDb(TableName.PkiDiscoveryScanHistory).where({ discoveryConfigId: jobId })).toHaveLength(0);
      expect(audits).toHaveLength(0);
    });
  });
});
