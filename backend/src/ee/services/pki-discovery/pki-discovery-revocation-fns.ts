import { TCertificates } from "@app/db/schemas";
import {
  EventType,
  TAuditLogServiceFactory,
} from "@app/ee/services/audit-log/audit-log-types";
import { ActorType } from "@app/lib/auth/actor-types";
import { logger } from "@app/lib/logger";
import { CertificateChangeVia } from "@app/services/certificate-common/certificate-change-attribution";
import {
  CertificateApplicationAlertEvent,
  TCertificateAlertEventEmitter,
} from "@app/services/certificate/certificate-alert-events";
import { TCertificateDALFactory } from "@app/services/certificate/certificate-dal";
import { revocationReasonToCrlCode } from "@app/services/certificate/certificate-fns";
import {
  CertStatus,
  CrlReason,
} from "@app/services/certificate/certificate-types";
import { TPkiAlertV2QueueServiceFactory } from "@app/services/pki-alert-v2/pki-alert-v2-queue";
import { PkiAlertEventType } from "@app/services/pki-alert-v2/pki-alert-v2-types";

import { CertificateSource } from "./pki-discovery-types";

export type TRevocationAnnouncementDeps = {
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
  certificateAlertEventEmitter: Pick<TCertificateAlertEventEmitter, "notify">;
  pkiAlertV2Queue: Pick<
    TPkiAlertV2QueueServiceFactory,
    "queueCertificateEvent"
  >;
};

export type TCertificateRevocation = { revokedAt: Date; reason: CrlReason };

export const revokedCertificateFields = ({
  revokedAt,
  reason,
}: TCertificateRevocation) => ({
  status: CertStatus.REVOKED,
  revokedAt,
  revocationReason: revocationReasonToCrlCode(reason),
  revokedByActorType: ActorType.PLATFORM,
  revokedVia: CertificateChangeVia.CertificateAuthority,
});

// Revokes a certificate that was already in the inventory; one ACM revoked before it was imported is inserted as
// Revoked instead. Returns the certificate only when this call revoked it, so of several scans that read the same
// revocation, one announces it. Not routed through signerService.revokeWithCertificate, because no signer can hold a
// discovered certificate: a signer needs a stored private key or a certificate its own CA issued, and discovery saves
// neither.
export const revokeDiscoveredCertificate = async (
  certificateId: string,
  revocation: TCertificateRevocation,
  {
    certificateDAL,
  }: { certificateDAL: Pick<TCertificateDALFactory, "update"> },
): Promise<TCertificates | undefined> => {
  const [revoked] = await certificateDAL.update(
    {
      id: certificateId,
      source: CertificateSource.Discovered,
      deletedAt: null,
      $notEqual: { status: CertStatus.REVOKED },
    },
    revokedCertificateFields(revocation),
  );
  return revoked;
};

// Never throws: the revocation is already saved, so failing the scan over its audit event or alert would not undo it.
export const announceDiscoveredRevocation = async (
  certificate: Pick<
    TCertificates,
    "id" | "projectId" | "commonName" | "serialNumber" | "applicationId"
  >,
  reason: CrlReason,
  {
    auditLogService,
    certificateAlertEventEmitter,
    pkiAlertV2Queue,
  }: TRevocationAnnouncementDeps,
) => {
  const alert = {
    certificateId: certificate.id,
    projectId: certificate.projectId,
    applicationId: certificate.applicationId ?? null,
  };
  await certificateAlertEventEmitter.notify({
    ...alert,
    eventType: CertificateApplicationAlertEvent.Revocation,
  });

  try {
    await auditLogService.createAuditLog({
      projectId: certificate.projectId,
      actor: { type: ActorType.PLATFORM, metadata: {} },
      event: {
        type: EventType.REVOKE_CERT,
        metadata: {
          certId: certificate.id,
          cn: certificate.commonName,
          serialNumber: certificate.serialNumber,
          revocationReason: reason,
        },
      },
    });
  } catch (error) {
    logger.error(
      error,
      `Failed to audit a discovered certificate's revocation [certificateId=${certificate.id}] [projectId=${certificate.projectId}]`,
    );
  }

  try {
    await pkiAlertV2Queue.queueCertificateEvent({
      ...alert,
      eventType: PkiAlertEventType.REVOCATION,
    });
  } catch (error) {
    logger.error(
      error,
      `Failed to queue a discovered certificate's revocation alert [certificateId=${certificate.id}] [projectId=${certificate.projectId}]`,
    );
  }
};
