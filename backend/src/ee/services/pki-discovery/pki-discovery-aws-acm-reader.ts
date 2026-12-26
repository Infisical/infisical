import {
  ACMClient,
  CertificateKeyPairOrigin,
  CertificateStatus,
  DescribeCertificateCommand,
  GetCertificateCommand,
  KeyAlgorithm,
  ListCertificatesCommand,
  ListCertificatesCommandInput,
  RevocationReason,
  RootHierarchyType
} from "@aws-sdk/client-acm";
import pLimit from "p-limit";

import { ProjectType } from "@app/db/schemas";
import {
  AwsClient,
  AWSRegion,
  TAwsConnection,
  TAwsConnectionConfig,
  TAwsSessionCredentials
} from "@app/domains/platform/app-connections/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { CustomAWSHasher } from "@app/lib/aws/hashing";
import { AWS_BACKGROUND_REQUEST_TIMEOUTS } from "@app/lib/aws/request-timeouts";
import { crypto } from "@app/lib/crypto/cryptography";
import { delay } from "@app/lib/delay";
import { BadRequestError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import {
  awsInstanceCredentialsMissingError,
  isAwsInstanceCredentialsMissing,
  isAwsNetworkError,
  isAwsThrottlingError,
  isAwsTransientError
} from "@app/services/certificate-authority/certificate-authority-errors";
import { CrlReason } from "@app/services/certificate/certificate-types";

// A region's certificates stay in memory until they are written, about 4 KB each with their parsed bodies, and up to 24
// regions are held at once. ACM describes 10 a second, so a full region takes over half an hour.
export const MAX_ACM_CERTIFICATES_PER_PAIR = 20_000;
const ACM_PAGE_SIZE = 1000;
// ACM may return fewer than MaxItems per page, so this leaves room for short pages while still ending a listing whose
// next-page tokens never run out.
export const MAX_ACM_LISTING_PAGES = 400;
const ACM_CERTIFICATE_CONCURRENCY = 5;
// Each call already ran the SDK's retries, so this many failing in a row means ACM itself is down in the region. Without
// a stop, an outage keeps the read (and the connection's scan slot) busy for hours.
export const ACM_CONSECUTIVE_FAILURE_LIMIT = 10;

// ACM's own quotas per account and region (https://docs.aws.amazon.com/acm/latest/userguide/acm-limits.html). The SDK's
// adaptive retry absorbs what other callers of the same account spend.
const ACM_REQUEST_RATES = { list: 8, describe: 10, get: 10 };

// Plain ListCertificates returns only RSA_1024 and RSA_2048 certificates, and no ACME or Amazon N2 ones.
export const ACM_LISTED_STATUSES: CertificateStatus[] = [
  CertificateStatus.ISSUED,
  CertificateStatus.EXPIRED,
  CertificateStatus.INACTIVE,
  CertificateStatus.REVOKED
];
const ACM_LISTING_FILTERS: ListCertificatesCommandInput = {
  CertificateStatuses: ACM_LISTED_STATUSES,
  CertificateKeyPairOrigins: Object.values(CertificateKeyPairOrigin),
  Includes: { keyTypes: Object.values(KeyAlgorithm) }
};
// Asking for N2 roots returns only N2 certificates, so they take a second listing.
const ACM_N2_LISTING_FILTERS: ListCertificatesCommandInput = {
  ...ACM_LISTING_FILTERS,
  RootHierarchyTypes: Object.values(RootHierarchyType)
};

// https://docs.aws.amazon.com/general/latest/gr/acm.html and https://aws.amazon.com/compliance/fips/. In GovCloud the
// standard ACM endpoint is the FIPS one.
const ACM_FIPS_REGIONS: string[] = [
  AWSRegion.US_EAST_1,
  AWSRegion.US_EAST_2,
  AWSRegion.US_WEST_1,
  AWSRegion.US_WEST_2,
  AWSRegion.CA_CENTRAL_1,
  AWSRegion.CA_WEST_1,
  AWSRegion.US_GOV_WEST_1,
  AWSRegion.US_GOV_EAST_1
];

const STS_OPTIONS = { stsRequestHandler: AWS_BACKGROUND_REQUEST_TIMEOUTS };
const ACM_ACTIONS = "acm:ListCertificates, acm:DescribeCertificate and acm:GetCertificate";

export const ACM_REGION_NOT_ENABLED =
  "AWS rejected the connection's credentials in this region, so the region is likely not enabled for this account. Enable it in the account's AWS settings, or remove it from the job.";
export const ACM_CREDENTIALS_REJECTED =
  "AWS rejected the connection's credentials during the scan, so Infisical stopped reading this region and removed nothing. Check whether the connection's access key was rotated or deactivated, and update the connection. The next scan reads this region again.";
export const ACM_NO_FIPS_ENDPOINT =
  "There is no ACM FIPS endpoint in this region, so a FIPS instance of Infisical can't read AWS Certificate Manager there.";
export const ACM_JOB_REGIONS_NOT_ENABLED =
  "AWS rejected the connection's credentials in each of the job's regions, so those regions are likely not enabled for this account. Enable them in the account's AWS settings, or remove them from the job.";
export const ACM_JOB_HAS_NO_FIPS_REGION =
  "None of the job's regions has an ACM FIPS endpoint, so a FIPS instance of Infisical can't read AWS Certificate Manager in any of them. ACM has FIPS endpoints in us-east-1, us-east-2, us-west-1, us-west-2, ca-central-1, ca-west-1 and the GovCloud regions.";
export const ACM_SCAN_TIME_LIMIT_REACHED =
  "The scan reached its time limit before Infisical read this whole region, so it removed nothing here. Split the job's connections or regions across several discovery jobs.";
export const STS_SESSION_REJECTED =
  "AWS STS rejected the AWS connection's session when Infisical looked up its account";
export const STS_ENDPOINT_UNRESOLVED =
  "Infisical could not resolve the AWS connection's AWS STS endpoint (ENOTFOUND). Check the STS endpoint set on the connection. The next scan reads the connection's regions again.";
export const STS_UNRESOLVED_IN_EVERY_REGION =
  "Infisical could not resolve AWS STS's endpoint in any of the job's regions (ENOTFOUND). Ask your instance administrator to check that Infisical can resolve AWS hostnames. The next scan reads the connection's regions again.";
export const STS_UNEXPECTED_ERROR =
  "Infisical hit an unexpected error while looking up the AWS connection's account. The next scan reads the connection's regions again. Contact support if it keeps failing.";

// AWS answers these both for a key it no longer accepts and for a good key in a region the account hasn't enabled.
const CREDENTIALS_REJECTED_ERRORS = ["UnrecognizedClientException", "InvalidClientTokenId"];
const REGION_NOT_ENABLED_ERRORS = [...CREDENTIALS_REJECTED_ERRORS, "OptInRequired"];
// ListCertificates' two errors about its input.
const INPUT_REFUSED_ERRORS = ["ValidationException", "InvalidArgsException"];
const ACCESS_DENIED_ERRORS = ["AccessDeniedException", "AccessDenied", "UnauthorizedOperation"];
// GetCertificate errors about the certificate's state. DescribeCertificate had just accepted the same ARN, so
// ValidationException isn't about the input.
const BODY_WITHHELD_ERRORS = ["RequestInProgressException", "InvalidStateException", "ValidationException"];
const EXPIRED_TOKEN_ERRORS = ["ExpiredTokenException", "ExpiredToken"];
// STS errors that can be particular to the region asked, so the lookup tries the job's next region.
const REGION_SPECIFIC_STS_ERRORS = [...REGION_NOT_ENABLED_ERRORS, "RegionDisabledException"];
// Only these say the region itself is off. InvalidClientTokenId in every region means the access key is wrong.
const REGION_DISABLED_STS_ERRORS = ["RegionDisabledException", "OptInRequired"];

export type TAcmCertificateIdentity = { serialNumber: string; notBefore: Date; notAfter: Date };

export type TAcmRevocation = {
  revokedAt: Date | null;
  reason: CrlReason;
  // ACM answered GetCertificate without the body because the certificate is revoked, so no later scan will get it.
  bodyWithheld: boolean;
};

export type TAcmCertificate = {
  arn: string;
  domainName: string | null;
  inUseBy: string[];
  // Which certificate the ARN holds now, because a renewal or reimport replaces it under the same ARN. Null unless AWS
  // gives all three.
  identity: TAcmCertificateIdentity | null;
  revocation: TAcmRevocation | null;
  // Null when GetCertificate failed or the read stopped before it, so the certificate can't be imported.
  pem: string | null;
  chainPem: string | null;
};

export type TAcmPairCompleteness =
  | { kind: "complete" }
  | { kind: "partial"; reason: string }
  | { kind: "failed"; reason: string };

export type TAcmPairSnapshot<C extends TAcmPairCompleteness = TAcmPairCompleteness> = {
  accountId: string;
  region: AWSRegion;
  connectionId: string;
  certificates: TAcmCertificate[];
  completeness: C;
  notes: string[];
};

export type TCompleteAcmPairSnapshot = TAcmPairSnapshot<{ kind: "complete" }>;

export const isCompleteAcmPair = (snapshot: TAcmPairSnapshot): snapshot is TCompleteAcmPairSnapshot =>
  snapshot.completeness.kind === "complete";

type TAcmSessionClient = { client: ACMClient; generation: number };

export type TAcmAccountSession = {
  connectionId: string;
  accountId: string;
  createClient: (region: AWSRegion) => TAcmSessionClient;
  // Assumes the connection's role again unless a newer session than `generation` already exists.
  renew: (generation: number) => Promise<void>;
  // Asks STS, in the region that named the account, whether AWS still accepts the credentials.
  areCredentialsRejected: () => Promise<boolean>;
};

export type TAcmReader = {
  openAcmAccountSession: typeof openAcmAccountSession;
  readAcmPair: typeof readAcmPair;
};

export type TParsedArn = { partition: string; service: string; region: string; accountId: string; resource: string };

export const parseArn = (arn: string): TParsedArn | null => {
  const parts = arn.split(":");
  if (parts.length < 6 || parts[0] !== "arn" || !parts[2]) return null;
  const [, partition, service, region, accountId] = parts;
  return { partition, service, region, accountId, resource: parts.slice(5).join(":") };
};

const errorName = (error: unknown) => (error instanceof Error ? error.name : "UnknownError");
const stringField = (value: unknown, field: string): string | undefined => {
  if (typeof value !== "object" || value === null || !(field in value)) return undefined;
  const fieldValue: unknown = Reflect.get(value, field);
  return typeof fieldValue === "string" ? fieldValue : undefined;
};
const errorCode = (error: unknown) => stringField(error, "code");
// Only an error that came back from an AWS call, or the network under it, names something a user can look up.
// Anything else is Infisical's own (a TypeError), and its name stays in the log.
const isAwsCallError = (error: unknown) =>
  error instanceof Error && ("$metadata" in error || isAwsNetworkError(error) || errorCode(error) === "ENOTFOUND");
const isCredentialsRejectedError = (error: unknown) => CREDENTIALS_REJECTED_ERRORS.includes(errorName(error));
const isExpiredTokenError = (error: unknown) => EXPIRED_TOKEN_ERRORS.includes(errorName(error));
const isUnresolvedHost = (error: unknown) => errorCode(error) === "ENOTFOUND";
const networkLabel = (error: unknown) => errorCode(error) ?? errorName(error);

const stsUnreachableMessage = (error: unknown) =>
  `Infisical could not reach AWS STS in any of the job's regions (${networkLabel(error)}). The next scan reads the connection's regions again.`;
const stsUnavailableMessage = (error: unknown) =>
  `AWS STS is temporarily unavailable (${isAwsNetworkError(error) ? networkLabel(error) : errorName(error)}). The next scan reads the connection's regions again.`;

// Never returns AWS's own text: denials name the calling principal and the role ARN.
export const mapAcmError = (error: unknown, action: string, region: AWSRegion): string => {
  const name = errorName(error);
  if (isAwsInstanceCredentialsMissing(error)) return awsInstanceCredentialsMissingError("AWS connection").message;
  if (REGION_NOT_ENABLED_ERRORS.includes(name)) return ACM_REGION_NOT_ENABLED;
  if (ACCESS_DENIED_ERRORS.includes(name)) {
    return `The connection is not allowed to call ${action} in this region (${name}). Grant ${ACM_ACTIONS} to the connection's IAM role or user.`;
  }
  if (EXPIRED_TOKEN_ERRORS.includes(name)) {
    return "The connection's AWS session expired during the read and could not be renewed. The next scan reads this region again.";
  }
  if (error instanceof Error && isAwsThrottlingError(error)) {
    return "AWS limited requests to AWS Certificate Manager in this region, and Infisical stopped after retrying. The next scan reads this region again.";
  }
  if (isUnresolvedHost(error)) {
    if (crypto.isFipsModeEnabled() && !ACM_FIPS_REGIONS.includes(region)) return ACM_NO_FIPS_ENDPOINT;
    return "Infisical could not resolve AWS Certificate Manager's endpoint in this region (ENOTFOUND). Ask your instance administrator to check that Infisical can resolve AWS hostnames.";
  }
  if (isAwsNetworkError(error)) {
    return `Infisical could not reach AWS Certificate Manager in this region (${networkLabel(error)}). The next scan reads this region again.`;
  }
  if (!isAwsCallError(error)) {
    return `Infisical hit an unexpected error while calling ${action}. The next scan reads this region again. Contact support if it keeps failing.`;
  }
  if (stringField(error, "$fault") === "server") {
    return `AWS Certificate Manager returned a server error (${name}). The next scan reads this region again.`;
  }
  return `AWS Certificate Manager refused ${action} (${name}).`;
};

// `regionDisabled`: the region itself is off. `refused`: STS answered and rejected the credentials, which may still be
// particular to the region (a GovCloud key outside GovCloud). `unresolved`: the region's STS host does not exist.
// `fatal` ends the lookup.
type TStsLookupFailure = {
  kind: "regionDisabled" | "refused" | "unresolved" | "transient" | "fatal";
  error: unknown;
  roleAssumed: boolean;
};

const classifyStsFailure = (error: unknown, roleAssumed: boolean, customEndpoint: boolean): TStsLookupFailure => {
  const name = errorName(error);
  if (isAwsInstanceCredentialsMissing(error)) return { kind: "fatal", error, roleAssumed };
  if (REGION_DISABLED_STS_ERRORS.includes(name)) return { kind: "regionDisabled", error, roleAssumed };
  if (REGION_SPECIFIC_STS_ERRORS.includes(name)) return { kind: "refused", error, roleAssumed };
  // A custom endpoint is the same host in every region, so the next region would not resolve either.
  if (isUnresolvedHost(error)) return { kind: customEndpoint ? "fatal" : "unresolved", error, roleAssumed };
  if (isAwsTransientError(error)) return { kind: "transient", error, roleAssumed };
  return { kind: "fatal", error, roleAssumed };
};

// `failures` holds one entry per region tried. A region that answered says more than one that didn't, so a refusal
// anywhere wins over throttling or a network error elsewhere.
const accountLookupError = (failures: TStsLookupFailure[]) => {
  const refusal = failures.find(({ kind }) => kind === "fatal" || kind === "refused");
  if (!refusal) {
    const reached = failures.filter(({ kind }) => kind !== "unresolved");
    if (reached.length === 0) return new BadRequestError({ message: STS_UNRESOLVED_IN_EVERY_REGION });
    if (reached.every(({ kind }) => kind === "regionDisabled")) {
      return new BadRequestError({ message: ACM_JOB_REGIONS_NOT_ENABLED });
    }
    if (reached.every(({ error }) => isAwsNetworkError(error))) {
      return new BadRequestError({ message: stsUnreachableMessage(reached[reached.length - 1].error) });
    }
    const transient =
      reached.findLast(({ kind, error }) => kind === "transient" && !isAwsNetworkError(error)) ??
      reached.findLast(({ kind }) => kind === "transient");
    return new BadRequestError({ message: stsUnavailableMessage(transient?.error) });
  }
  const { error, roleAssumed } = refusal;
  if (isAwsInstanceCredentialsMissing(error)) return awsInstanceCredentialsMissingError("AWS connection");
  if (isUnresolvedHost(error)) return new BadRequestError({ message: STS_ENDPOINT_UNRESOLVED });
  if (!isAwsCallError(error)) return new BadRequestError({ message: STS_UNEXPECTED_ERROR });
  const name = errorName(error);
  if (!roleAssumed) {
    return new BadRequestError({
      message: `AWS STS refused to let Infisical assume the AWS connection's role (${name}). Check the connection's credentials and the role's trust policy. The next scan reads the connection's regions again.`
    });
  }
  return new BadRequestError({
    message: `${STS_SESSION_REJECTED} (${name}). Check the connection's credentials or role. The next scan reads the connection's regions again.`
  });
};

// Assumes the connection's role once, and finds its account in the first job region whose STS answers, so a connection
// that only works in GovCloud still resolves. Throws a readable error that fails every region of the connection.
export const openAcmAccountSession = async ({
  connection,
  regions,
  instanceConfigService
}: {
  connection: TAwsConnection;
  regions: AWSRegion[];
  instanceConfigService: TInstanceConfigService;
}): Promise<TAcmAccountSession> => {
  const awsClient = new AwsClient(
    { ...connection, projectType: ProjectType.CertificateManager } as TAwsConnectionConfig,
    instanceConfigService
  );
  // A FIPS instance can't read ACM outside its FIPS regions, so it never looks the account up there either.
  const lookupRegions = crypto.isFipsModeEnabled()
    ? regions.filter((region) => ACM_FIPS_REGIONS.includes(region))
    : regions;
  if (lookupRegions.length === 0) throw new BadRequestError({ message: ACM_JOB_HAS_NO_FIPS_REGION });
  const customEndpoint = awsClient.usesCustomStsEndpoint();

  let credentials: TAwsSessionCredentials | undefined;
  let accountId: string | undefined;
  const failures: TStsLookupFailure[] = [];
  let accountRegion: AWSRegion | undefined;
  for (const region of lookupRegions) {
    try {
      if (!credentials) {
        // eslint-disable-next-line no-await-in-loop
        credentials = (await awsClient.getConfig(region, STS_OPTIONS)).credentials;
      }
      // eslint-disable-next-line no-await-in-loop
      accountId = await awsClient.getCallerAccountId(region, credentials);
      accountRegion = region;
      break;
    } catch (error) {
      logger.warn(
        error,
        `AWS ACM discovery account lookup failed [connectionId=${connection.id}] [region=${region}] [error=${errorName(error)}]`
      );
      const failure = classifyStsFailure(error, Boolean(credentials), customEndpoint);
      failures.push(failure);
      if (failure.kind === "fatal") break;
    }
  }
  if (!accountId || !credentials || !accountRegion) throw accountLookupError(failures);

  const workingRegion = accountRegion;
  let current = { credentials, generation: 0 };
  let renewal: Promise<void> | undefined;
  // The region whose STS answered goes first: an earlier job region may refuse the role (a GovCloud connection). Only
  // an outage moves on to the other regions; a refusal there would be the same refusal.
  const renewalRegions = [workingRegion, ...lookupRegions.filter((region) => region !== workingRegion)];
  // A region whose STS answered says more than one Infisical could not reach, which says more than an unresolved host.
  const renewalErrorRank = (error: unknown) => {
    if (isUnresolvedHost(error)) return 0;
    return isAwsNetworkError(error) ? 1 : 2;
  };
  const assumeRole = async () => {
    let reportedError: unknown;
    for (const region of renewalRegions) {
      try {
        // eslint-disable-next-line no-await-in-loop
        return (await awsClient.getConfig(region, STS_OPTIONS)).credentials;
      } catch (error) {
        if (isUnresolvedHost(error) && customEndpoint) throw new BadRequestError({ message: STS_ENDPOINT_UNRESOLVED });
        if (!isAwsTransientError(error) && !isUnresolvedHost(error)) throw error;
        logger.warn(
          error,
          `AWS ACM discovery session renewal failed [connectionId=${connection.id}] [region=${region}] [error=${errorName(error)}]`
        );
        if (
          reportedError === undefined ||
          (renewalErrorRank(reportedError) < 2 && renewalErrorRank(error) >= renewalErrorRank(reportedError))
        ) {
          reportedError = error;
        }
      }
    }
    if (isUnresolvedHost(reportedError)) throw new BadRequestError({ message: STS_UNRESOLVED_IN_EVERY_REGION });
    throw reportedError;
  };

  return {
    connectionId: connection.id,
    accountId,
    createClient: (region) => ({
      client: new ACMClient({
        region,
        credentials: current.credentials,
        sha256: CustomAWSHasher,
        useFipsEndpoint: crypto.isFipsModeEnabled(),
        retryMode: "adaptive",
        maxAttempts: 6,
        requestHandler: AWS_BACKGROUND_REQUEST_TIMEOUTS
      }),
      generation: current.generation
    }),
    renew: async (generation) => {
      if (current.generation > generation) return;
      renewal ??= assumeRole()
        .then((renewed) => {
          current = { credentials: renewed, generation: current.generation + 1 };
        })
        .finally(() => {
          renewal = undefined;
        });
      await renewal;
    },
    areCredentialsRejected: async () => {
      try {
        await awsClient.getCallerAccountId(workingRegion, current.credentials);
        return false;
      } catch (error) {
        logger.warn(
          error,
          `AWS ACM discovery credentials check failed [connectionId=${connection.id}] [region=${workingRegion}] [error=${errorName(error)}]`
        );
        return isCredentialsRejectedError(error);
      }
    }
  };
};

const createPacer = (perSecond: number) => {
  if (!Number.isFinite(perSecond)) return async () => {};
  const interval = 1000 / perSecond;
  let next = 0;
  return async () => {
    const now = Date.now();
    const at = Math.max(now, next);
    next = at + interval;
    if (at > now) await delay(at - now);
  };
};

class AcmSessionExpiredError extends Error {
  constructor(
    readonly expiredError: unknown,
    readonly renewError?: unknown
  ) {
    super("The AWS session expired and could not be replaced");
    this.name = "AcmSessionExpiredError";
  }
}

const SESSION_NOT_RENEWED = "The connection's AWS session expired during the read and could not be renewed.";

const sessionExpiredReason = (error: AcmSessionExpiredError, action: string, region: AWSRegion) => {
  const { renewError } = error;
  if (renewError instanceof BadRequestError) return `${SESSION_NOT_RENEWED} ${renewError.message}`;
  if (renewError !== undefined && isAwsTransientError(renewError)) {
    return `${SESSION_NOT_RENEWED} ${isAwsNetworkError(renewError) ? stsUnreachableMessage(renewError) : stsUnavailableMessage(renewError)}`;
  }
  return mapAcmError(error.expiredError, action, region);
};

// Renews the connection's session whenever its token expires, because a large region takes several 15-minute sessions;
// requests already in flight on the old session retry on the renewed one. A request refused as expired again on the
// session renewed for it ends the read.
const createPairClient = (session: TAcmAccountSession, region: AWSRegion) => {
  let current = session.createClient(region);
  const clients = [current.client];
  let renewal: { from: TAcmSessionClient; done: Promise<void> } | undefined;
  const pace = {
    list: createPacer(ACM_REQUEST_RATES.list),
    describe: createPacer(ACM_REQUEST_RATES.describe),
    get: createPacer(ACM_REQUEST_RATES.get)
  };

  const renewFrom = async (expired: TAcmSessionClient, expiredError: unknown) => {
    try {
      await session.renew(expired.generation);
    } catch (renewError) {
      logger.warn(renewError, `AWS ACM discovery could not renew the session [connectionId=${session.connectionId}]`);
      throw new AcmSessionExpiredError(expiredError, renewError);
    }
    current = session.createClient(region);
    clients.push(current.client);
  };

  const send = async <T>(operation: keyof typeof pace, call: (client: ACMClient) => Promise<T>): Promise<T> => {
    let retriedAfterExpiry = false;
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      await pace[operation]();
      const used = current;
      try {
        // eslint-disable-next-line no-await-in-loop
        return await call(used.client);
      } catch (error) {
        if (!isExpiredTokenError(error)) throw error;
        if (retriedAfterExpiry) throw new AcmSessionExpiredError(error);
        retriedAfterExpiry = true;
        if (used === current) {
          if (renewal?.from !== used) renewal = { from: used, done: renewFrom(used, error) };
          // eslint-disable-next-line no-await-in-loop
          await renewal.done;
        }
      }
    }
  };

  return {
    list: (input: ListCertificatesCommandInput) =>
      send("list", (client) => client.send(new ListCertificatesCommand(input))),
    describe: (arn: string) =>
      send("describe", (client) => client.send(new DescribeCertificateCommand({ CertificateArn: arn }))),
    get: (arn: string) => send("get", (client) => client.send(new GetCertificateCommand({ CertificateArn: arn }))),
    destroy: () => clients.forEach((client) => client.destroy())
  };
};

type TListingStop = "capped" | "repeated-token" | "page-limit";

// `stopped`: the read stopped starting requests (the session expired, or ACM kept failing) before this one ran.
type TDescribeOutcome =
  | ({ kind: "present" } & Pick<TAcmCertificate, "domainName" | "inUseBy" | "identity" | "revocation">)
  | { kind: "gone" }
  | { kind: "unreadable"; reason: string }
  | { kind: "stopped" };

const ACM_NO_STATUS_REASON = "AWS Certificate Manager described the certificate with no status.";

const toCrlReason = (awsReason: string | undefined): CrlReason => {
  if (awsReason === RevocationReason.SUPERCEDED) return CrlReason.SUPERSEDED;
  return Object.values(CrlReason).find((reason) => reason === awsReason) ?? CrlReason.UNSPECIFIED;
};

const certificateCount = (count: number) =>
  `${count.toLocaleString("en-US")} ${count === 1 ? "certificate" : "certificates"}`;

const groupByReason = (reasons: string[]) => {
  const counts = new Map<string, number>();
  reasons.forEach((reason) => counts.set(reason, (counts.get(reason) ?? 0) + 1));
  return [...counts.entries()];
};

// Reads one region of one account. Never throws: every problem becomes the snapshot's completeness or a note. Starts no
// new request once `stopAt` passes.
export const readAcmPair = async (
  session: TAcmAccountSession,
  region: AWSRegion,
  stopAt: Date
): Promise<TAcmPairSnapshot> => {
  const base = { accountId: session.accountId, region, connectionId: session.connectionId };
  const logContext = `[connectionId=${session.connectionId}] [accountId=${session.accountId}] [region=${region}]`;
  const failed = (reason: string): TAcmPairSnapshot => ({
    ...base,
    certificates: [],
    completeness: { kind: "failed", reason },
    notes: []
  });
  // Once ACM answered here the region is on, so a refusal of the credentials is about the credentials.
  let regionAnswered = false;
  const areCredentialsLost = (error: unknown) => regionAnswered && isCredentialsRejectedError(error);
  const toReason = (error: unknown, action: string) => {
    logger.warn(error, `AWS ACM discovery ${action} failed ${logContext} [error=${errorName(error)}]`);
    if (areCredentialsLost(error)) return ACM_CREDENTIALS_REJECTED;
    return error instanceof AcmSessionExpiredError
      ? sessionExpiredReason(error, action, region)
      : mapAcmError(error, action, region);
  };

  if (crypto.isFipsModeEnabled() && !ACM_FIPS_REGIONS.includes(region)) return failed(ACM_NO_FIPS_ENDPOINT);
  if (new Date() >= stopAt) return failed(ACM_SCAN_TIME_LIMIT_REACHED);

  const acm = createPairClient(session, region);
  try {
    const arns = new Set<string>();
    const partialReasons: string[] = [];
    const notes: string[] = [];
    // Set once, by whichever comes first; no new describe or get starts after it, and calls in flight finish.
    let stopReason: string | undefined;
    let pages = 0;

    const listAll = async (filters: ListCertificatesCommandInput): Promise<TListingStop | undefined> => {
      const seenTokens = new Set<string>();
      let nextToken: string | undefined;
      pages = 0;
      do {
        if (pages >= MAX_ACM_LISTING_PAGES) return "page-limit";
        // eslint-disable-next-line no-await-in-loop
        const page = await acm.list({ ...filters, MaxItems: ACM_PAGE_SIZE, NextToken: nextToken });
        pages += 1;
        regionAnswered = true;
        for (const { CertificateArn: arn } of page.CertificateSummaryList ?? []) {
          if (arn && !arns.has(arn)) {
            if (arns.size >= MAX_ACM_CERTIFICATES_PER_PAIR) return "capped";
            arns.add(arn);
          }
        }
        nextToken = page.NextToken || undefined;
        if (nextToken && seenTokens.has(nextToken)) return "repeated-token";
        if (nextToken) seenTokens.add(nextToken);
      } while (nextToken);
      return undefined;
    };

    const describeStop = (stop: TListingStop) => {
      if (stop === "capped") {
        logger.warn(`AWS ACM discovery stopped listing at ${MAX_ACM_CERTIFICATES_PER_PAIR} certificates ${logContext}`);
        return `This region has more than ${MAX_ACM_CERTIFICATES_PER_PAIR.toLocaleString("en-US")} certificates, so Infisical read the first ${MAX_ACM_CERTIFICATES_PER_PAIR.toLocaleString("en-US")} and removed nothing.`;
      }
      if (stop === "page-limit") {
        logger.warn(`AWS ACM discovery stopped listing after ${MAX_ACM_LISTING_PAGES} pages ${logContext}`);
        return `AWS Certificate Manager's ListCertificates kept returning a next page after ${MAX_ACM_LISTING_PAGES} pages, so Infisical stopped listing and removed nothing.`;
      }
      return "AWS Certificate Manager returned the same page of certificates twice, so Infisical stopped listing and removed nothing.";
    };

    let listingStopped = false;
    try {
      const stop = await listAll(ACM_LISTING_FILTERS);
      if (stop) {
        partialReasons.push(describeStop(stop));
        listingStopped = true;
      }
    } catch (error) {
      if (!regionAnswered && isCredentialsRejectedError(error) && (await session.areCredentialsRejected())) {
        return failed(ACM_CREDENTIALS_REJECTED);
      }
      const reason = toReason(error, "acm:ListCertificates");
      if (arns.size === 0) return failed(reason);
      if (areCredentialsLost(error)) stopReason = reason;
      else partialReasons.push(`The certificates could not all be listed, so Infisical removed nothing. ${reason}`);
      listingStopped = true;
    }
    if (!listingStopped) {
      try {
        const stop = await listAll(ACM_N2_LISTING_FILTERS);
        if (stop) partialReasons.push(describeStop(stop));
      } catch (error) {
        const reason = toReason(error, "acm:ListCertificates (Amazon N2)");
        // ACM just accepted the same request without the Amazon N2 root types, so refusing the first page's input means
        // the region doesn't know those types and holds no such certificate.
        const isN2Unsupported = pages === 0 && INPUT_REFUSED_ERRORS.includes(errorName(error));
        if (areCredentialsLost(error)) stopReason = reason;
        else if (!isN2Unsupported) {
          partialReasons.push(`Amazon N2 certificates could not be listed, so Infisical removed nothing. ${reason}`);
        }
      }
    }

    const pairArns: string[] = [];
    let foreignCount = 0;
    arns.forEach((arn) => {
      const parsed = parseArn(arn);
      if (parsed?.accountId === session.accountId && parsed.region === region) pairArns.push(arn);
      else foreignCount += 1;
    });
    if (foreignCount > 0) {
      logger.warn(`AWS ACM discovery skipped certificates outside the region [count=${foreignCount}] ${logContext}`);
      partialReasons.push(
        `AWS Certificate Manager listed ${certificateCount(foreignCount)} from another account or region, which Infisical skipped.`
      );
    }

    const describeFailures: string[] = [];
    const downloadFailures: string[] = [];
    // Kept per operation: a successful describe says nothing about GetCertificate, which can fail on its own. A reply
    // missing what was asked for counts too, or a region of malformed replies would still call ACM for every
    // certificate.
    const consecutiveFailures = { describe: 0, get: 0 };
    const countFailure = (operation: "describe" | "get", stopMessage: () => string) => {
      consecutiveFailures[operation] += 1;
      if (consecutiveFailures[operation] < ACM_CONSECUTIVE_FAILURE_LIMIT) return;
      logger.warn(`AWS ACM discovery stopped reading after repeated failures ${logContext}`);
      stopReason ??= stopMessage();
    };
    const recordFailure = (error: unknown, operation: "describe" | "get") => {
      const reason = toReason(error, operation === "describe" ? "acm:DescribeCertificate" : "acm:GetCertificate");
      if (error instanceof AcmSessionExpiredError || areCredentialsLost(error)) {
        stopReason ??= reason;
        return reason;
      }
      // A denial mixed into an outage says nothing about whether ACM recovered, so only a success resets the count.
      // The per-certificate reason of a denial already tells the administrator what to fix, and waiting won't fix it.
      if (isAwsTransientError(error) || isUnresolvedHost(error)) {
        countFailure(operation, () =>
          isUnresolvedHost(error)
            ? `Infisical could not resolve AWS Certificate Manager's endpoint in this region on ${ACM_CONSECUTIVE_FAILURE_LIMIT} requests in a row, so it stopped reading its certificates and removed nothing.`
            : `AWS Certificate Manager kept failing in this region (${networkLabel(error)} on ${ACM_CONSECUTIVE_FAILURE_LIMIT} requests in a row), so Infisical stopped reading its certificates and removed nothing. The next scan reads this region again.`
        );
      }
      return reason;
    };

    const describe = async (arn: string): Promise<TDescribeOutcome> => {
      if (new Date() >= stopAt) stopReason ??= ACM_SCAN_TIME_LIMIT_REACHED;
      if (stopReason) return { kind: "stopped" };
      try {
        const detail = (await acm.describe(arn)).Certificate;
        if (!detail?.Status) {
          countFailure(
            "describe",
            () =>
              `AWS Certificate Manager's DescribeCertificate returned no status for ${ACM_CONSECUTIVE_FAILURE_LIMIT} certificates in a row, so Infisical stopped reading its certificates and removed nothing.`
          );
          return { kind: "unreadable", reason: ACM_NO_STATUS_REASON };
        }
        consecutiveFailures.describe = 0;
        if (!ACM_LISTED_STATUSES.includes(detail.Status)) return { kind: "gone" };
        return {
          kind: "present",
          domainName: detail.DomainName ?? null,
          inUseBy: detail.InUseBy ?? [],
          identity:
            detail.Serial && detail.NotBefore && detail.NotAfter
              ? { serialNumber: detail.Serial, notBefore: detail.NotBefore, notAfter: detail.NotAfter }
              : null,
          revocation:
            detail.Status === CertificateStatus.REVOKED
              ? {
                  revokedAt: detail.RevokedAt ?? null,
                  reason: toCrlReason(detail.RevocationReason),
                  bodyWithheld: false
                }
              : null
        };
      } catch (error) {
        if (errorName(error) === "ResourceNotFoundException") {
          consecutiveFailures.describe = 0;
          return { kind: "gone" };
        }
        const reason = recordFailure(error, "describe");
        return error instanceof AcmSessionExpiredError || areCredentialsLost(error)
          ? { kind: "stopped" }
          : { kind: "unreadable", reason };
      }
    };

    // Most certificates of a region share a few chains, and each reply carries its own copy.
    const chainPems = new Map<string, string>();
    const sharedChainPem = (chainPem: string) => {
      const known = chainPems.get(chainPem);
      if (known === undefined) chainPems.set(chainPem, chainPem);
      return known ?? chainPem;
    };

    const limit = pLimit(ACM_CERTIFICATE_CONCURRENCY);
    const read = await Promise.all(
      pairArns.map((arn) =>
        limit(async (): Promise<TAcmCertificate | null> => {
          const described = await describe(arn);
          if (described.kind === "unreadable") describeFailures.push(described.reason);
          if (described.kind !== "present") return null;

          const certificate: TAcmCertificate = {
            arn,
            domainName: described.domainName,
            inUseBy: described.inUseBy,
            identity: described.identity,
            revocation: described.revocation,
            pem: null,
            chainPem: null
          };
          // The region is partial once stopped, so a certificate without a body is kept for its rows.
          if (stopReason) return certificate;
          try {
            const body = await acm.get(arn);
            certificate.pem = body.Certificate ?? null;
            certificate.chainPem = body.CertificateChain ? sharedChainPem(body.CertificateChain) : null;
            if (certificate.pem) {
              consecutiveFailures.get = 0;
            } else if (certificate.revocation) {
              certificate.revocation.bodyWithheld = true;
            } else {
              downloadFailures.push("AWS Certificate Manager returned no certificate body.");
              countFailure(
                "get",
                () =>
                  `AWS Certificate Manager's GetCertificate returned no certificate body for ${ACM_CONSECUTIVE_FAILURE_LIMIT} certificates in a row, so Infisical stopped reading its certificates and removed nothing.`
              );
            }
          } catch (error) {
            if (certificate.revocation && BODY_WITHHELD_ERRORS.includes(errorName(error))) {
              certificate.revocation.bodyWithheld = true;
            } else {
              downloadFailures.push(recordFailure(error, "get"));
            }
          }
          return certificate;
        })
      )
    );

    if (stopReason) partialReasons.push(stopReason);
    groupByReason(describeFailures).forEach(([reason, count]) =>
      partialReasons.push(`${certificateCount(count)} could not be read. ${reason}`)
    );
    groupByReason(downloadFailures).forEach(([reason, count]) =>
      notes.push(
        `${certificateCount(count)} could not be downloaded, so ${count === 1 ? "it was" : "they were"} not imported. ${reason}`
      )
    );

    const certificates = read.filter((certificate): certificate is TAcmCertificate => certificate !== null);
    if (partialReasons.length > 0) {
      return { ...base, certificates, completeness: { kind: "partial", reason: partialReasons.join(" ") }, notes };
    }
    return { ...base, certificates, completeness: { kind: "complete" }, notes };
  } finally {
    acm.destroy();
  }
};

export const ACM_READER: TAcmReader = { openAcmAccountSession, readAcmPair };
