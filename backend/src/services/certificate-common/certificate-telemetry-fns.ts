import { TTelemetryService } from "@app/domains/platform/telemetry-core/ce/module";
import { logger } from "@app/lib/logger";
import { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";
import { CertificateIssuanceOperation } from "@app/services/certificate-common/certificate-constants";
import { TProjectDALFactory } from "@app/services/project/project-dal";

export type TReportCertificateIssuedDTO = {
  telemetryService: Pick<TTelemetryService, "record">;
  projectId: string;
  enrollmentType: string;
  operation: CertificateIssuanceOperation;
  profileId?: string | null;
  applicationId?: string | null;
  orgId?: string;
  distinctId?: string;
  /** Only needed when `orgId` is not supplied. */
  projectDAL?: Pick<TProjectDALFactory, "findById">;
};

// Call only once the certificate exists — an order still pending validation is not an issuance.
export const reportCertificateIssued = async ({
  telemetryService,
  projectId,
  enrollmentType,
  operation,
  profileId,
  applicationId,
  orgId,
  distinctId,
  projectDAL
}: TReportCertificateIssuedDTO) => {
  try {
    const resolvedOrgId = orgId || (projectDAL ? (await projectDAL.findById(projectId))?.orgId : undefined);
    // orgId is non-nullable on a project, so this only happens if the project was deleted mid-issuance.
    if (!resolvedOrgId) {
      logger.warn(`Skipping certificate issuance telemetry, project not found [projectId=${projectId}]`);
      return;
    }

    await telemetryService.record({
      event: TelemetryEventType.IssueCert,
      distinctId: distinctId || `platform/${projectId}`,
      organizationId: resolvedOrgId,
      properties: {
        orgId: resolvedOrgId,
        projectId,
        profileId: profileId ?? undefined,
        applicationId: applicationId ?? undefined,
        enrollmentType,
        operation
      }
    });
  } catch (error) {
    logger.debug({ error }, "Failed to report certificate issuance telemetry");
  }
};
