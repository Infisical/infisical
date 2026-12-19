import {
  ACMClient,
  CertificateKeyPairOrigin,
  CertificateStatus,
  DescribeCertificateCommand,
  GetCertificateCommand,
  KeyAlgorithm,
  ListCertificatesCommand,
  ListCertificatesCommandInput,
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
import { crypto } from "@app/lib/crypto/cryptography";
import { delay } from "@app/lib/delay";
import { BadRequestError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import {
  awsInstanceCredentialsMissingError,
  isAwsInstanceCredentialsMissing,
  isAwsThrottlingError
} from "@app/services/certificate-authority/certificate-authority-errors";

export const MAX_ACM_CERTIFICATES_PER_PAIR = 5000;
const ACM_PAGE_SIZE = 100;
const ACM_CERTIFICATE_CONCURRENCY = 5;

// ACM's own quotas per account and region (https://docs.aws.amazon.com/acm/latest/userguide/acm-limits.html). The SDK's
// adaptive retry absorbs what other callers of the same account spend.
export type TAcmRequestRates = { list: number; describe: number; get: number };
export const ACM_REQUEST_RATES: TAcmRequestRates = { list: 8, describe: 10, get: 10 };

// Plain ListCertificates returns only RSA_1024 and RSA_2048 certificates, and no ACME or Amazon N2 ones.
export const ACM_LISTED_STATUSES: CertificateStatus[] = [
  CertificateStatus.ISSUED,
  CertificateStatus.EXPIRED,
  CertificateStatus.INACTIVE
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
  "ca-west-1",
  AWSRegion.US_GOV_WEST_1,
  AWSRegion.US_GOV_EAST_1
];

const ACM_REQUEST_HANDLER = { connectionTimeout: 10_000, requestTimeout: 30_000 };
// The SDK's default handler has no request timeout, so an STS endpoint that never answers would hang the scan while
// it keeps renewing its connection slot.
const STS_OPTIONS = { stsRequestHandler: ACM_REQUEST_HANDLER };
const ACM_ACTIONS = "acm:ListCertificates, acm:DescribeCertificate and acm:GetCertificate";

export const ACM_REGION_NOT_ENABLED =
  "AWS rejected the connection's credentials in this region, so the region is likely not enabled for this account. Enable it in the account's AWS settings, or remove it from the job.";
export const ACM_NO_FIPS_ENDPOINT =
  "There is no ACM FIPS endpoint in this region, so a FIPS instance of Infisical can't read AWS Certificate Manager there.";

const REGION_NOT_ENABLED_ERRORS = ["UnrecognizedClientException", "OptInRequired", "InvalidClientTokenId"];
const ACCESS_DENIED_ERRORS = ["AccessDeniedException", "AccessDenied", "UnauthorizedOperation"];
const EXPIRED_TOKEN_ERRORS = ["ExpiredTokenException", "ExpiredToken"];
const TIMEOUT_ERRORS = ["TimeoutError", "RequestTimeout", "RequestTimeoutException"];
const NETWORK_ERROR_CODES = [
  "ENOTFOUND",
  "ECONNRESET",
  "ECONNREFUSED",
  "EPIPE",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN"
];
// STS errors that can be particular to the region asked, so the lookup tries the job's next region.
const REGION_SPECIFIC_STS_ERRORS = [...REGION_NOT_ENABLED_ERRORS, "RegionDisabledException", ...TIMEOUT_ERRORS];

export type TAcmCertificate = {
  arn: string;
  status: CertificateStatus;
  inUseBy: string[];
  // Null when GetCertificate failed: the certificate is then not imported, and its existing rows are only refreshed.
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
const errorCode = (error: unknown) =>
  stringField(error, "code") ?? (error instanceof Error ? stringField(error.cause, "code") : undefined);
const isExpiredTokenError = (error: unknown) => EXPIRED_TOKEN_ERRORS.includes(errorName(error));
const isNetworkError = (error: unknown) => {
  const code = errorCode(error);
  return (code !== undefined && NETWORK_ERROR_CODES.includes(code)) || TIMEOUT_ERRORS.includes(errorName(error));
};

// Never returns AWS's own text: denials name the calling principal and the role ARN.
export const mapAcmError = (error: unknown, action: string, region: AWSRegion): string => {
  const name = errorName(error);
  if (isAwsInstanceCredentialsMissing(error)) return awsInstanceCredentialsMissingError("AWS connection").message;
  if (REGION_NOT_ENABLED_ERRORS.includes(name)) return ACM_REGION_NOT_ENABLED;
  if (ACCESS_DENIED_ERRORS.includes(name)) {
    return `The connection is not allowed to call ${action} in this region (${name}). Grant ${ACM_ACTIONS} to the connection's IAM role or user.`;
  }
  if (EXPIRED_TOKEN_ERRORS.includes(name)) {
    return "The connection's AWS session expired during the read and could not be renewed. Try again later.";
  }
  if (error instanceof Error && isAwsThrottlingError(error)) {
    return "AWS limited requests to AWS Certificate Manager in this region, and Infisical stopped after retrying. Try again later.";
  }
  if (errorCode(error) === "ENOTFOUND" && crypto.isFipsModeEnabled() && !ACM_FIPS_REGIONS.includes(region)) {
    return ACM_NO_FIPS_ENDPOINT;
  }
  if (isNetworkError(error)) {
    return `Infisical could not reach AWS Certificate Manager in this region (${errorCode(error) ?? name}). The region is unreachable from Infisical; try again later.`;
  }
  if (stringField(error, "$fault") === "server") {
    return `AWS Certificate Manager returned a server error (${name}). Try again later.`;
  }
  return `AWS Certificate Manager refused ${action} (${name}).`;
};

const accountLookupError = (error: unknown, roleAssumed: boolean) => {
  if (isAwsInstanceCredentialsMissing(error)) return awsInstanceCredentialsMissingError("AWS connection");
  const name = errorName(error);
  if (isNetworkError(error)) {
    return new BadRequestError({
      message: `Infisical could not reach AWS STS in any of the job's regions (${errorCode(error) ?? name}). Try again later.`
    });
  }
  if (!roleAssumed) {
    return new BadRequestError({
      message: `AWS STS refused to let Infisical assume the AWS connection's role (${name}). Check the connection's credentials and the role's trust policy, then try again.`
    });
  }
  return new BadRequestError({
    message: `AWS STS could not confirm which account the AWS connection belongs to (${name}). Check the connection's credentials and allow sts:GetCallerIdentity, then try again.`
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
  let credentials: TAwsSessionCredentials | undefined;
  let accountId: string | undefined;
  let lastError: unknown;
  let roleRegion: AWSRegion | undefined;
  for (const region of regions) {
    try {
      if (!credentials) {
        // eslint-disable-next-line no-await-in-loop
        credentials = (await awsClient.getConfig(region, STS_OPTIONS)).credentials;
        roleRegion = region;
      }
      // eslint-disable-next-line no-await-in-loop
      accountId = await awsClient.getCallerAccountId(region, credentials);
      break;
    } catch (error) {
      lastError = error;
      logger.warn(
        error,
        `AWS ACM discovery account lookup failed [connectionId=${connection.id}] [region=${region}] [error=${errorName(error)}]`
      );
      if (isAwsInstanceCredentialsMissing(error)) break;
      if (!REGION_SPECIFIC_STS_ERRORS.includes(errorName(error)) && !isNetworkError(error)) break;
    }
  }
  if (!accountId || !credentials || !roleRegion) throw accountLookupError(lastError, Boolean(credentials));

  let current = { credentials, generation: 0 };
  let renewal: Promise<void> | undefined;
  // The region whose STS issued the session; an earlier job region may refuse the role (a GovCloud connection).
  const renewalRegion = roleRegion;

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
        requestHandler: ACM_REQUEST_HANDLER
      }),
      generation: current.generation
    }),
    renew: async (generation) => {
      if (current.generation > generation) return;
      renewal ??= awsClient
        .getConfig(renewalRegion, STS_OPTIONS)
        .then((config) => {
          current = { credentials: config.credentials, generation: current.generation + 1 };
        })
        .finally(() => {
          renewal = undefined;
        });
      await renewal;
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
  constructor(readonly expiredError: unknown) {
    super("The AWS session expired twice in one region");
    this.name = "AcmSessionExpiredError";
  }
}

// Renews the connection's session once per region on an expired token; requests already in flight on the old session
// retry on the renewed one. An expiry on the renewed session ends the read.
const createPairClient = (session: TAcmAccountSession, region: AWSRegion, rates: TAcmRequestRates) => {
  let current = session.createClient(region);
  const clients = [current.client];
  let renewal: { from: TAcmSessionClient; done: Promise<void> } | undefined;
  const pace = { list: createPacer(rates.list), describe: createPacer(rates.describe), get: createPacer(rates.get) };

  const renewFrom = async (expired: TAcmSessionClient, expiredError: unknown) => {
    try {
      await session.renew(expired.generation);
    } catch (renewError) {
      logger.warn(renewError, `AWS ACM discovery could not renew the session [connectionId=${session.connectionId}]`);
      throw new AcmSessionExpiredError(expiredError);
    }
    current = session.createClient(region);
    clients.push(current.client);
  };

  const send = async <T>(operation: keyof TAcmRequestRates, call: (client: ACMClient) => Promise<T>): Promise<T> => {
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      await pace[operation]();
      const used = current;
      try {
        // eslint-disable-next-line no-await-in-loop
        return await call(used.client);
      } catch (error) {
        if (!isExpiredTokenError(error)) throw error;
        if (used === current) {
          if (!renewal) renewal = { from: used, done: renewFrom(used, error) };
          else if (renewal.from !== used) throw new AcmSessionExpiredError(error);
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

type TListingStop = "capped" | "repeated-token";

const countLabel = (count: number, noun: string) => `${count.toLocaleString("en-US")} ${noun}${count === 1 ? "" : "s"}`;

const groupByReason = (reasons: string[]) => {
  const counts = new Map<string, number>();
  reasons.forEach((reason) => counts.set(reason, (counts.get(reason) ?? 0) + 1));
  return [...counts.entries()];
};

// Reads one region of one account. Never throws: every problem becomes the snapshot's completeness or a note.
export const readAcmPair = async (
  session: TAcmAccountSession,
  region: AWSRegion,
  { requestRates = ACM_REQUEST_RATES }: { requestRates?: TAcmRequestRates } = {}
): Promise<TAcmPairSnapshot> => {
  const base = { accountId: session.accountId, region, connectionId: session.connectionId };
  const logContext = `[connectionId=${session.connectionId}] [accountId=${session.accountId}] [region=${region}]`;
  const failed = (reason: string): TAcmPairSnapshot => ({
    ...base,
    certificates: [],
    completeness: { kind: "failed", reason },
    notes: []
  });
  const toReason = (error: unknown, action: string) => {
    logger.warn(error, `AWS ACM discovery ${action} failed ${logContext} [error=${errorName(error)}]`);
    return mapAcmError(error instanceof AcmSessionExpiredError ? error.expiredError : error, action, region);
  };

  if (crypto.isFipsModeEnabled() && !ACM_FIPS_REGIONS.includes(region)) return failed(ACM_NO_FIPS_ENDPOINT);

  const acm = createPairClient(session, region, requestRates);
  try {
    const arns = new Set<string>();
    const partialReasons: string[] = [];
    const notes: string[] = [];

    const listAll = async (filters: ListCertificatesCommandInput): Promise<TListingStop | undefined> => {
      const seenTokens = new Set<string>();
      let nextToken: string | undefined;
      do {
        // eslint-disable-next-line no-await-in-loop
        const page = await acm.list({ ...filters, MaxItems: ACM_PAGE_SIZE, NextToken: nextToken });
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
      const reason = toReason(error, "acm:ListCertificates");
      if (arns.size === 0) return failed(reason);
      partialReasons.push(`The certificates could not all be listed. ${reason}`);
      listingStopped = true;
    }
    if (!listingStopped) {
      try {
        const stop = await listAll(ACM_N2_LISTING_FILTERS);
        if (stop) partialReasons.push(describeStop(stop));
      } catch (error) {
        partialReasons.push(
          `Amazon N2 certificates could not be listed. ${toReason(error, "acm:ListCertificates (Amazon N2)")}`
        );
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
        `AWS Certificate Manager listed ${countLabel(foreignCount, "certificate")} from another account or region, which Infisical skipped.`
      );
    }

    const describeFailures: string[] = [];
    const downloadFailures: string[] = [];
    let sessionExpired: string | undefined;
    const limit = pLimit(ACM_CERTIFICATE_CONCURRENCY);
    const read = await Promise.all(
      pairArns.map((arn) =>
        limit(async (): Promise<TAcmCertificate | null> => {
          if (sessionExpired) return null;
          let detail;
          try {
            detail = (await acm.describe(arn)).Certificate;
          } catch (error) {
            if (errorName(error) === "ResourceNotFoundException") return null;
            const reason = toReason(error, "acm:DescribeCertificate");
            if (error instanceof AcmSessionExpiredError) sessionExpired = reason;
            else describeFailures.push(reason);
            return null;
          }
          // Deleted or revoked since the listing: it is gone from what ACM holds now.
          if (!detail?.Status || !ACM_LISTED_STATUSES.includes(detail.Status)) return null;

          let pem: string | null = null;
          let chainPem: string | null = null;
          try {
            const body = await acm.get(arn);
            pem = body.Certificate ?? null;
            chainPem = body.CertificateChain ?? null;
            if (!pem) downloadFailures.push("AWS Certificate Manager returned no certificate body.");
          } catch (error) {
            const reason = toReason(error, "acm:GetCertificate");
            if (error instanceof AcmSessionExpiredError) sessionExpired = reason;
            downloadFailures.push(reason);
          }
          return { arn, status: detail.Status, inUseBy: detail.InUseBy ?? [], pem, chainPem };
        })
      )
    );

    if (sessionExpired) partialReasons.push(sessionExpired);
    groupByReason(describeFailures).forEach(([reason, count]) =>
      partialReasons.push(`${countLabel(count, "certificate")} could not be read. ${reason}`)
    );
    groupByReason(downloadFailures).forEach(([reason, count]) =>
      notes.push(`${countLabel(count, "certificate")} could not be downloaded, so they were not imported. ${reason}`)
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
