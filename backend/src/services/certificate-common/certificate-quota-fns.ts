import { Knex } from "knex";

import { TCertManagerService } from "@app/domains/certificates/cert-manager/ce/module";
import { PlanLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import { KeyStorePrefixes, KeyStoreTtls, TKeyStoreFactory } from "@app/keystore/keystore";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { ResourceLimit, TResourceLimits } from "@app/lib/resource-limits";
import { TCertificateRequestDALFactory } from "@app/services/certificate-request/certificate-request-dal";
import { TCertificateDALFactory } from "@app/services/certificate/certificate-dal";
import { findEndOfRenewalChain } from "@app/services/certificate/certificate-fns";
import { CertStatus } from "@app/services/certificate/certificate-types";
import { TProjectDALFactory } from "@app/services/project/project-dal";

import { buildCertificateQuotaKey, certificateHasWildcard } from "./certificate-quota-key";
import { isInstanceWidePkiQuota, PKI_INSTANCE_QUOTA_SCOPE } from "./certificate-quota-scope";

type TQuotaCounts = { total: number; wildcard: number };

export type TCertificateQuotaDeps = {
  projectDAL: Pick<TProjectDALFactory, "findById">;
  licenseService: TLicenseService;
  certManagerService: TCertManagerService;
  keyStore: Pick<TKeyStoreFactory, "getItem" | "setItemWithExpiry" | "deleteItem">;
};

// The cache only saves a query, so a keystore failure degrades to the exact count rather than failing
// issuance. That keeps issuance dependent on Postgres alone, which it already needs to write the row.
// orgId is the cache scope: a root org id, or PKI_INSTANCE_QUOTA_SCOPE for an instance-wide count.
const $getQuotaCounts = async (orgId: string, deps: TCertificateQuotaDeps): Promise<TQuotaCounts> => {
  const totalKey = KeyStorePrefixes.PkiCertificateQuotaCount(orgId);
  const wildcardKey = KeyStorePrefixes.PkiWildcardCertificateQuotaCount(orgId);

  try {
    const [cachedTotal, cachedWildcard] = await Promise.all([
      deps.keyStore.getItem(totalKey),
      deps.keyStore.getItem(wildcardKey)
    ]);
    if (cachedTotal !== null && cachedWildcard !== null) {
      const total = Number(cachedTotal);
      const wildcard = Number(cachedWildcard);
      if (Number.isFinite(total) && Number.isFinite(wildcard)) return { total, wildcard };
    }
  } catch (error) {
    logger.error(error, `Failed to read certificate quota cache [orgId=${orgId}]`);
  }

  const counts = await deps.certManagerService.countActiveCertificateQuota(
    orgId === PKI_INSTANCE_QUOTA_SCOPE ? undefined : orgId
  );

  try {
    const ttl = KeyStoreTtls.PkiCertificateQuotaCountInSeconds;
    await Promise.all([
      deps.keyStore.setItemWithExpiry(totalKey, ttl, String(counts.total)),
      deps.keyStore.setItemWithExpiry(wildcardKey, ttl, String(counts.wildcard))
    ]);
  } catch (error) {
    logger.error(error, `Failed to write certificate quota cache [orgId=${orgId}]`);
  }

  return counts;
};

// Call once a certificate with a new quota key has actually been written. Drops the cached counts
// rather than incrementing them: incrementByWithExpiry re-sets the TTL on every call, so a steadily
// issuing org would roll the expiry forward indefinitely and never see a revocation or an expiry.
// Never throws, since a stale cache is cheaper than failing a certificate that was already granted.
export const recordNewCertificateQuotaKey = async (
  orgId: string,
  deps: Pick<TCertificateQuotaDeps, "keyStore">,
  isWildcard = false
): Promise<void> => {
  try {
    await deps.keyStore.deleteItem(KeyStorePrefixes.PkiCertificateQuotaCount(orgId));
    if (isWildcard) await deps.keyStore.deleteItem(KeyStorePrefixes.PkiWildcardCertificateQuotaCount(orgId));
  } catch (error) {
    logger.error(error, `Failed to reset certificate quota cache [orgId=${orgId}]`);
  }
};

// Nothing locks between this check and the insert, so the caps are commercial limits with bounded
// overshoot rather than hard boundaries.
export const assertCertificateQuota = async ({
  orgId,
  commonName,
  altNames,
  deps,
  isApprovedRequest = false,
  hasWildcard
}: {
  orgId: string;
  commonName?: string | null;
  altNames?: string | null;
  deps: TCertificateQuotaDeps;
  isApprovedRequest?: boolean;
  /** Set when the certificate holds names besides commonName and altNames (more than one CN). */
  hasWildcard?: boolean;
  // quotaOrgId is the scope the cache is keyed on: the tree root, or PKI_INSTANCE_QUOTA_SCOPE when the
  // caps count the whole instance. Callers must pass it back to recordNewCertificateQuotaKey rather
  // than their own orgId.
}): Promise<{ quotaKey: string; isNewQuotaKey: boolean; quotaOrgId: string; isWildcard: boolean }> => {
  const quotaKey = buildCertificateQuotaKey({ commonName, altNames });
  const isWildcard = hasWildcard ?? certificateHasWildcard({ commonName, altNames });
  const plan = await deps.licenseService.getPlan(orgId);
  const unlimited = { quotaKey, isNewQuotaKey: false, quotaOrgId: orgId, isWildcard };

  const hasWildcardCap = isWildcard && plan.isLimited(PlanLimit.WildcardCertificates);
  if (!plan.isLimited(PlanLimit.Certificates) && !hasWildcardCap) return unlimited;

  // Correctness, not an optimization: reissuing names already held in the counted scope cannot raise
  // either count, and this is what lets an org sitting at its cap keep renewing. Remove it and its
  // certs expire.
  const isInstanceWide = isInstanceWidePkiQuota(deps.licenseService);
  const keyStatus = await deps.certManagerService.getCertificateQuotaKeyStatus(
    isInstanceWide ? undefined : orgId,
    quotaKey
  );
  const isAlreadyActive = keyStatus.isActive;
  const quotaOrgId = isInstanceWide ? PKI_INSTANCE_QUOTA_SCOPE : await deps.certManagerService.resolveRootOrgId(orgId);
  // A certificate whose wildcard name isn't one of the names it is keyed by (an import with several
  // common names) can make an active ordinary key count as a wildcard, so it still faces the wildcard cap.
  const addsWildcardToActiveKey = isAlreadyActive && isWildcard && !keyStatus.hasWildcard;
  if (isAlreadyActive && !addsWildcardToActiveKey) return { quotaKey, isNewQuotaKey: false, quotaOrgId, isWildcard };
  const scopeNote = isInstanceWide ? " across this instance" : "";
  const holder = isInstanceWide ? "this instance" : "your organization";

  // 0 is how a plan says it has no wildcard support at all.
  if (isWildcard && plan.limit(PlanLimit.WildcardCertificates) === 0) {
    throw new BadRequestError({
      message: `Failed to issue certificate with a wildcard name due to plan restriction. Upgrade plan to issue wildcard certificates.`
    });
  }

  const counts = await $getQuotaCounts(quotaOrgId, deps);

  const refuse = (used: number, cap: number | null, subject: string) => {
    if (isApprovedRequest) {
      throw new BadRequestError({
        message: `This certificate request was approved, but ${holder} has since reached its plan limit of ${cap} ${subject} (${used} of ${cap} in use). Upgrade plan or revoke an unused certificate, then submit the request again.`
      });
    }
    throw new BadRequestError({
      message: `Failed to issue certificate due to plan limit reached (${used} of ${cap} ${subject}${scopeNote}). Upgrade plan to issue more certificates.`
    });
  };

  // Before the total, so the refusal names the limit the caller actually hit.
  if (isWildcard && plan.exceeds(PlanLimit.WildcardCertificates, counts.wildcard)) {
    refuse(counts.wildcard, plan.limit(PlanLimit.WildcardCertificates), "active wildcard certificates");
  }

  if (!addsWildcardToActiveKey && plan.exceeds(PlanLimit.Certificates, counts.total)) {
    refuse(counts.total, plan.limit(PlanLimit.Certificates), "active certificates");
  }

  return { quotaKey, isNewQuotaKey: true, quotaOrgId, isWildcard };
};

/** Same check for callers holding a projectId. Returns the orgId so usage can be recorded after the write. */
export const assertCertificateQuotaForProject = async ({
  projectId,
  commonName,
  altNames,
  deps,
  isApprovedRequest = false,
  hasWildcard
}: {
  projectId: string;
  commonName?: string | null;
  altNames?: string | null;
  deps: TCertificateQuotaDeps;
  isApprovedRequest?: boolean;
  hasWildcard?: boolean;
}): Promise<{ quotaKey: string; isNewQuotaKey: boolean; quotaOrgId: string; isWildcard: boolean }> => {
  const project = await deps.projectDAL.findById(projectId);
  if (!project) throw new NotFoundError({ message: `Project with ID '${projectId}' not found` });

  return assertCertificateQuota({ orgId: project.orgId, commonName, altNames, deps, isApprovedRequest, hasWildcard });
};

export const isLiveCertificate = (certificate: {
  status?: string | null;
  deletedAt?: Date | null;
  revokedAt?: Date | null;
  renewedByCertificateId?: string | null;
  notAfter: Date;
}) =>
  certificate.status === CertStatus.ACTIVE &&
  !certificate.deletedAt &&
  !certificate.revokedAt &&
  !certificate.renewedByCertificateId &&
  new Date(certificate.notAfter) > new Date();

export const replacesLiveCertificate = async (
  certificateDAL: Pick<TCertificateDALFactory, "findById" | "primaryNode">,
  originalCertificateId?: string | null
) => {
  if (!originalCertificateId) return false;
  const primary = certificateDAL.primaryNode();
  const replacedCertificateId = await findEndOfRenewalChain(certificateDAL, originalCertificateId, { tx: primary });
  const replaced = await certificateDAL.findById(replacedCertificateId, primary);
  return Boolean(replaced && isLiveCertificate(replaced));
};

export const assertCertificatesPerApplicationLimit = async ({
  resourceLimits,
  certificateDAL,
  projectId,
  applicationId,
  profileId,
  tx
}: {
  resourceLimits: TResourceLimits;
  certificateDAL: Pick<TCertificateDALFactory, "countByApplication" | "countByProfileWithoutApplication">;
  projectId: string;
  applicationId?: string | null;
  profileId?: string | null;
  tx?: Knex;
}) => {
  if (resourceLimits.max(ResourceLimit.PkiCertificatesPerApplication) === null) return;
  if (applicationId) {
    resourceLimits.assertWithin({
      limit: ResourceLimit.PkiCertificatesPerApplication,
      used: await certificateDAL.countByApplication(projectId, applicationId, tx),
      describe: (max) =>
        `This application already holds the maximum of ${max} active certificates. Revoke or delete certificates it no longer needs before issuing another.`
    });
    return;
  }
  if (!profileId) return;
  resourceLimits.assertWithin({
    limit: ResourceLimit.PkiCertificatesPerApplication,
    used: await certificateDAL.countByProfileWithoutApplication(projectId, profileId, tx),
    describe: (max) =>
      `This certificate profile already holds the maximum of ${max} active certificates outside an application. Revoke or delete certificates it no longer needs before issuing another.`
  });
};

export const assertPendingCertificateRequestsLimit = async ({
  resourceLimits,
  certificateRequestDAL,
  orgId,
  tx
}: {
  resourceLimits: TResourceLimits;
  certificateRequestDAL: Pick<TCertificateRequestDALFactory, "countPendingInOrgTree">;
  orgId: string;
  tx?: Knex;
}) => {
  if (resourceLimits.max(ResourceLimit.PkiPendingCertificateRequestsPerOrg) === null) return;
  resourceLimits.assertWithin({
    limit: ResourceLimit.PkiPendingCertificateRequestsPerOrg,
    used: await certificateRequestDAL.countPendingInOrgTree(orgId, tx),
    describe: (max) =>
      `Your organization already has the maximum of ${max} pending certificate requests. Wait for pending requests to be approved, rejected or completed before submitting another.`
  });
};
