import * as x509 from "@peculiar/x509";
import pLimit from "p-limit";

import { TCertificates, TPkiDiscoveryConfigs } from "@app/db/schemas";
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
import { computeCertFingerprint, computeLocationFingerprint, listItems } from "./pki-discovery-fns";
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
import { canSaveLater } from "./pki-discovery-scan-fns";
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
const MAX_CERTIFICATES_NAMED_IN_ISSUE = 5;
// A scan counts as lost 20 hours after it was queued (LONGEST_SCAN_MS), and another may then start beside it. Reading
// stops early enough before that to write what was read.
const ACM_READ_TIME_LIMIT_MS = 16 * 60 * 60 * 1000;
const ACM_SUBJECT = "AWS Certificate Manager";

type TAcmRun = THostScanRun<TAwsAcmTargetConfig>;
type TDiscoveryJobScope = Pick<TPkiDiscoveryConfigs, "isActive" | "targetConfig"> | undefined;

// Complete only once a complete read of the pair was written with nothing left out or unsaved: later connections to the
// account then skip the pair. Anything less and the next connection reads and writes the pair itself, since its own
// permissions may download what this one could not, and its write retries what this one failed to save or remove.
// `readBy` is the connection that read it, which a connection reusing the read records.
type TAcmPairOutcome = { status: PkiDiscoveryScannedTargetStatus; readBy: string };

const isReusable = ({ status }: TAcmPairOutcome) => status === PkiDiscoveryScannedTargetStatus.Complete;

type TDerCache = Map<string, (Buffer | null)[]>;
type TAcmPair = Pick<TAcmPairSnapshot, "accountId" | "region" | "connectionId">;
type TAcmEntry = Pick<TAcmCertificate, "domainName" | "identity" | "revocation"> & { label: string };

// What a pair's reads left for the end of the run: its last complete read, merged with the partial reads after it.
type TUnsettledPair = {
  pair: TAcmPair;
  label: string;
  // Entries whose body their read didn't get, by ARN and identity.
  entries: Map<string, TAcmEntry>;
  // Installations that link such an entry, by fingerprint.
  plans: Map<string, TAcmInstallationPlan>;
};

// Several connections can reach one account, so a run reads each account and region once. Pairs are keyed
// `${accountId}:${region}`, and the state lives as long as the run object.
type TAcmRunShare = {
  latestOutcomes: Map<string, Promise<TAcmPairOutcome>>;
  // Parsed bodies and chains by PEM text per pair, so a connection waiting to read a pair again after a read that wasn't reusable
  // doesn't parse bodies again. Dropped as soon as no connection is waiting on the pair, so finished pairs hold none.
  derChains: Map<string, TDerCache>;
  waiters: Map<string, number>;
  // Every connection of the run whose account lookup named the account.
  connectionIdsByAccount: Map<string, Set<string>>;
  // Installations whose certificates aren't all known yet, per pair. They are written once, after the last connection,
  // because any other entry, region or connection of the run can still import the certificate of an entry read without
  // its body.
  unsettledPairs: Map<string, TUnsettledPair>;
  // The bodies AWS returned and the inventory didn't take, by identity. While one stays refused, a live certificate with
  // its identity can be another certificate, so nothing links or revokes it by identity this run.
  refusedBodies: Map<string, Set<string>>;
  // What the run reports for each pair, one per connection that covers it, so a write that fails at the end of the run can
  // still take back that the pair was saved.
  scannedTargets: Map<string, TPkiDiscoveryScannedTarget[]>;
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
      unsettledPairs: new Map(),
      refusedBodies: new Map(),
      scannedTargets: new Map()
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
    if (isReusable(outcome)) return { shared: outcome };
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
const certificateLabelParts = ({ arn, domainName }: Pick<TAcmCertificate, "arn" | "domainName">) => {
  const certificateId = arn.slice(arn.lastIndexOf("/") + 1);
  return domainName
    ? { name: domainName, suffix: ` (${certificateId.slice(0, NAME_CERTIFICATE_ID_LENGTH)})` }
    : { name: certificateId, suffix: "" };
};

const certificateInstallationName = (certificate: TAcmCertificate, region: AWSRegion) => {
  const { name, suffix } = certificateLabelParts(certificate);
  return fitName(`${region}:`, `acm/${name}`, suffix);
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

// What a read learned of the certificate an entry held, never known by its ARN, which a renewal or reimport gives to
// another certificate. Only an entry whose body the read didn't get may be matched by what AWS says of it. `refused`: the
// body was read and the inventory didn't take it, so whichever certificate looks the same is not it.
type TAcmLink =
  | { kind: "imported"; certificateId: string }
  | { kind: "bodyUnavailable"; identity: TAcmCertificateIdentity | null }
  | { kind: "refused" };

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
  const idOf = (link: TAcmLink) => {
    if (link.kind === "imported") return link.certificateId;
    return link.kind === "bodyUnavailable" && link.identity
      ? certificateIdByIdentity.get(identityKeyOf(link.identity))
      : undefined;
  };
  const idsOf = (links: TAcmLink[]) => new Set(links.map(idOf));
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
  linkByArn: ReadonlyMap<string, TAcmLink>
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
    const { arn, inUseBy } = certificate;
    const link = linkByArn.get(arn) ?? { kind: "refused" as const };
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

// Cached by PEM text, so the same Buffers reach importCertificateChain and its per-leaf cache skips parsing again, and
// certificates that share a chain share its Buffers. Null for a block that can't be parsed.
const parsePemBlocks = (pem: string, cache: TDerCache) => {
  const cached = cache.get(pem);
  if (cached) return cached;
  const ders = splitPemChain(pem).map((block) => {
    try {
      return Buffer.from(new x509.X509Certificate(block).rawData);
    } catch {
      return null;
    }
  });
  cache.set(pem, ders);
  return ders;
};

const pemToDerChain = (pem: string, chainPem: string | null, cache: TDerCache): Buffer[] => {
  const body = parsePemBlocks(pem, cache);
  if (!body[0]) return [];
  return [...body, ...(chainPem ? parsePemBlocks(chainPem, cache) : [])].filter((der) => der !== null);
};

type TImportFailureKind = Exclude<TCertificateImportOutcome["kind"], "imported">;

const countedIssue = (one: string, many: string) => (certificates: string[]) =>
  certificates.length === 1 ? one : many.replace("{count}", certificates.length.toLocaleString("en-US"));
const namedIssue = (one: string, many: string) => (certificates: string[]) =>
  certificates.length === 1
    ? one.replace("{certificate}", () => certificates[0])
    : `${many}: ${listItems(certificates, MAX_CERTIFICATES_NAMED_IN_ISSUE)}.`;

const IMPORT_FAILURE_ISSUES: Record<TImportFailureKind, (certificates: string[]) => string> = {
  unreadable: countedIssue(
    "Infisical could not read the certificate body of 1 certificate, so it was not imported.",
    "Infisical could not read the certificate body of {count} certificates, so they were not imported."
  ),
  // The serial number can be held in another organization or project, so the note is the same wherever it is.
  duplicateSerial: namedIssue(
    "Infisical couldn't add {certificate}, because Infisical already has another certificate with the same serial number.",
    "Infisical couldn't add these certificates, because Infisical already has another certificate with the same serial number as each of them"
  ),
  deletedFromInventory: namedIssue(
    "Infisical didn't add {certificate}, because it was deleted from the inventory.",
    "Infisical didn't add these certificates, because they were deleted from the inventory"
  ),
  notSaved: countedIssue(
    "Infisical read 1 certificate, but it could not be saved. The next scan reads it again.",
    "Infisical read {count} certificates, but they could not be saved. The next scan reads them again."
  )
};

const refreshFailureIssue = countedIssue(
  "Infisical could not update 1 certificate it already had. The next scan reads it again.",
  "Infisical could not update {count} certificates it already had. The next scan reads them again."
);

const revocationFailureIssue = (count: number) =>
  count === 1
    ? "Infisical could not save that 1 certificate was revoked in AWS. The next scan reads it again."
    : `Infisical could not save that ${count.toLocaleString("en-US")} certificates were revoked in AWS. The next scan reads them again.`;

const withheldBodyIssue = (count: number) =>
  count === 1
    ? "1 certificate is revoked and AWS Certificate Manager no longer returns it, so Infisical couldn't add it. To stop this message, delete it from AWS Certificate Manager. If an AWS resource uses it, remove it from that resource first."
    : `${count.toLocaleString("en-US")} certificates are revoked and AWS Certificate Manager no longer returns them, so Infisical couldn't add them. To stop this message, delete them from AWS Certificate Manager. If an AWS resource uses one, remove it from that resource first.`;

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

type TIdentifiedCertificate = Pick<TCertificates, "id" | "commonName" | "altNames">;

// Two CAs can give certificates one serial number and the same dates, and nothing undoes a revocation, so without a body
// it also takes the domain.
const coversDomain = ({ commonName, altNames }: TIdentifiedCertificate, domainName: string | null) => {
  if (!domainName) return false;
  const names = [commonName, ...(altNames ?? "").split(",")].map((name) => name.trim().toLowerCase());
  return names.includes(domainName.toLowerCase());
};

// The live certificate in the project with each identity AWS gives, whichever way it got there. Serial number alone is
// too weak for a link: only one CA's serial numbers are unique. A discovered record wins over one
// Infisical issued before it stored fingerprints, which discovery couldn't recognize; any other tie is no match.
const findCertificatesByIdentity = async (
  identities: TAcmCertificateIdentity[],
  projectId: string,
  { certificateDAL }: Pick<THostScanDeps, "certificateDAL">
) => {
  const certificateByIdentity = new Map<string, TIdentifiedCertificate>();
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
      if (others.length === 0) certificateByIdentity.set(identityKey, match);
    });
  }
  return certificateByIdentity;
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
  linkByArn: ReadonlyMap<string, TAcmLink>,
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
  certificates.forEach(({ arn, domainName, identity, revocation }) => {
    if (linkByArn.get(arn)?.kind !== "bodyUnavailable" || !(identity || revocation)) return;
    const key = `${arn} ${identity ? identityKeyOf(identity) : ""}`;
    const entry = { domainName, identity, revocation, label };
    const known = earlier?.entries.get(key);
    entries.set(key, known && revocationDetail(known) > revocationDetail(entry) ? known : entry);
  });

  const plans = new Map(kept?.plans);
  const settled: TAcmInstallationPlan[] = [];
  planAcmInstallations(snapshot, linkByArn).forEach((plan) => {
    const waiting = plans.get(plan.fingerprint);
    if (waiting) plans.set(plan.fingerprint, addPartialRead(waiting, plan));
    else if (plan.links.some((link) => link.kind === "bodyUnavailable" && link.identity))
      plans.set(plan.fingerprint, plan);
    else settled.push(plan);
  });

  if (entries.size > 0) {
    unsettledPairs.set(pairKey, { pair: { accountId, region, connectionId }, label, entries, plans });
  } else {
    unsettledPairs.delete(pairKey);
  }
  return saveAcmInstallations(settled, run, deps, logContext);
};

// A body one read couldn't save can be imported through another entry, region or connection, before or after. That import
// settles which certificate it is, so only a body the run never imported keeps its identity refused.
const findRefusedIdentities = (run: TAcmRun) => {
  const refused = new Set<string>();
  runShareOf(run).refusedBodies.forEach((bodies, identityKey) => {
    const isRefused = [...bodies].some((body) => run.ctx.importsByFingerprint.get(body)?.kind !== "imported");
    if (isRefused) refused.add(identityKey);
  });
  return refused;
};

// Looks up the certificate of each entry the run couldn't download, now that every import of the run is done, then writes
// the installations that waited for it. Notes the entries that ACM will never return and nobody knows.
const settleAcmRun = async (run: TAcmRun, deps: THostScanDeps): Promise<THostScanPlacedIssue[]> => {
  const { unsettledPairs, scannedTargets } = runShareOf(run);
  let pairs = [...unsettledPairs.values()];
  if (pairs.length === 0) return [];
  const refusedIdentities = findRefusedIdentities(run);

  const placedIssues: THostScanPlacedIssue[] = [];
  const note = (target: string, place: AWSRegion, reason: string) =>
    placedIssues.push({ target, subject: ACM_SUBJECT, place, reason });
  // The one way to leave something of a region unsaved, so its targets never stay complete and never lack a note.
  const noteUnsaved = ({ accountId, region }: TAcmPair, target: string, reason: string) => {
    note(target, region, reason);
    scannedTargets.get(`${accountId}:${region}`)?.forEach((scanned) => {
      if (scanned.status === PkiDiscoveryScannedTargetStatus.Complete) {
        Object.assign(scanned, { status: PkiDiscoveryScannedTargetStatus.Partial });
      }
    });
  };

  let certificateByIdentity: Map<string, TIdentifiedCertificate>;
  try {
    const job = await deps.pkiDiscoveryConfigDAL.findById(
      run.discoveryId,
      deps.pkiCertificateInstallationDAL.primaryNode()
    );
    const isStillScanned = ({ pair }: (typeof pairs)[number]) =>
      acmPairStillScanned(job, accountConnectionIds(run, pair), pair.region);
    pairs.forEach((waiting) => {
      if (waiting.plans.size === 0 || isStillScanned(waiting)) return;
      noteUnsaved(
        waiting.pair,
        waiting.label,
        "The job changed while this region's results were being saved, so the rest were ignored."
      );
    });
    pairs = pairs.filter(isStillScanned);
    const identities = pairs.flatMap(({ entries }) => [...entries.values()].flatMap(({ identity }) => identity ?? []));
    certificateByIdentity = await findCertificatesByIdentity(identities, run.projectId, deps);
    refusedIdentities.forEach((identityKey) => certificateByIdentity.delete(identityKey));
  } catch (error) {
    toHostScanErrorMessage(error, `AWS ACM discovery settling failed [discoveryId=${run.discoveryId}]`);
    pairs.forEach(({ pair, label, plans }) => {
      if (plans.size > 0) noteUnsaved(pair, label, installationFailureIssue(plans.size));
    });
    return placedIssues;
  }

  const certificateIdByIdentity = new Map([...certificateByIdentity].map(([key, { id }]) => [key, id]));
  for (const { pair, label, entries, plans } of pairs) {
    const { accountId, region, connectionId } = pair;
    const logContext = `[discoveryId=${run.discoveryId}] [connectionId=${connectionId}] [accountId=${accountId}] [region=${region}]`;
    const withheldCounts = new Map<string, number>();
    const revocationFailures = new Map<string, number>();
    for (const [key, { domainName, identity, revocation, label: readBy }] of entries) {
      const identityKey = identity && identityKeyOf(identity);
      const certificate = identityKey ? certificateByIdentity.get(identityKey) : undefined;
      if (certificate) run.certificateIds.add(certificate.id);
      if (certificate && revocation && coversDomain(certificate, domainName)) {
        try {
          // eslint-disable-next-line no-await-in-loop
          await revokeKnownCertificate(certificate.id, revocation, run, deps);
        } catch (error) {
          revocationFailures.set(readBy, (revocationFailures.get(readBy) ?? 0) + 1);
          toHostScanErrorMessage(error, `AWS ACM discovery revocation write failed ${logContext} [entry=${key}]`);
        }
      } else if (revocation?.bodyWithheld && !(identityKey && refusedIdentities.has(identityKey))) {
        withheldCounts.set(readBy, (withheldCounts.get(readBy) ?? 0) + 1);
      }
    }
    withheldCounts.forEach((count, readBy) => note(readBy, region, withheldBodyIssue(count)));
    revocationFailures.forEach((count, readBy) => noteUnsaved(pair, readBy, revocationFailureIssue(count)));
    // eslint-disable-next-line no-await-in-loop
    const installationFailures = await saveAcmInstallations(
      [...plans.values()].map((plan) => resolveLinks(plan, certificateIdByIdentity)),
      run,
      deps,
      logContext
    );
    if (installationFailures > 0) noteUnsaved(pair, label, installationFailureIssue(installationFailures));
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
  // Set only for what a later scan could still save. A certificate no scan can add never makes the region worth reading
  // again.
  let retryable = false;
  const noteUnsaved = (issue: string) => {
    issues.push(issue);
    retryable = true;
  };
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
  const { refusedBodies } = runShareOf(run);
  const linkByArn = new Map<string, TAcmLink>();
  const importFailures = new Map<TImportFailureKind, string[]>();
  const refreshFailures: string[] = [];
  const otherFailures = new Map<string, number>();
  let revocationFailures = 0;
  // Revoked entries first: a new certificate that another entry of the region holds unrevoked is then inserted as
  // Revoked, not inserted as Active and revoked after.
  const revokedFirst = snapshot.certificates.toSorted(
    (left, right) => Number(right.revocation !== null) - Number(left.revocation !== null)
  );
  for (const { arn, domainName, identity, revocation, pem, chainPem } of revokedFirst) {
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
          if (canSaveLater(outcome)) refreshFailures.push(arn);
        } else {
          const { name, suffix } = certificateLabelParts({ arn, domainName });
          const failed = importFailures.get(outcome.kind) ?? [];
          failed.push(`${name}${suffix}`);
          importFailures.set(outcome.kind, failed);
        }
      } catch (error) {
        const reason = toHostScanErrorMessage(error, `AWS ACM discovery certificate import failed ${logContext}`);
        otherFailures.set(reason, (otherFailures.get(reason) ?? 0) + 1);
      }
    }
    if (imported) {
      linkByArn.set(arn, { kind: "imported", certificateId: imported.certificateId });
      run.certificateIds.add(imported.certificateId);
    } else if (pem) {
      linkByArn.set(arn, { kind: "refused" });
      if (identity) {
        const identityKey = identityKeyOf(identity);
        const [leaf] = pemToDerChain(pem, chainPem, derChains);
        // A body that can't be parsed has no fingerprint and is never imported, so its text stands for it.
        const bodies = refusedBodies.get(identityKey) ?? new Set<string>();
        refusedBodies.set(identityKey, bodies.add(leaf ? computeCertFingerprint(leaf) : pem));
      }
    } else {
      linkByArn.set(arn, { kind: "bodyUnavailable", identity });
    }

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
  importFailures.forEach((certificates, kind) => {
    const issue = IMPORT_FAILURE_ISSUES[kind](certificates);
    if (canSaveLater({ kind })) noteUnsaved(issue);
    else issues.push(issue);
  });
  if (refreshFailures.length > 0) noteUnsaved(refreshFailureIssue(refreshFailures));
  otherFailures.forEach((count, reason) =>
    noteUnsaved(
      `${count.toLocaleString("en-US")} certificate${count === 1 ? " was" : "s were"} not imported. ${reason}`
    )
  );

  if (revocationFailures > 0) {
    noteUnsaved(revocationFailureIssue(revocationFailures));
  }

  const installationFailures = await savePairInstallations(snapshot, label, linkByArn, run, deps, logContext);
  if (installationFailures > 0) {
    noteUnsaved(installationFailureIssue(installationFailures));
  }

  if (isCompleteAcmPair(snapshot)) {
    try {
      const removedCount = await removeMissingAcmInstallations(snapshot, run, deps);
      if (removedCount > 0) {
        logger.info(`AWS ACM discovery removed installations no longer in AWS ${logContext} [removed=${removedCount}]`);
      }
    } catch (error) {
      const message = toHostScanErrorMessage(error, `AWS ACM discovery cleanup failed ${logContext}`);
      noteUnsaved(`Installations that are gone from AWS could not be removed from the list. ${message}`);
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

const SAVED_STATUSES: PkiDiscoveryScannedTargetStatus[] = [
  PkiDiscoveryScannedTargetStatus.Complete,
  PkiDiscoveryScannedTargetStatus.Partial
];

export const scanAwsAcmConnection = async (
  connection: TAppConnectionRow | undefined,
  label: string,
  run: TAcmRun,
  deps: THostScanDeps
): Promise<THostScanOutcome> => {
  const { regions } = run.targetConfig;
  const stopReadingAt = new Date(run.ctx.scanTime.getTime() + ACM_READ_TIME_LIMIT_MS);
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
            readBy: label
          };
          try {
            return await regionLimit(async (): Promise<TRegionResult> => {
              try {
                const snapshot = await ACM_READER.readAcmPair(session, region, stopReadingAt);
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
                let status = PkiDiscoveryScannedTargetStatus.Ignored;
                if (written) {
                  // An issue of a write that isn't retryable leaves the region complete, because no later scan would clear it.
                  const isWhole = isCompleteAcmPair(snapshot) && snapshot.notes.length === 0 && !retryable;
                  status = isWhole ? PkiDiscoveryScannedTargetStatus.Complete : PkiDiscoveryScannedTargetStatus.Partial;
                }
                outcome = { status, readBy: label };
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
            if (isReusable(outcome) || !waiters.has(pairKey)) derChains.delete(pairKey);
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
      scannedTargets.forEach((target) => {
        const pairKey = `${session.accountId}:${target.region}`;
        share.scannedTargets.set(pairKey, [...(share.scannedTargets.get(pairKey) ?? []), target]);
      });
      const failures = results.flatMap(({ failure }, index) => (failure ? [{ region: regions[index], failure }] : []));
      if (failures.length === regions.length) {
        const reasons = [...new Set(failures.map(({ failure }) => failure))];
        const message =
          reasons.length === 1
            ? `AWS Certificate Manager could not be read in any region. ${reasons[0]}`
            : `AWS Certificate Manager could not be read in any region. ${failures.map(({ region, failure }) => `${region}: ${failure}`).join(" ")}`;
        return { issues: [], scannedTargets, failure: { label, message } };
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
      return { issues: [], placedIssues: [...placedIssues, ...failureIssues], scannedTargets };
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
    return { issues: [], scannedTargets, failure: { label, message } };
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
