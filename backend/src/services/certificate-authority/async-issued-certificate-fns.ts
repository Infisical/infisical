import { logger } from "@app/lib/logger";
import { TCertificateProfileDALFactory } from "@app/services/certificate-profile/certificate-profile-dal";
import { TCertificateDALFactory } from "@app/services/certificate/certificate-dal";

import {
  calculateFinalRenewBeforeDays,
  resolveEffectiveApiConfig
} from "../certificate-common/certificate-issuance-utils";
import { TCertificateSyncDALFactory } from "../certificate-sync/certificate-sync-dal";
import { certificateSpanToTtl } from "../certificate-v3/certificate-renewal-fns";
import { TApiEnrollmentConfigDALFactory } from "../enrollment-config/api-enrollment-config-dal";
import { TPkiApplicationProfileDALFactory } from "../pki-application/pki-application-profile-dal";
import { TPkiSyncDALFactory } from "../pki-sync/pki-sync-dal";
import { TPkiSyncQueueFactory } from "../pki-sync/pki-sync-queue";
import {
  addRenewedCertificateToSyncs,
  queueCertificateFilterReconcile,
  triggerAutoSyncForCertificate
} from "../pki-sync/pki-sync-utils";

export type TAsyncIssuedCertificateSettingsDeps = {
  certificateDAL: Pick<TCertificateDALFactory, "findById" | "updateById" | "primaryNode">;
  certificateProfileDAL?: Pick<TCertificateProfileDALFactory, "findByIdWithConfigs">;
  pkiApplicationProfileDAL?: Pick<TPkiApplicationProfileDALFactory, "findOneByApplicationAndProfile">;
  apiEnrollmentConfigDAL?: Pick<TApiEnrollmentConfigDALFactory, "findById">;
  certificateSyncDAL: Pick<
    TCertificateSyncDALFactory,
    "findPkiSyncIdsByCertificateId" | "addCertificates" | "findByPkiSyncAndCertificate" | "updateSyncMetadata"
  >;
  pkiSyncDAL: Pick<TPkiSyncDALFactory, "find">;
  pkiSyncQueue: Pick<TPkiSyncQueueFactory, "queuePkiSyncSyncCertificatesById" | "queuePkiSyncLinkMatchingCertificates">;
};

export const applyAsyncIssuedCertificateSettings = async (
  {
    certificateDAL,
    certificateProfileDAL,
    pkiApplicationProfileDAL,
    apiEnrollmentConfigDAL,
    certificateSyncDAL,
    pkiSyncDAL,
    pkiSyncQueue
  }: TAsyncIssuedCertificateSettingsDeps,
  {
    issuedCertificateId,
    applicationId,
    isRenewal,
    originalCertificateId,
    profileId,
    ttl,
    certificateRequestId
  }: {
    issuedCertificateId?: string | null;
    applicationId?: string | null;
    isRenewal?: boolean;
    originalCertificateId?: string | null;
    profileId?: string | null;
    ttl?: string;
    certificateRequestId?: string;
  }
): Promise<string | null> => {
  let scopedApplicationId: string | null = applicationId ?? null;
  try {
    if (!scopedApplicationId && isRenewal && originalCertificateId) {
      const orig = await certificateDAL.findById(originalCertificateId);
      scopedApplicationId = orig?.applicationId ?? null;
    }
    if (scopedApplicationId && issuedCertificateId) {
      await certificateDAL.updateById(issuedCertificateId, { applicationId: scopedApplicationId });
    }
  } catch (stampErr) {
    logger.warn(
      stampErr,
      `Failed to stamp applicationId on async-issued certificate [certificateRequestId=${certificateRequestId}]`
    );
  }

  try {
    if (scopedApplicationId && profileId && certificateProfileDAL && issuedCertificateId) {
      const profile = await certificateProfileDAL.findByIdWithConfigs(profileId);
      if (profile) {
        const effectiveApiConfig = await resolveEffectiveApiConfig({
          applicationId: scopedApplicationId,
          profileId,
          profileApiConfig: profile.apiConfig,
          pkiApplicationProfileDAL,
          apiEnrollmentConfigDAL
        });
        const cert = await certificateDAL.findById(issuedCertificateId, certificateDAL.primaryNode());
        if (cert && !cert.renewBeforeDays) {
          const finalRenewBeforeDays = calculateFinalRenewBeforeDays(
            { apiConfig: effectiveApiConfig },
            ttl ?? certificateSpanToTtl(new Date(cert.notBefore), new Date(cert.notAfter)),
            new Date(cert.notAfter)
          );
          if (finalRenewBeforeDays !== undefined) {
            await certificateDAL.updateById(issuedCertificateId, { renewBeforeDays: finalRenewBeforeDays });
          }
        }
      }
    }
  } catch (renewErr) {
    logger.warn(
      renewErr,
      `Failed to set renewBeforeDays on async-issued certificate [certificateRequestId=${certificateRequestId}]`
    );
  }

  try {
    if (isRenewal && originalCertificateId && issuedCertificateId) {
      await addRenewedCertificateToSyncs(originalCertificateId, issuedCertificateId, { certificateSyncDAL });
      await triggerAutoSyncForCertificate(issuedCertificateId, {
        certificateSyncDAL,
        pkiSyncDAL,
        pkiSyncQueue
      });
    }

    if (issuedCertificateId && scopedApplicationId) {
      await queueCertificateFilterReconcile(issuedCertificateId, scopedApplicationId, pkiSyncQueue);

      if (isRenewal && originalCertificateId) {
        await queueCertificateFilterReconcile(originalCertificateId, scopedApplicationId, pkiSyncQueue);
      }
    }
  } catch (syncErr) {
    logger.warn(
      syncErr,
      `Failed to link certificate to PKI syncs [isRenewal=${String(isRenewal)}] [originalCertificateId=${
        originalCertificateId ?? "none"
      }] [certificateRequestId=${certificateRequestId}]`
    );
  }

  return scopedApplicationId;
};
