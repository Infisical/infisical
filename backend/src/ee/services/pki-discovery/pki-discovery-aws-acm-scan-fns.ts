import * as x509 from "@peculiar/x509";
import pLimit from "p-limit";

import { TPkiDiscoveryConfigs } from "@app/db/schemas";
import { AppConnectionProvider, AWSRegion, TAwsConnection } from "@app/domains/platform/app-connections/ce/module";
import { splitPemChain } from "@app/lib/certificates/x509-fns";
import { BadRequestError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";

import {
  ACM_READER,
  isCompleteAcmPair,
  parseArn,
  TAcmPairSnapshot,
  TAcmReader,
  TCompleteAcmPairSnapshot
} from "./pki-discovery-aws-acm-reader";
import { computeLocationFingerprint } from "./pki-discovery-fns";
import {
  importCertificateChains,
  removeStaleInstallations,
  TAppConnectionRow,
  THostScanDefinition,
  THostScanDeps,
  THostScanOutcome,
  THostScanRun,
  toHostScanErrorMessage,
  upsertInstallationWithLinks,
  withConnectionScanSlot
} from "./pki-discovery-host-scan-fns";
import { DB_SHORT_VARCHAR_LIMIT, TPkiDiscoveryScannedTarget, truncateString } from "./pki-discovery-scan-run-fns";
import { AwsAcmTargetConfigSchema } from "./pki-discovery-schemas";
import {
  PkiCloudLocationKind,
  PkiDiscoveryType,
  PkiInstallationLocationType,
  PkiInstallationType,
  TAwsAcmTargetConfig,
  TPkiInstallationLocationDetails
} from "./pki-discovery-types";

// A connection holds one snapshot per region in flight, so at most connections x regions snapshots are in memory.
const ACM_CONNECTION_CONCURRENCY = 4;
export const ACM_REGION_CONCURRENCY = 3;
const CLOUDFRONT_SERVICE = "cloudfront";

type TAcmRun = THostScanRun<TAwsAcmTargetConfig>;
type TDiscoveryJobScope = Pick<TPkiDiscoveryConfigs, "isActive" | "targetConfig"> | undefined;

// A region's results are written only while the job is active and still scans that connection in that region.
export const acmPairStillScanned = (job: TDiscoveryJobScope, connectionId: string, region: AWSRegion) => {
  if (!job?.isActive) return false;
  const target = AwsAcmTargetConfigSchema.safeParse(job.targetConfig);
  return target.success && target.data.connectionIds.includes(connectionId) && target.data.regions.includes(region);
};

export const widensAwsAcmRegions = (previous: TAwsAcmTargetConfig, next: TAwsAcmTargetConfig) =>
  next.regions.some((region) => !previous.regions.includes(region));

export const installationTypeForArn = (arn: string): PkiInstallationType => {
  const service = parseArn(arn)?.service;
  if (service === "elasticloadbalancing") return PkiInstallationType.LoadBalancer;
  if (service === CLOUDFRONT_SERVICE) return PkiInstallationType.Cdn;
  return PkiInstallationType.Unknown;
};

// CloudFront ARNs carry no region, and CloudFront only serves certificates from us-east-1.
const identityRegion = (arn: string, region: AWSRegion) =>
  parseArn(arn)?.service === CLOUDFRONT_SERVICE ? AWSRegion.US_EAST_1 : region;

// Identity is the account, region and ARN. The connection is left out, so two connections to one account write the
// same rows.
export const computeAwsAcmFingerprint = (accountId: string, region: AWSRegion, arn: string) =>
  computeLocationFingerprint(PkiInstallationLocationType.Cloud, {
    hostIdentifier: `aws:${accountId}:${identityRegion(arn, region)}`,
    filePath: arn
  });

type TAcmInstallationPlan = {
  arn: string;
  fingerprint: string;
  locationDetails: TPkiInstallationLocationDetails;
  name: string | null;
  installationType: PkiInstallationType;
  certificateIds: string[];
  refreshOnly: boolean;
  replaceCertificateLinks: boolean;
};

const buildPlan = (
  snapshot: TAcmPairSnapshot,
  arn: string,
  kind: PkiCloudLocationKind,
  linkedCertificateIds: (string | null)[]
): TAcmInstallationPlan => {
  const parsed = parseArn(arn);
  const region = identityRegion(arn, snapshot.region);
  const certificateIds = [...new Set(linkedCertificateIds.filter((id): id is string => Boolean(id)))];
  const everyLinkImported = linkedCertificateIds.every(Boolean);
  return {
    arn,
    fingerprint: computeAwsAcmFingerprint(snapshot.accountId, snapshot.region, arn),
    locationDetails: {
      kind,
      accountId: snapshot.accountId,
      region,
      arn,
      awsService: parsed?.service || "unknown"
    },
    // The region leads so a truncated name in the list still shows it.
    name: truncateString(`${region}:${parsed?.resource || arn} (${snapshot.accountId})`, DB_SHORT_VARCHAR_LIMIT),
    installationType:
      kind === PkiCloudLocationKind.AwsAcmCertificate ? PkiInstallationType.Unknown : installationTypeForArn(arn),
    certificateIds,
    // A location with nothing imported is only refreshed, never created.
    refreshOnly: certificateIds.length === 0,
    // Links are replaced only from a whole read where every certificate the location serves imported.
    replaceCertificateLinks: isCompleteAcmPair(snapshot) && everyLinkImported && certificateIds.length > 0
  };
};

// One row per ACM certificate, and one per resource in any certificate's InUseBy, linked to every certificate it
// serves (SNI).
export const planAcmInstallations = (
  snapshot: TAcmPairSnapshot,
  certificateIdByArn: Map<string, string | null>
): TAcmInstallationPlan[] => {
  const certificatesByResource = new Map<string, string[]>();
  snapshot.certificates.forEach((certificate) =>
    new Set(certificate.inUseBy).forEach((resourceArn) =>
      certificatesByResource.set(resourceArn, [...(certificatesByResource.get(resourceArn) ?? []), certificate.arn])
    )
  );
  return [
    ...snapshot.certificates.map((certificate) =>
      buildPlan(snapshot, certificate.arn, PkiCloudLocationKind.AwsAcmCertificate, [
        certificateIdByArn.get(certificate.arn) ?? null
      ])
    ),
    ...[...certificatesByResource.entries()].map(([resourceArn, certificateArns]) =>
      buildPlan(
        snapshot,
        resourceArn,
        PkiCloudLocationKind.AwsResource,
        certificateArns.map((arn) => certificateIdByArn.get(arn) ?? null)
      )
    )
  ];
};

// Takes only a complete snapshot: a partial or failed read never decides what is gone.
export const selectAcmInstallationsToRemove = (
  snapshot: TCompleteAcmPairSnapshot,
  existing: { id: string; arn: string | null }[]
): string[] => {
  const present = new Set(snapshot.certificates.flatMap((certificate) => [certificate.arn, ...certificate.inUseBy]));
  return existing.filter(({ arn }) => arn !== null && !present.has(arn)).map(({ id }) => id);
};

const pemToDerChain = (pem: string, chainPem: string | null): Buffer[] => {
  const ders: Buffer[] = [];
  for (const block of splitPemChain(`${pem}\n${chainPem ?? ""}`)) {
    try {
      ders.push(Buffer.from(new x509.X509Certificate(block).rawData));
    } catch {
      if (ders.length === 0) return [];
    }
  }
  return ders;
};

const countLabel = (count: number) => `${count.toLocaleString("en-US")} certificate${count === 1 ? "" : "s"}`;

const removeMissingAcmInstallations = async (snapshot: TCompleteAcmPairSnapshot, run: TAcmRun, deps: THostScanDeps) => {
  const existing = await deps.pkiCertificateInstallationDAL.findAwsAcmInstallations(
    run.projectId,
    snapshot.accountId,
    snapshot.region,
    deps.pkiCertificateInstallationDAL.primaryNode()
  );
  return removeStaleInstallations(
    run,
    selectAcmInstallationsToRemove(snapshot, existing),
    {
      lastSeenBefore: run.ctx.scanTime,
      removableInBatch: async (batchIds, tx) =>
        acmPairStillScanned(
          await deps.pkiDiscoveryConfigDAL.findByIdForShare(run.discoveryId, tx),
          snapshot.connectionId,
          snapshot.region
        )
          ? batchIds
          : []
    },
    deps
  );
};

// Runs inside run.writeLimit. Returns the region's notes.
export const writeAcmPair = async (
  snapshot: TAcmPairSnapshot,
  pairLabel: string,
  run: TAcmRun,
  deps: THostScanDeps
): Promise<string[]> => {
  const issues: string[] = [];
  const logContext = `[discoveryId=${run.discoveryId}] [connectionId=${snapshot.connectionId}] [accountId=${snapshot.accountId}] [region=${snapshot.region}]`;
  const stillScanned = async () =>
    acmPairStillScanned(
      await deps.pkiDiscoveryConfigDAL.findById(run.discoveryId, deps.pkiCertificateInstallationDAL.primaryNode()),
      snapshot.connectionId,
      snapshot.region
    );
  const jobChanged = (stage: string) =>
    issues.push(
      `${pairLabel}: The job changed while ${stage}, so Infisical ignored the rest of this region's results.`
    );

  if (!(await stillScanned())) {
    jobChanged("this region was being read");
    return issues;
  }

  const certificateIdByArn = new Map<string, string | null>();
  const importFailures = new Map<string, number>();
  for (const certificate of snapshot.certificates) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await stillScanned())) {
      jobChanged("this region's results were being saved");
      return issues;
    }
    let certificateId: string | null = null;
    if (certificate.pem) {
      try {
        const chain = pemToDerChain(certificate.pem, certificate.chainPem);
        const [imported] =
          chain.length > 0
            ? // eslint-disable-next-line no-await-in-loop
              await importCertificateChains(
                [chain],
                { awsAccountId: snapshot.accountId, awsRegion: snapshot.region, acmCertificateArn: certificate.arn },
                run.ctx,
                deps
              )
            : [];
        certificateId = imported ?? null;
        if (!certificateId) {
          const reason = "Infisical could not read their certificate body, so they were not imported.";
          importFailures.set(reason, (importFailures.get(reason) ?? 0) + 1);
        }
      } catch (error) {
        const reason = toHostScanErrorMessage(error, `AWS ACM discovery certificate import failed ${logContext}`);
        importFailures.set(reason, (importFailures.get(reason) ?? 0) + 1);
      }
    }
    certificateIdByArn.set(certificate.arn, certificateId);
    if (certificateId) run.certificateIds.add(certificateId);
  }
  importFailures.forEach((count, reason) => issues.push(`${pairLabel}: ${countLabel(count)}: ${reason}`));

  let installationFailures = 0;
  for (const plan of planAcmInstallations(snapshot, certificateIdByArn)) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await stillScanned())) {
      jobChanged("this region's results were being saved");
      return issues;
    }
    try {
      // eslint-disable-next-line no-await-in-loop
      const installationId = await upsertInstallationWithLinks(
        {
          fingerprint: plan.fingerprint,
          locationType: PkiInstallationLocationType.Cloud,
          locationDetails: plan.locationDetails,
          name: plan.name,
          installationType: plan.installationType,
          certificateIds: plan.certificateIds,
          refreshOnly: plan.refreshOnly,
          replaceCertificateLinks: plan.replaceCertificateLinks,
          linksAccumulate: false
        },
        run.ctx,
        deps
      );
      if (installationId) run.installationIds.add(installationId);
    } catch (error) {
      installationFailures += 1;
      toHostScanErrorMessage(error, `AWS ACM discovery installation write failed ${logContext} [arn=${plan.arn}]`);
    }
  }
  if (installationFailures > 0) {
    issues.push(
      `${pairLabel}: ${installationFailures.toLocaleString("en-US")} installation${installationFailures === 1 ? "" : "s"} could not be saved. Try the scan again later.`
    );
  }

  if (isCompleteAcmPair(snapshot)) {
    try {
      const removedCount = await removeMissingAcmInstallations(snapshot, run, deps);
      if (removedCount > 0) {
        logger.info(`AWS ACM discovery removed installations no longer in AWS ${logContext} [removed=${removedCount}]`);
      }
    } catch (error) {
      const message = toHostScanErrorMessage(error, `AWS ACM discovery cleanup failed ${logContext}`);
      issues.push(`${pairLabel}: Installations that are gone from AWS could not be removed from the list. ${message}`);
    }
  }
  return issues;
};

type TRegionResult = { issues: string[]; status: TPkiDiscoveryScannedTarget["status"]; failure?: string };

export const scanAwsAcmConnection = async (
  connection: TAppConnectionRow | undefined,
  label: string,
  run: TAcmRun,
  deps: THostScanDeps,
  reader: TAcmReader = ACM_READER
): Promise<THostScanOutcome> => {
  const { regions } = run.targetConfig;
  const targetCount = regions.length;
  const isUsable = (candidate: { orgId: string; app: string } | null | undefined) =>
    candidate?.orgId === run.orgId && candidate.app === AppConnectionProvider.AWS;
  const missingConnection = () => new BadRequestError({ message: "The AWS connection no longer exists" });

  try {
    if (!connection || !isUsable(connection)) throw missingConnection();
    return await withConnectionScanSlot(connection.id, AppConnectionProvider.AWS, deps, async () => {
      const revealed = await deps.connectionAccessService.reveal<TAwsConnection>(connection.id);
      if (!revealed || !isUsable(revealed)) throw missingConnection();

      const session = await reader.openAcmAccountSession({
        connection: revealed,
        regions,
        instanceConfigService: deps.instanceConfigService
      });

      const regionLimit = pLimit(ACM_REGION_CONCURRENCY);
      // The region's token is held through its write, so a read snapshot never waits in memory without one.
      const results = await Promise.all(
        regions.map((region) =>
          regionLimit(async (): Promise<TRegionResult> => {
            const pairLabel = `${label}: AWS Certificate Manager in ${region}`;
            try {
              const snapshot = await reader.readAcmPair(session, region);
              if (snapshot.completeness.kind === "failed") {
                return { issues: [], status: "failed", failure: snapshot.completeness.reason };
              }
              const issues = [
                ...(snapshot.completeness.kind === "partial" ? [`${pairLabel}: ${snapshot.completeness.reason}`] : []),
                ...snapshot.notes.map((note) => `${pairLabel}: ${note}`)
              ];
              issues.push(...(await run.writeLimit(() => writeAcmPair(snapshot, pairLabel, run, deps))));
              return { issues, status: snapshot.completeness.kind };
            } catch (error) {
              return {
                issues: [],
                status: "failed",
                failure: toHostScanErrorMessage(
                  error,
                  `AWS ACM discovery region failed [discoveryId=${run.discoveryId}] [connectionId=${connection.id}] [region=${region}]`
                )
              };
            }
          })
        )
      );

      const scannedTargets = results.map(({ status }, index): TPkiDiscoveryScannedTarget => ({
        connectionName: label,
        accountId: session.accountId,
        region: regions[index],
        status
      }));
      const failures = results.flatMap(({ failure }, index) => (failure ? [{ region: regions[index], failure }] : []));
      const issues = results.flatMap((result) => result.issues);
      if (failures.length === regions.length) {
        const reasons = [...new Set(failures.map(({ failure }) => failure))];
        const message =
          reasons.length === 1
            ? `AWS Certificate Manager could not be read in any region. ${reasons[0]}`
            : `AWS Certificate Manager could not be read in any region. ${failures.map(({ region, failure }) => `${region}: ${failure}`).join(" ")}`;
        return { issues, targetCount, scannedTargets, failure: { label, message } };
      }
      failures.forEach(({ region, failure }) =>
        issues.push(`${label}: AWS Certificate Manager in ${region}: ${failure}`)
      );
      return { issues, targetCount, scannedTargets };
    });
  } catch (error) {
    const message = toHostScanErrorMessage(
      error,
      `AWS ACM discovery connection failed [discoveryId=${run.discoveryId}] [connection=${label}]`
    );
    // The account is unknown when the connection fails before its account lookup answers.
    const scannedTargets = regions.map((region): TPkiDiscoveryScannedTarget => ({
      connectionName: label,
      accountId: null,
      region,
      status: "failed"
    }));
    return { issues: [], targetCount, scannedTargets, failure: { label, message } };
  }
};

export const AWS_ACM_SCAN: THostScanDefinition<TAwsAcmTargetConfig> = {
  discoveryType: PkiDiscoveryType.AwsAcm,
  label: "AWS Certificate Manager",
  app: AppConnectionProvider.AWS,
  runsOn: { kind: "backend" },
  schema: AwsAcmTargetConfigSchema,
  hostConcurrency: ACM_CONNECTION_CONCURRENCY,
  widensTarget: widensAwsAcmRegions,
  scanConnection: (connection, label, run, deps) => scanAwsAcmConnection(connection, label, run, deps)
};
