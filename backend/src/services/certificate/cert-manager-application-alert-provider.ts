import { z } from "zod";

import {
  ApplicationPermissionSub,
  TApplicationPermissionService
} from "@app/domains/certificates/cert-manager/ce/module";
import {
  ALERT_SCAN_LEAD_INTERVAL,
  AlertTriggerType,
  durationToDays,
  TAlertContext,
  TAlertDispatchService,
  TAlertPermissionInput,
  TAlertTelemetryInput,
  TEventAlertProvider,
  TFindEventTargetsInput,
  TFindScheduledTargetsInput,
  TResourceAlertProvider,
  TScheduledAlertProvider
} from "@app/domains/platform/alerting/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import {
  CERT_MANAGER_APPLICATION_RESOURCE_TYPE,
  CertificateApplicationAlertEvent
} from "@app/services/certificate/certificate-alert-events";
import { PkiAlertScope } from "@app/services/telemetry/telemetry-types";

import {
  assertCertManagerAlertChannelTypesAllowed,
  buildCertificateAlertPayload,
  buildPkiAlertTelemetryEvent,
  CERT_MANAGER_ALERT_PERMISSION_ACTIONS,
  CERTIFICATE_ALERT_KIND_TELEMETRY_TYPES,
  CertificateAlertKind,
  expiryDedupWindowHours,
  ExpiryFieldsSchema
} from "./cert-manager-alert-fns";
import { TAlertCertificate, TCertManagerCertificateAlertDALFactory } from "./cert-manager-certificate-alert-dal";

const ALERT_KIND_BY_EVENT: Record<CertificateApplicationAlertEvent, CertificateAlertKind> = {
  [CertificateApplicationAlertEvent.Expiry]: CertificateAlertKind.Expiry,
  [CertificateApplicationAlertEvent.Issuance]: CertificateAlertKind.Issuance,
  [CertificateApplicationAlertEvent.Renewal]: CertificateAlertKind.Renewal,
  [CertificateApplicationAlertEvent.Revocation]: CertificateAlertKind.Revocation
};

const ExpirationConditionSchema = ExpiryFieldsSchema.strict();

const EventConditionSchema = z.object({}).strict().nullish();

const assertValidApplicationId = (applicationId: string) => {
  if (!z.string().uuid().safeParse(applicationId).success) {
    throw new BadRequestError({ message: `Invalid application ID '${applicationId}': must be a UUID` });
  }
};

export type TCertManagerApplicationAlertProviderDep = {
  certManagerCertificateAlertDAL: TCertManagerCertificateAlertDALFactory;
  applicationPermissionService: TApplicationPermissionService;
  licenseService: TLicenseService;
  alertDispatchService: Pick<TAlertDispatchService, "listDeliveredTargets">;
  recordDeliveryFailure?: TResourceAlertProvider["recordDeliveryFailure"];
};

export const certManagerApplicationAlertProviderFactory = ({
  certManagerCertificateAlertDAL,
  applicationPermissionService,
  licenseService,
  alertDispatchService,
  recordDeliveryFailure
}: TCertManagerApplicationAlertProviderDep): TScheduledAlertProvider<TAlertCertificate> &
  TEventAlertProvider<TAlertCertificate> => {
  const buildViewUrl = async (alert: TAlertContext): Promise<string> => {
    const base = `${getConfig().SITE_URL}/organizations/${alert.orgId}/cert-manager`;
    const application = alert.resourceId
      ? await certManagerCertificateAlertDAL.findApplicationById(alert.resourceId)
      : undefined;
    return application ? `${base}/applications/${encodeURIComponent(application.name)}` : `${base}/applications`;
  };

  const findScheduledTargets = async (input: TFindScheduledTargetsInput): Promise<TAlertCertificate[]> => {
    if (!input.projectId || !input.resourceId || !input.alreadyAlerted?.channelIds.length) return [];
    const { alreadyAlerted } = input;
    const { alertBefore } = ExpirationConditionSchema.parse(input.condition);

    return certManagerCertificateAlertDAL.findExpiringCertificates({
      projectId: input.projectId,
      applicationId: input.resourceId,
      alertBeforeInterval: `${durationToDays(alertBefore)} days`,
      leadInterval: ALERT_SCAN_LEAD_INTERVAL,
      asOf: input.asOf,
      listDelivered: (certificateIds) =>
        alertDispatchService.listDeliveredTargets({ ...alreadyAlerted, targetIds: certificateIds })
    });
  };

  const findEventTargets = async (input: TFindEventTargetsInput): Promise<TAlertCertificate[]> => {
    if (!input.projectId || !input.resourceId) return [];
    EventConditionSchema.parse(input.condition);

    return certManagerCertificateAlertDAL.findCertificatesByIds({
      projectId: input.projectId,
      applicationId: input.resourceId,
      certificateIds: input.targetIds
    });
  };

  const getWebhookSource = ({ alertId, resourceId }: { alertId: string; resourceId?: string | null }) =>
    resourceId ? `/applications/${resourceId}/alerts/${alertId}` : undefined;

  const getTelemetryEvent = ({ action, orgId, projectId, resourceId, eventType }: TAlertTelemetryInput) => {
    if (!projectId || !resourceId) return undefined;
    return buildPkiAlertTelemetryEvent(
      action,
      { orgId, projectId, applicationId: resourceId, alertScope: PkiAlertScope.Application },
      CERTIFICATE_ALERT_KIND_TELEMETRY_TYPES[ALERT_KIND_BY_EVENT[eventType as CertificateApplicationAlertEvent]]
    );
  };

  const buildPayload = (alert: TAlertContext, targets: TAlertCertificate[], viewUrl: string) =>
    buildCertificateAlertPayload({
      alert,
      targets,
      viewUrl,
      kind: ALERT_KIND_BY_EVENT[alert.eventType as CertificateApplicationAlertEvent],
      webhookSource: getWebhookSource({ alertId: alert.id, resourceId: alert.resourceId }),
      resourceOwnerKind: "Application",
      applicationName: targets[0]?.applicationName ?? null
    });

  const assertPermission = async ({ action, projectId, resourceId, actor }: TAlertPermissionInput): Promise<void> => {
    if (!projectId) {
      throw new BadRequestError({ message: "Certificate alerts must be created in Certificate Manager" });
    }

    if (!resourceId) {
      throw new BadRequestError({ message: "Application alerts require an application ID" });
    }

    assertValidApplicationId(resourceId);
    const permission = await applicationPermissionService.getApplicationPermission({
      actor,
      projectId,
      applicationId: resourceId
    });
    permission.assert({
      action: CERT_MANAGER_ALERT_PERMISSION_ACTIONS[action],
      subject: ApplicationPermissionSub.PkiAlerts
    });
  };

  const assertResourceInScope = async (input: {
    orgId: string;
    projectId?: string | null;
    resourceId?: string | null;
  }): Promise<void> => {
    if (!input.resourceId) return;
    assertValidApplicationId(input.resourceId);

    const application = await certManagerCertificateAlertDAL.findApplicationById(input.resourceId);
    if (!application || application.orgId !== input.orgId || application.projectId !== input.projectId) {
      throw new NotFoundError({
        message: `Application with ID '${input.resourceId}' not found in Certificate Manager`
      });
    }
  };

  const resolveProjectId = async ({ orgId, resourceId }: { orgId: string; resourceId?: string | null }) => {
    if (!resourceId) {
      throw new BadRequestError({ message: "Application alerts require an application ID" });
    }
    assertValidApplicationId(resourceId);
    const application = await certManagerCertificateAlertDAL.findApplicationById(resourceId);
    if (!application || application.orgId !== orgId) {
      throw new NotFoundError({ message: `Application with ID '${resourceId}' not found` });
    }
    return application.projectId;
  };

  return {
    resourceType: CERT_MANAGER_APPLICATION_RESOURCE_TYPE,
    supportsMultipleAlertsPerEvent: true,
    sendsAlertDescription: true,
    allowsOneEmailToAllRecipients: true,
    recordDeliveryFailure,
    events: [
      {
        key: CertificateApplicationAlertEvent.Expiry,
        triggerType: AlertTriggerType.Scheduled,
        conditionSchema: ExpirationConditionSchema
      },
      ...[
        CertificateApplicationAlertEvent.Issuance,
        CertificateApplicationAlertEvent.Renewal,
        CertificateApplicationAlertEvent.Revocation
      ].map((key) => ({
        key,
        triggerType: AlertTriggerType.Event,
        conditionSchema: EventConditionSchema
      }))
    ],
    findScheduledTargets,
    findEventTargets,
    buildViewUrl,
    buildPayload,
    getTelemetryEvent,
    targetId: (certificate) => certificate.id,
    dedupWindowHours: expiryDedupWindowHours,
    assertPermission,
    assertResourceInScope,
    assertChannelTypesAllowed: (input) => assertCertManagerAlertChannelTypesAllowed(licenseService, input),
    recipientPolicy: { atOrgScope: true, allowEmailAddresses: true },
    includeLastRun: true,
    getWebhookSource,
    resolveProjectId,
    getResourceNames: async ({ orgId, resourceIds }) =>
      new Map(
        (await certManagerCertificateAlertDAL.findApplicationNamesByIds(resourceIds, orgId)).map((app) => [
          app.id,
          app.name
        ])
      )
  };
};
