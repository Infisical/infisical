import * as x509 from "@peculiar/x509";
import pLimit from "p-limit";

import { TPkiDiscoveryConfigs } from "@app/db/schemas";
import { AppConnectionProvider, AWSRegion, TAwsConnection } from "@app/domains/platform/app-connections/ce/module";
import { getSerialNumberSpellingsInEitherCase } from "@app/ee/services/audit-log/audit-log-certificate-filter";
import { splitPemChain } from "@app/lib/certificates/x509-fns";
import { BadRequestError } from "@app/lib/errors";
import { chunkArray } from "@app/lib/fn";
import { logger } from "@app/lib/logger";
import { toMinimalSerialNumber } from "@app/services/certificate/certificate-fns";
import { CertStatus } from "@app/services/certificate/certificate-types";

import {
  ACM_READER,
  isCompleteAcmPair,
  parseArn,
  TAcmCertificate,
  TAcmCertificateIdentity,
  TAcmPairSnapshot,
  TAcmRevocation,
  TCompleteAcmPairSnapshot
} from "./pki-discovery-aws-acm-reader";
import { computeLocationFingerprint } from "./pki-discovery-fns";
import {
  importCertificateChain,
  TCertificateImportOutcome,
  removeStaleInstallations,
  TAppConnectionRow,
  THostScanDefinition,
  THostScanDeps,
  THostScanOutcome,
  THostScanPlacedIssue,
  THostScanRun,
  toHostScanErrorMessage,
  upsertInstallationWithLinks,
  withConnectionScanSlot
} from "./pki-discovery-host-scan-fns";
import {
  announceDiscoveredRevocation,
  revokeDiscoveredCertificate,
  TCertificateRevocation
} from "./pki-discovery-revocation-fns";
import { PkiDiscoveryScannedTargetStatus, TPkiDiscoveryScannedTarget } from "./pki-discovery-scan-run-fns";
import { AwsAcmTargetConfigSchema } from "./pki-discovery-schemas";
import {
  CertificateSource,
  PkiCloudLocationKind,
  PkiDiscoveryType,
  PkiInstallationLocationType,
  PkiInstallationType,
  TAwsAcmTargetConfig,
  TPkiInstallationLocationDetails
} from "./pki-discovery-types";

// A connection holds one snapshot per region in flight, so at most connections x regions snapshots are in memory.
const ACM_CONNECTION_CONCURRENCY = 8;
export const ACM_REGION_CONCURRENCY = 3;
const CLOUDFRONT_SERVICE = "cloudfront";
const LOAD_BALANCING_SERVICE = "elasticloadbalancing";
const MAX_INSTALLATION_NAME_LENGTH = 64;
const NAME_CERTIFICATE_ID_LENGTH = 8;
// A serial number is looked up in up to 11 spellings, each a query parameter.
const IDENTITY_LOOKUP_BATCH_SIZE = 500;
const ACM_SUBJECT = "AWS Certificate Manager";

type TAcmRun = THostScanRun<TAwsAcmTargetConfig>;
type TDiscoveryJobScope = Pick<TPkiDiscoveryConfigs, "isActive" | "targetConfig"> | undefined;

// `reusable` once a complete read of the pair was written with nothing left out or unsaved: later connections to the
// account then skip the pair. Anything less and the next connection reads and writes the pair itself, since its own
// permissions may download what this one could not, and its write retries what this one failed to save or remove.
// `readBy` is the connection that read it, which a connection reusing the read records.
type TAcmPairOutcome = { status: PkiDiscoveryScannedTargetStatus; reusable: boolean; readBy: string };

type TAcmPair = Pick<TAcmPairSnapshot, "accountId" | "region" | "connectionId">;
type TAcmEntry = Pick<TAcmCertificate, "identity" | "revocation"> & { label: string };

// What a pair's reads left for the end of the run: its last complete read, merged with the partial reads after it.
type TUnsettledPair = {
  pair: TAcmPair;
  label: string;
  // Entries whose certificate their read didn't import, by ARN and identity.
  entries: Map<string, TAcmEntry>;
  // Installations that link such an entry, by fingerprint.
  plans: Map<string, TAcmInstallationPlan>;
};

// Several connections can reach one account, so a run reads each account and region once. Pairs are keyed
// `${accountId}:${region}`, and the state lives as long as the run object.
type TAcmRunShare = {
  latestOutcomes: Map<string, Promise<TAcmPairOutcome>>;
  // DER chains by PEM text per pair, so a connection waiting to read a pair again after a read that wasn't reusable
  // doesn't parse bodies again. Dropped as soon as no connection is waiting on the pair, so finished pairs hold none.
  derChains: Map<string, Map<string, Buffer[]>>;
  waiters: Map<string, number>;
  // Every connection of the run whose account lookup named the account.
  connectionIdsByAccount: Map<string, Set<string>>;
  // Installations whose certificates aren't all known yet, per pair. They are written once, after the last connection,
  // because any other entry, region or connection of the run can still import the certificate of an entry read without
  // its body.
  unsettledPairs: Map<string, TUnsettledPair>;
};

const acmRunShares = new WeakMap<TAcmRun, TAcmRunShare>();

const runShareOf = (run: TAcmRun) => {
  let share = acmRunShares.get(run);
  if (!share) {
    share = {
      latestOutcomes: new Map(),
      derChains: new Map(),
      waiters: new Map(),
      connectionIdsByAccount: new Map(),
      unsettledPairs: new Map()
    };
    acmRunShares.set(run, share);
  }
  return share;
};

const derChainsOf = (run: TAcmRun, pairKey: string) => {
  const { derChains } = runShareOf(run);
  let chains = derChains.get(pairKey);
  if (!chains) {
    chains = new Map();
    derChains.set(pairKey, chains);
  }
  return chains;
};

const accountConnectionIds = (run: TAcmRun, { connectionId, accountId }: TAcmPair) => [
  ...new Set([connectionId, ...(runShareOf(run).connectionIdsByAccount.get(accountId) ?? [])])
];

// Resolves to the outcome of an earlier reusable read of the pair, or to a claim the caller must settle once its own
// read is written. A connection arriving while another holds the claim waits for its outcome, and only one of the
// waiters claims the pair again when that read was not reusable.
const claimAcmPair = async (
  { latestOutcomes, waiters }: TAcmRunShare,
  pairKey: string
): Promise<{ shared: TAcmPairOutcome } | { settle: (outcome: TAcmPairOutcome) => void }> => {
  for (;;) {
    const pending = latestOutcomes.get(pairKey);
    if (!pending) break;
    waiters.set(pairKey, (waiters.get(pairKey) ?? 0) + 1);
    let outcome: TAcmPairOutcome;
    try {
      // eslint-disable-next-line no-await-in-loop
      outcome = await pending;
    } finally {
      const remaining = (waiters.get(pairKey) ?? 1) - 1;
      if (remaining > 0) waiters.set(pairKey, remaining);
      else waiters.delete(pairKey);
    }
    if (outcome.reusable) return { shared: outcome };
    if (latestOutcomes.get(pairKey) === pending) break;
  }
  const { promise, resolve } = Promise.withResolvers<TAcmPairOutcome>();
  latestOutcomes.set(pairKey, promise);
  return { settle: resolve };
};

// A region's results are written only while the job is active, scans the region, and still scans one of the run's
// connections to the account: any of them would have read the same rows.
export const acmPairStillScanned = (job: TDiscoveryJobScope, connectionIds: readonly string[], region: AWSRegion) => {
  if (!job?.isActive) return false;
  const target = AwsAcmTargetConfigSchema.safeParse(job.targetConfig);
  return (
    target.success &&
    target.data.regions.includes(region) &&
    connectionIds.some((connectionId) => target.data.connectionIds.includes(connectionId))
  );
};

export const widensAwsAcmRegions = (previous: TAwsAcmTargetConfig, next: TAwsAcmTargetConfig) =>
  next.regions.some((region) => !previous.regions.includes(region));

export const installationTypeForArn = (arn: string): PkiInstallationType => {
  const service = parseArn(arn)?.service;
  if (service === LOAD_BALANCING_SERVICE) return PkiInstallationType.LoadBalancer;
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

const fitName = (prefix: string, middle: string, suffix: string) => {
  const room = MAX_INSTALLATION_NAME_LENGTH - prefix.length - suffix.length;
  return `${prefix}${middle.length > room ? `${middle.slice(0, room - 3)}...` : middle}${suffix}`;
};

// A region can hold several ACM entries for one domain, so the start of the certificate ID tells them apart.
const certificateInstallationName = ({ arn, domainName }: TAcmCertificate, region: AWSRegion) => {
  const certificateId = arn.slice(arn.lastIndexOf("/") + 1);
  return domainName
    ? fitName(`${region}:`, `acm/${domainName}`, ` (${certificateId.slice(0, NAME_CERTIFICATE_ID_LENGTH)})`)
    : fitName(`${region}:`, `acm/${certificateId}`, "");
};

const resourceLabel = (arn: string) => {
  const parsed = parseArn(arn);
  if (!parsed) return arn;
  const { service, resource } = parsed;
  const [resourceType, ...path] = resource.split("/");
  if (service === LOAD_BALANCING_SERVICE && resourceType === "loadbalancer") {
    // app/<name>/<id>, net/<name>/<id> or gwy/<name>/<id>; a classic load balancer has only its name.
    return path.length > 1 ? path.slice(0, 2).join("/") : `elb/${path.join("/")}`;
  }
  if (service === CLOUDFRONT_SERVICE && resourceType === "distribution") return `${service}/${path.join("/")}`;
  return resource.startsWith(service) ? resource : `${service}/${resource.replace(/^\//, "")}`;
};

const resourceInstallationName = (arn: string, snapshot: TAcmPairSnapshot) =>
  fitName(
    parseArn(arn)?.service === CLOUDFRONT_SERVICE ? "" : `${snapshot.region}:`,
    resourceLabel(arn),
    ` (${snapshot.accountId})`
  );

// The certificate an entry held when it was read: the one the read imported, or the one with the entry's identity. Never
// its ARN, which a renewal or reimport gives to another certificate. Unknown when both are null.
type TAcmLink = { certificateId: string | null; identityKey: string | null };

type TAcmLocation = {
  arn: string;
  fingerprint: string;
  locationDetails: TPkiInstallationLocationDetails;
  name: string;
  installationType: PkiInstallationType;
  links: TAcmLink[];
  // The links a complete read named, or null when only partial reads named the location.
  completeReadLinks: TAcmLink[] | null;
};
type TAcmInstallationPlan = TAcmLocation & {
  certificateIds: string[];
  refreshOnly: boolean;
  replaceCertificateLinks: boolean;
};

const identityKeyOf = ({ serialNumber, notBefore, notAfter }: TAcmCertificateIdentity) =>
  `${toMinimalSerialNumber(serialNumber.replaceAll(":", ""))}:${notBefore.getTime()}:${notAfter.getTime()}`;

const resolveLinks = (
  location: TAcmLocation,
  certificateIdByIdentity: ReadonlyMap<string, string> = new Map()
): TAcmInstallationPlan => {
  const idsOf = (links: TAcmLink[]) =>
    new Set(
      links.map(({ certificateId, identityKey }) => certificateId ?? certificateIdByIdentity.get(identityKey ?? ""))
    );
  const linkedIds = idsOf(location.links);
  const completeReadIds = location.completeReadLinks && idsOf(location.completeReadLinks);
  const certificateIds = [...linkedIds].filter((id) => id !== undefined);
  return {
    ...location,
    certificateIds,
    // A location with no known certificate is only refreshed, never created.
    refreshOnly: certificateIds.length === 0,
    // Links are replaced only when one complete read names every certificate of the location, and all are known.
    replaceCertificateLinks:
      certificateIds.length > 0 &&
      !linkedIds.has(undefined) &&
      completeReadIds !== null &&
      linkedIds.isSubsetOf(completeReadIds)
  };
};

// One row per ACM certificate, and one per resource in any certificate's InUseBy, linked to every certificate it
// serves (SNI).
export const planAcmInstallations = (
  snapshot: TAcmPairSnapshot,
  certificateIdByArn: ReadonlyMap<string, string | null>
): TAcmInstallationPlan[] => {
  const buildPlan = (
    {
      arn,
      name,
      ...kindDetails
    }: { arn: string; name: string } & (
      | { kind: PkiCloudLocationKind.AwsAcmCertificate; inUse: boolean }
      | { kind: PkiCloudLocationKind.AwsResource }
    ),
    links: TAcmLink[]
  ) =>
    resolveLinks({
      arn,
      fingerprint: computeAwsAcmFingerprint(snapshot.accountId, snapshot.region, arn),
      locationDetails: {
        ...kindDetails,
        accountId: snapshot.accountId,
        region: identityRegion(arn, snapshot.region),
        arn,
        awsService: parseArn(arn)?.service || "unknown"
      },
      name,
      installationType: installationTypeForArn(arn),
      links,
      completeReadLinks: isCompleteAcmPair(snapshot) ? links : null
    });

  const linksByResource = new Map<string, TAcmLink[]>();
  const certificatePlans = snapshot.certificates.map((certificate) => {
    const { arn, identity, inUseBy } = certificate;
    const link = {
      certificateId: certificateIdByArn.get(arn) ?? null,
      identityKey: identity && identityKeyOf(identity)
    };
    new Set(inUseBy).forEach((resourceArn) => {
      const links = linksByResource.get(resourceArn);
      if (links) links.push(link);
      else linksByResource.set(resourceArn, [link]);
    });
    return buildPlan(
      {
        arn,
        name: certificateInstallationName(certificate, snapshot.region),
        kind: PkiCloudLocationKind.AwsAcmCertificate,
        inUse: inUseBy.length > 0
      },
      [link]
    );
  });
  const resourcePlans = [...linksByResource].map(([arn, links]) =>
    buildPlan({ arn, name: resourceInstallationName(arn, snapshot), kind: PkiCloudLocationKind.AwsResource }, links)
  );
  return [...certificatePlans, ...resourcePlans];
};

// Takes only a complete snapshot: a partial or failed read never decides what is gone.
export const selectAcmInstallationsToRemove = (
  snapshot: TCompleteAcmPairSnapshot,
  existing: { id: string; arn: string | null }[]
): string[] => {
  const present = new Set(snapshot.certificates.flatMap((certificate) => [certificate.arn, ...certificate.inUseBy]));
  return existing.filter(({ arn }) => arn !== null && !present.has(arn)).map(({ id }) => id);
};

// Cached by PEM text, so the same Buffers reach importCertificateChain and its per-leaf cache skips parsing again.
const pemToDerChain = (pem: string, chainPem: string | null, cache: Map<string, Buffer[]>): Buffer[] => {
  const text = `${pem}\n${chainPem ?? ""}`;
  const cached = cache.get(text);
  if (cached) return cached;
  const ders: Buffer[] = [];
  for (const block of splitPemChain(text)) {
    try {
      ders.push(Buffer.from(new x509.X509Certificate(block).rawData));
    } catch {
      if (ders.length === 0) break;
    }
  }
  cache.set(text, ders);
  return ders;
};

type TImportFailureKind = Exclude<TCertificateImportOutcome["kind"], "imported">;

const IMPORT_FAILURE_REASONS: Record<TImportFailureKind, { one: string; many: string }> = {
  unreadable: {
    one: "Infisical could not read the certificate body of 1 certificate, so it was not imported.",
    many: "Infisical could not read the certificate body of {count} certificates, so they were not imported."
  },
  duplicateSerial: {
    one: "Infisical read 1 certificate, but it could not be saved.",
    many: "Infisical read {count} certificates, but they could not be saved."
  },
  notSaved: {
    one: "Infisical read 1 certificate, but it could not be saved. The next scan reads it again.",
    many: "Infisical read {count} certificates, but they could not be saved. The next scan reads them again."
  }
};

const importFailureIssue = (kind: TImportFailureKind, count: number) =>
  count === 1
    ? IMPORT_FAILURE_REASONS[kind].one
    : IMPORT_FAILURE_REASONS[kind].many.replace("{count}", count.toLocaleString("en-US"));

const revocationFailureIssue = (count: number) =>
  count === 1
    ? "Infisical could not save that 1 certificate was revoked in AWS. The next scan reads it again."
    : `Infisical could not save that ${count.toLocaleString("en-US")} certificates were revoked in AWS. The next scan reads them again.`;

const withheldBodyIssue = (count: number) =>
  count === 1
    ? "1 certificate is revoked and AWS Certificate Manager no longer returns it, so Infisical couldn't add it. Delete it from AWS Certificate Manager to stop this message."
    : `${count.toLocaleString("en-US")} certificates are revoked and AWS Certificate Manager no longer returns them, so Infisical couldn't add them. Delete them from AWS Certificate Manager to stop this message.`;

const toCertificateRevocation = ({ revokedAt, reason }: TAcmRevocation, run: TAcmRun): TCertificateRevocation => ({
  revokedAt: revokedAt ?? run.ctx.scanTime,
  reason
});

// A certificate this run inserted is revoked silently: its revocation is history, and a first scan would send one alert
// for each. The run can insert one as Active when another ACM entry holds it unrevoked.
const revokeKnownCertificate = async (
  certificateId: string,
  revocation: TAcmRevocation,
  run: TAcmRun,
  deps: THostScanDeps
) => {
  const revoked = await revokeDiscoveredCertificate(certificateId, toCertificateRevocation(revocation, run), deps);
  if (!revoked) return;
  const insertedByRun = [...run.ctx.importsByFingerprint.values()].some(
    (outcome) =>
      outcome.kind === "imported" && outcome.certificateId === certificateId && outcome.insertedStatus !== null
  );
  if (!insertedByRun) await announceDiscoveredRevocation(revoked, revocation.reason, deps);
};

// The live certificate in the project with each identity AWS gives, whichever way it got there. Serial number alone is
// too weak for a write that nothing undoes: only one CA's serial numbers are unique. A discovered record wins over one
// Infisical issued before it stored fingerprints, which discovery couldn't recognize; any other tie is no match.
const findCertificatesByIdentity = async (
  identities: TAcmCertificateIdentity[],
  projectId: string,
  { certificateDAL }: Pick<THostScanDeps, "certificateDAL">
) => {
  const certificateIdByIdentity = new Map<string, string>();
  const serialNumbers = [...new Set(identities.map(({ serialNumber }) => serialNumber.replaceAll(":", "")))];
  for (const batch of chunkArray(serialNumbers, IDENTITY_LOOKUP_BATCH_SIZE)) {
    // eslint-disable-next-line no-await-in-loop
    const certificates = await certificateDAL.find(
      { projectId, deletedAt: null, $in: { serialNumber: batch.flatMap(getSerialNumberSpellingsInEitherCase) } },
      { tx: certificateDAL.primaryNode() }
    );
    Map.groupBy(certificates, identityKeyOf).forEach((matches, identityKey) => {
      const discovered = matches.filter(({ source }) => source === CertificateSource.Discovered);
      const [match, ...others] = discovered.length > 0 ? discovered : matches;
      if (others.length === 0) certificateIdByIdentity.set(identityKey, match.id);
    });
  }
  return certificateIdByIdentity;
};

const installationFailureIssue = (count: number) =>
  count === 1
    ? "1 installation could not be saved. The next scan reads it again."
    : `${count.toLocaleString("en-US")} installations could not be saved. The next scan reads them again.`;

// Returns how many could not be saved.
const saveAcmInstallations = async (
  plans: TAcmInstallationPlan[],
  run: TAcmRun,
  deps: THostScanDeps,
  logContext: string
) => {
  let failures = 0;
  for (const plan of plans) {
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
      failures += 1;
      toHostScanErrorMessage(error, `AWS ACM discovery installation write failed ${logContext} [arn=${plan.arn}]`);
    }
  }
  return failures;
};

// A partial read only adds certificates to a location. The location's details come from the complete read if there was
// one, otherwise from the later read.
const addPartialRead = (earlier: TAcmInstallationPlan, partial: TAcmInstallationPlan): TAcmInstallationPlan => ({
  ...(earlier.completeReadLinks ? earlier : partial),
  links: [...earlier.links, ...partial.links]
});

// Only one connection may be allowed to learn that ACM withholds the body, so that answer outlasts a denial.
const revocationDetail = ({ revocation }: TAcmEntry) => (revocation ? 1 + Number(revocation.bodyWithheld) : 0);

// Writes the installations whose certificates are all known now, and leaves the rest to settleAcmRun. A complete read
// replaces what the pair's earlier reads left, and a partial one adds to it.
const savePairInstallations = async (
  snapshot: TAcmPairSnapshot,
  label: string,
  certificateIdByArn: ReadonlyMap<string, string | null>,
  run: TAcmRun,
  deps: THostScanDeps,
  logContext: string
) => {
  const { accountId, region, connectionId, certificates } = snapshot;
  const { unsettledPairs } = runShareOf(run);
  const pairKey = `${accountId}:${region}`;
  const earlier = unsettledPairs.get(pairKey);
  const kept = isCompleteAcmPair(snapshot) ? undefined : earlier;

  const entries = new Map(kept?.entries);
  certificates.forEach(({ arn, identity, revocation }) => {
    if (certificateIdByArn.get(arn) || !(identity || revocation)) return;
    const key = `${arn} ${identity ? identityKeyOf(identity) : ""}`;
    const entry = { identity, revocation, label };
    const known = earlier?.entries.get(key);
    entries.set(key, known && revocationDetail(known) > revocationDetail(entry) ? known : entry);
  });

  const plans = new Map(kept?.plans);
  const settled: TAcmInstallationPlan[] = [];
  planAcmInstallations(snapshot, certificateIdByArn).forEach((plan) => {
    const waiting = plans.get(plan.fingerprint);
    if (waiting) plans.set(plan.fingerprint, addPartialRead(waiting, plan));
    else if (plan.links.some((link) => !link.certificateId && link.identityKey)) plans.set(plan.fingerprint, plan);
    else settled.push(plan);
  });

  if (entries.size > 0) {
    unsettledPairs.set(pairKey, { pair: { accountId, region, connectionId }, label, entries, plans });
  } else {
    unsettledPairs.delete(pairKey);
  }
  return saveAcmInstallations(settled, run, deps, logContext);
};

// Looks up the certificate of each entry the run couldn't import, now that every import of the run is done, then writes
// the installations that waited for it. Notes the entries that ACM will never return and nobody knows.
const settleAcmRun = async (run: TAcmRun, deps: THostScanDeps): Promise<THostScanPlacedIssue[]> => {
  let pairs = [...runShareOf(run).unsettledPairs.values()];
  if (pairs.length === 0) return [];

  const placedIssues: THostScanPlacedIssue[] = [];
  const note = (target: string, place: AWSRegion, reason: string) =>
    placedIssues.push({ target, subject: ACM_SUBJECT, place, reason });

  let certificateIdByIdentity: Map<string, string>;
  try {
    const job = await deps.pkiDiscoveryConfigDAL.findById(
      run.discoveryId,
      deps.pkiCertificateInstallationDAL.primaryNode()
    );
    pairs = pairs.filter(({ pair }) => acmPairStillScanned(job, accountConnectionIds(run, pair), pair.region));
    const identities = pairs.flatMap(({ entries }) => [...entries.values()].flatMap(({ identity }) => identity ?? []));
    certificateIdByIdentity = await findCertificatesByIdentity(identities, run.projectId, deps);
  } catch (error) {
    toHostScanErrorMessage(error, `AWS ACM discovery settling failed [discoveryId=${run.discoveryId}]`);
    pairs.forEach(({ pair, label, plans }) => {
      if (plans.size > 0) note(label, pair.region, installationFailureIssue(plans.size));
    });
    return placedIssues;
  }

  for (const { pair, label, entries, plans } of pairs) {
    const { accountId, region, connectionId } = pair;
    const logContext = `[discoveryId=${run.discoveryId}] [connectionId=${connectionId}] [accountId=${accountId}] [region=${region}]`;
    const withheldCounts = new Map<string, number>();
    const revocationFailures = new Map<string, number>();
    for (const [key, { identity, revocation, label: readBy }] of entries) {
      const certificateId = identity && certificateIdByIdentity.get(identityKeyOf(identity));
      if (certificateId) run.certificateIds.add(certificateId);
      if (certificateId && revocation) {
        try {
          // eslint-disable-next-line no-await-in-loop
          await revokeKnownCertificate(certificateId, revocation, run, deps);
        } catch (error) {
          revocationFailures.set(readBy, (revocationFailures.get(readBy) ?? 0) + 1);
          toHostScanErrorMessage(error, `AWS ACM discovery revocation write failed ${logContext} [entry=${key}]`);
        }
      } else if (revocation?.bodyWithheld) {
        withheldCounts.set(readBy, (withheldCounts.get(readBy) ?? 0) + 1);
      }
    }
    withheldCounts.forEach((count, readBy) => note(readBy, region, withheldBodyIssue(count)));
    revocationFailures.forEach((count, readBy) => note(readBy, region, revocationFailureIssue(count)));
    // eslint-disable-next-line no-await-in-loop
    const installationFailures = await saveAcmInstallations(
      [...plans.values()].map((plan) => resolveLinks(plan, certificateIdByIdentity)),
      run,
      deps,
      logContext
    );
    if (installationFailures > 0) note(label, region, installationFailureIssue(installationFailures));
  }
  return placedIssues;
};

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
          accountConnectionIds(run, snapshot),
          snapshot.region
        )
          ? batchIds
          : []
    },
    deps
  );
};

// Runs inside run.writeLimit. Returns the region's notes, and whether the job still scanned the region so its rows were
// written. The job is read once before the region's writes rather than per row: a pause or edit landing mid-write saves
// at most this region's rows, and the removal re-reads the job under each batch's lock, so it never deletes for a job
// that changed.
export const writeAcmPair = async (
  snapshot: TAcmPairSnapshot,
  label: string,
  run: TAcmRun,
  deps: THostScanDeps
): Promise<{ issues: string[]; written: boolean; retryable: boolean }> => {
  const issues: string[] = [];
  // A serial number held elsewhere settles the same way on every attempt, so it alone never makes the region worth
  // reading again.
  let retryable = false;
  const logContext = `[discoveryId=${run.discoveryId}] [connectionId=${snapshot.connectionId}] [accountId=${snapshot.accountId}] [region=${snapshot.region}]`;

  const job = await deps.pkiDiscoveryConfigDAL.findById(
    run.discoveryId,
    deps.pkiCertificateInstallationDAL.primaryNode()
  );
  if (!acmPairStillScanned(job, accountConnectionIds(run, snapshot), snapshot.region)) {
    issues.push("The job changed while this region was being read, so Infisical ignored this region's results.");
    return { issues, written: false, retryable: false };
  }

  const derChains = derChainsOf(run, `${snapshot.accountId}:${snapshot.region}`);
  const certificateIdByArn = new Map<string, string | null>();
  const importFailures = new Map<TImportFailureKind, number>();
  const otherFailures = new Map<string, number>();
  let revocationFailures = 0;
  // Revoked entries first: a new certificate that another entry of the region holds unrevoked is then inserted as
  // Revoked, not inserted as Active and revoked after.
  const revokedFirst = snapshot.certificates.toSorted(
    (left, right) => Number(right.revocation !== null) - Number(left.revocation !== null)
  );
  for (const { arn, revocation, pem, chainPem } of revokedFirst) {
    let imported: Extract<TCertificateImportOutcome, { kind: "imported" }> | null = null;
    if (pem) {
      try {
        const chain = pemToDerChain(pem, chainPem, derChains);
        const outcome: TCertificateImportOutcome =
          chain.length > 0
            ? // eslint-disable-next-line no-await-in-loop
              await importCertificateChain(
                chain,
                { awsAccountId: snapshot.accountId, awsRegion: snapshot.region, acmCertificateArn: arn },
                run.ctx,
                deps,
                revocation ? toCertificateRevocation(revocation, run) : undefined
              )
            : { kind: "unreadable" };
        if (outcome.kind === "imported") {
          imported = outcome;
        } else {
          importFailures.set(outcome.kind, (importFailures.get(outcome.kind) ?? 0) + 1);
          if (outcome.kind === "notSaved") retryable = true;
        }
      } catch (error) {
        const reason = toHostScanErrorMessage(error, `AWS ACM discovery certificate import failed ${logContext}`);
        otherFailures.set(reason, (otherFailures.get(reason) ?? 0) + 1);
        retryable = true;
      }
    }
    certificateIdByArn.set(arn, imported?.certificateId ?? null);
    if (imported) run.certificateIds.add(imported.certificateId);

    if (revocation && imported && imported.insertedStatus !== CertStatus.REVOKED) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await revokeKnownCertificate(imported.certificateId, revocation, run, deps);
      } catch (error) {
        revocationFailures += 1;
        toHostScanErrorMessage(error, `AWS ACM discovery revocation write failed ${logContext} [arn=${arn}]`);
      }
    }
  }
  importFailures.forEach((count, kind) => issues.push(importFailureIssue(kind, count)));
  otherFailures.forEach((count, reason) =>
    issues.push(
      `${count.toLocaleString("en-US")} certificate${count === 1 ? " was" : "s were"} not imported. ${reason}`
    )
  );

  if (revocationFailures > 0) {
    retryable = true;
    issues.push(revocationFailureIssue(revocationFailures));
  }

  const installationFailures = await savePairInstallations(snapshot, label, certificateIdByArn, run, deps, logContext);
  if (installationFailures > 0) {
    retryable = true;
    issues.push(installationFailureIssue(installationFailures));
  }

  if (isCompleteAcmPair(snapshot)) {
    try {
      const removedCount = await removeMissingAcmInstallations(snapshot, run, deps);
      if (removedCount > 0) {
        logger.info(`AWS ACM discovery removed installations no longer in AWS ${logContext} [removed=${removedCount}]`);
      }
    } catch (error) {
      const message = toHostScanErrorMessage(error, `AWS ACM discovery cleanup failed ${logContext}`);
      issues.push(`Installations that are gone from AWS could not be removed from the list. ${message}`);
      retryable = true;
    }
  }
  return { issues, written: true, retryable };
};

type TRegionResult = {
  reasons: string[];
  status: PkiDiscoveryScannedTargetStatus;
  failure?: string;
  readBy?: string;
};

const COMPLETENESS_STATUS = {
  complete: PkiDiscoveryScannedTargetStatus.Complete,
  partial: PkiDiscoveryScannedTargetStatus.Partial
} as const;
const SAVED_STATUSES: PkiDiscoveryScannedTargetStatus[] = Object.values(COMPLETENESS_STATUS);

export const scanAwsAcmConnection = async (
  connection: TAppConnectionRow | undefined,
  label: string,
  run: TAcmRun,
  deps: THostScanDeps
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

      const session = await ACM_READER.openAcmAccountSession({
        connection: revealed,
        regions,
        instanceConfigService: deps.instanceConfigService
      });

      const share = runShareOf(run);
      const { connectionIdsByAccount, derChains, waiters } = share;
      const accountConnections = connectionIdsByAccount.get(session.accountId) ?? new Set<string>();
      accountConnections.add(connection.id);
      connectionIdsByAccount.set(session.accountId, accountConnections);

      const regionLimit = pLimit(ACM_REGION_CONCURRENCY);
      // Claims are taken before a region token, so a connection waiting on another's read of the pair never holds
      // one. The region's token is held through its write, so a read snapshot never waits in memory without one.
      const results = await Promise.all(
        regions.map(async (region): Promise<TRegionResult> => {
          const pairKey = `${session.accountId}:${region}`;
          const claim = await claimAcmPair(share, pairKey);
          if ("shared" in claim) return { reasons: [], status: claim.shared.status, readBy: claim.shared.readBy };

          let outcome: TAcmPairOutcome = {
            status: PkiDiscoveryScannedTargetStatus.Failed,
            reusable: false,
            readBy: label
          };
          try {
            return await regionLimit(async (): Promise<TRegionResult> => {
              try {
                const snapshot = await ACM_READER.readAcmPair(session, region);
                if (snapshot.completeness.kind === "failed") {
                  return {
                    reasons: [],
                    status: PkiDiscoveryScannedTargetStatus.Failed,
                    failure: snapshot.completeness.reason
                  };
                }
                const reasons = [
                  ...(snapshot.completeness.kind === "partial" ? [snapshot.completeness.reason] : []),
                  ...snapshot.notes
                ];
                const { issues, written, retryable } = await run.writeLimit(() =>
                  writeAcmPair(snapshot, label, run, deps)
                );
                reasons.push(...issues);
                const status = written
                  ? COMPLETENESS_STATUS[snapshot.completeness.kind]
                  : PkiDiscoveryScannedTargetStatus.Ignored;
                outcome = {
                  status,
                  reusable: written && isCompleteAcmPair(snapshot) && snapshot.notes.length === 0 && !retryable,
                  readBy: label
                };
                return { reasons, status };
              } catch (error) {
                return {
                  reasons: [],
                  status: PkiDiscoveryScannedTargetStatus.Failed,
                  failure: toHostScanErrorMessage(
                    error,
                    `AWS ACM discovery region failed [discoveryId=${run.discoveryId}] [connectionId=${connection.id}] [region=${region}]`
                  )
                };
              }
            });
          } finally {
            // Settled after this check, so every connection still waiting on the claim is counted.
            if (outcome.reusable || !waiters.has(pairKey)) derChains.delete(pairKey);
            claim.settle(outcome);
          }
        })
      );

      const scannedTargets = results.map(({ status, readBy }, index): TPkiDiscoveryScannedTarget => ({
        connectionName: label,
        accountId: session.accountId,
        region: regions[index],
        status,
        ...(readBy ? { readBy } : {})
      }));
      const failures = results.flatMap(({ failure }, index) => (failure ? [{ region: regions[index], failure }] : []));
      if (failures.length === regions.length) {
        const reasons = [...new Set(failures.map(({ failure }) => failure))];
        const message =
          reasons.length === 1
            ? `AWS Certificate Manager could not be read in any region. ${reasons[0]}`
            : `AWS Certificate Manager could not be read in any region. ${failures.map(({ region, failure }) => `${region}: ${failure}`).join(" ")}`;
        return { issues: [], targetCount, scannedTargets, failure: { label, message } };
      }
      const failureIssues = failures.map(({ region, failure }): THostScanPlacedIssue => ({
        target: label,
        subject: ACM_SUBJECT,
        place: region,
        reason: failure
      }));
      // Every region that could be read was ignored. Reported as a failure, so the job can be scanned again at once
      // instead of waiting out the interval of a scan that saved nothing.
      if (!results.some(({ status }) => SAVED_STATUSES.includes(status))) {
        const message =
          "The job changed while AWS Certificate Manager was being read, so Infisical ignored the results.";
        return {
          issues: [],
          placedIssues: failureIssues,
          targetCount,
          scannedTargets,
          failure: { label, message }
        };
      }
      const placedIssues = results.flatMap(({ reasons }, index) =>
        reasons.map((reason): THostScanPlacedIssue => ({
          target: label,
          subject: ACM_SUBJECT,
          place: regions[index],
          reason
        }))
      );
      return { issues: [], placedIssues: [...placedIssues, ...failureIssues], targetCount, scannedTargets };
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
      status: PkiDiscoveryScannedTargetStatus.Failed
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
  writeConcurrency: 2,
  widening: { edit: "Adding a region", widens: widensAwsAcmRegions },
  scanConnection: scanAwsAcmConnection,
  settleRun: settleAcmRun
};
