import RE2 from "re2";
import { v5 as uuidv5 } from "uuid";

import { crypto } from "@app/lib/crypto/cryptography";
import { BadRequestError } from "@app/lib/errors";

import {
  GCP_CAS_POOL_TIER_FROM_API,
  GCP_CAS_REQUEST_ID_NAMESPACE,
  GcpCasPoolTier
} from "./gcp-cas-certificate-authority-enums";

export const GCP_CAS_POOL_NAME_MAX_LENGTH = 256;

// Project ID (or project number), location, and the pool ID Google allows: [a-zA-Z0-9_-]{1,63}.
export const GCP_CAS_POOL_NAME_PATTERN = new RE2(
  "^projects/(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|[0-9]{1,20})/locations/[a-z][a-z0-9-]{0,61}[a-z0-9]/caPools/[a-zA-Z0-9_-]{1,63}$"
);

export const GCP_CAS_POOL_NAME_FORMAT_MESSAGE =
  "CA pool name must be the pool's full resource name, in the format projects/{project}/locations/{location}/caPools/{pool}, for example projects/my-project/locations/us-central1/caPools/my-pool.";

export const isValidGcpCasPoolName = (caPoolName: string) =>
  caPoolName.length <= GCP_CAS_POOL_NAME_MAX_LENGTH && GCP_CAS_POOL_NAME_PATTERN.test(caPoolName);

const GCP_CAS_CERTIFICATE_NAME_PATTERN = new RE2(
  "^projects/(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|[0-9]{1,20})/locations/[a-z][a-z0-9-]{0,61}[a-z0-9]/caPools/[a-zA-Z0-9_-]{1,63}/certificates/[a-zA-Z0-9_-]{1,63}$"
);

// The name is sent back to Google in a URL path, so only a well-formed one is used.
export const isValidGcpCasCertificateName = (certificateName: string) =>
  GCP_CAS_CERTIFICATE_NAME_PATTERN.test(certificateName);

export const getGcpCasProjectFromResourceName = (resourceName: string) => resourceName.split("/")[1] ?? "";

export const GCP_CAS_DEVOPS_REVOCATION_REFUSED_MESSAGE =
  "Certificates issued from a DevOps tier pool can't be revoked. Google Cloud CA Service supports revoking only in Enterprise tier pools.";

export const isGcpCasDevOpsConfiguration = (configuration: unknown) =>
  (configuration as { tier?: string } | null | undefined)?.tier === GcpCasPoolTier.DEVOPS;

export type TGcpCasPool = {
  name?: string;
  tier?: string;
  issuancePolicy?: {
    allowedIssuanceModes?: {
      allowCsrBasedIssuance?: boolean;
      allowConfigBasedIssuance?: boolean;
    };
  };
};

// Google leaves false booleans out of its JSON, so a pool that sets allowedIssuanceModes without
// allowConfigBasedIssuance: true refuses config-based issuance, which is the only mode Infisical uses.
export const resolveGcpCasPoolTier = (caPoolName: string, pool: TGcpCasPool): GcpCasPoolTier => {
  const tier = pool.tier ? GCP_CAS_POOL_TIER_FROM_API[pool.tier] : undefined;

  if (tier !== GcpCasPoolTier.ENTERPRISE && tier !== GcpCasPoolTier.DEVOPS) {
    throw new BadRequestError({
      message: `Google Cloud CA Service returned tier '${pool.tier ?? "unknown"}' for CA pool '${caPoolName}'. Only Enterprise and DevOps tier pools are supported.`
    });
  }

  const issuanceModes = pool.issuancePolicy?.allowedIssuanceModes;
  if (issuanceModes && issuanceModes.allowConfigBasedIssuance !== true) {
    throw new BadRequestError({
      message: `CA pool '${caPoolName}' does not allow config-based issuance, which Infisical uses to request certificates. In the pool's issuance policy, allow certificate requests that use a config (allowConfigBasedIssuance), then try again.`
    });
  }

  return tier;
};

const GCP_CAS_CERTIFICATE_ID_PATTERN = new RE2("^[a-zA-Z0-9_-]{1,63}$");
const GCP_CAS_CERTIFICATE_ID_PREFIX = "infisical-";

// Google keeps certificate IDs unique per location, so the same seed always maps to the same ID and a retry
// of one issuance cannot create a second certificate.
export const buildGcpCasCertificateId = (seed: string) => {
  const candidate = `${GCP_CAS_CERTIFICATE_ID_PREFIX}${seed}`;
  if (GCP_CAS_CERTIFICATE_ID_PATTERN.test(candidate)) return candidate;

  const digest = crypto.nativeCrypto.createHash("sha256").update(seed).digest("hex");
  return `${GCP_CAS_CERTIFICATE_ID_PREFIX}${digest.slice(0, 63 - GCP_CAS_CERTIFICATE_ID_PREFIX.length)}`;
};

export const buildGcpCasIssueRequestId = (seed: string) => uuidv5(`issue:${seed}`, GCP_CAS_REQUEST_ID_NAMESPACE);
