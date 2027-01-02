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
  TAlertFilters,
  TAlertPermissionInput,
  TAlertTelemetryInput,
  TEventAlertProvider,
  TFindEventTargetsInput,
  TFindScheduledTargetsInput,
  TResourceAlertProvider,
  TScheduledAlertProvider
} from "@app/domains/platform/alerting/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { PkiAlertScope } from "@app/domains/platform/telemetry-core/ce/module";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import {
  CERT_MANAGER_APPLICATION_RESOURCE_TYPE,
  CertificateApplicationAlertEvent,
  TCertificateLifecycleApplicationAlertEvent
} from "@app/services/certificate/certificate-alert-events";
import { TCertManagerPkiSyncAlertDALFactory } from "@app/services/pki-sync/cert-manager-pki-sync-alert-dal";
import {
  ApplicationPkiSyncFilterSchema,
  buildPkiSyncAlertPayload,
  toPkiSyncAlertTargets,
  TPkiSyncAlertTarget
} from "@app/services/pki-sync/cert-manager-pki-sync-alert-fns";

import {
  assertAddedFilterIdsExist,
  assertCertManagerAlertChannelTypesAllowed,
  buildCertificateAlertPayload,
  buildPkiAlertTelemetryEvent,
  CERT_MANAGER_ALERT_PERMISSION_ACTIONS,
  CERTIFICATE_ALERT_KIND_TELEMETRY_TYPES,
  CertificateAlertKind,
  expiryDedupWindowHours,
  ExpiryFieldsSchema,
  withFilterNames
} from "./cert-manager-alert-fns";
import { TAlertCertificate, TCertManagerCertificateAlertDALFactory } from "./cert-manager-certificate-alert-dal";

type TApplicationAlertTarget = TAlertCertificate | TPkiSyncAlertTarget;

const isPkiSyncAlertTarget = (target: TApplicationAlertTarget): target is TPkiSyncAlertTarget =>
  "destination" in target;

const ALERT_KIND_BY_EVENT: Record<TCertificateLifecycleApplicationAlertEvent, CertificateAlertKind> = {
  [CertificateApplicationAlertEvent.Expiry]: CertificateAlertKind.Expiry,
  [CertificateApplicationAlertEvent.Issuance]: CertificateAlertKind.Issuance,
  [CertificateApplicationAlertEvent.Renewal]: CertificateAlertKind.Renewal,
  [CertificateApplicationAlertEvent.Revocation]: CertificateAlertKind.Revocation
};

const ExpirationConditionSchema = ExpiryFieldsSchema.strict();

const EventConditionSchema = z.object({}).strict().nullish();

const SyncFailedConditionSchema = ApplicationPkiSyncFilterSchema.strict().nullish();

const parseSyncFilters = (condition: unknown) => {
  const filters = ApplicationPkiSyncFilterSchema.safeParse(condition ?? {});
  return filters.success ? filters.data : {};
};

const assertValidApplicationId = (applicationId: string) => {
  if (!z.string().uuid().safeParse(applicationId).success) {
    throw new BadRequestError({ message: `Invalid application ID '${applicationId}': must be a UUID` });
  }
};

export type TCertManagerApplicationAlertProviderDep = {
  certManagerCertificateAlertDAL: TCertManagerCertificateAlertDALFactory;
  certManagerPkiSyncAlertDAL: Pick<
    TCertManagerPkiSyncAlertDALFactory,
    "findSyncsByIds" | "findProjectSyncIds" | "findSyncNamesByIds"
  >;
  applicationPermissionService: TApplicationPermissionService;
  licenseService: TLicenseService;
  alertDispatchService: Pick<TAlertDispatchService, "listDeliveredTargets">;
  recordDeliveryFailure?: TResourceAlertProvider["recordDeliveryFailure"];
};

export const certManagerApplicationAlertProviderFactory = ({
  certManagerCertificateAlertDAL,
  certManagerPkiSyncAlertDAL,
  applicationPermissionService,
  licenseService,
  alertDispatchService,
  recordDeliveryFailure
}: TCertManagerApplicationAlertProviderDep): TScheduledAlertProvider<TApplicationAlertTarget> &
  TEventAlertProvider<TApplicationAlertTarget> => {
  const buildViewUrl = async (alert: TAlertContext): Promise<string> => {
    const base = `${getConfig().SITE_URL}/organizations/${alert.orgId}/cert-manager`;
    const application = alert.resourceId
      ? await certManagerCertificateAlertDAL.findApplicationById(alert.resourceId)
      : undefined;
    if (!application) return `${base}/applications`;
    const tab = alert.eventType === CertificateApplicationAlertEvent.SyncFailed ? "?selectedTab=syncs" : "";
    return `${base}/applications/${encodeURIComponent(application.name)}${tab}`;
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

  const findEventTargets = async (input: TFindEventTargetsInput): Promise<TApplicationAlertTarget[]> => {
    if (!input.projectId || !input.resourceId) return [];

    if (input.eventType === CertificateApplicationAlertEvent.SyncFailed) {
      const condition = SyncFailedConditionSchema.parse(input.condition);
      const syncs = await certManagerPkiSyncAlertDAL.findSyncsByIds({
        projectId: input.projectId,
        applicationId: input.resourceId,
        syncIds: input.targetIds,
        filterSyncIds: condition?.syncIds
      });
      return toPkiSyncAlertTargets(CertificateApplicationAlertEvent.SyncFailed, input.payload, syncs);
    }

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
    const alertType =
      eventType === CertificateApplicationAlertEvent.SyncFailed
        ? "certificate-sync-failure"
        : CERTIFICATE_ALERT_KIND_TELEMETRY_TYPES[
            ALERT_KIND_BY_EVENT[eventType as TCertificateLifecycleApplicationAlertEvent]
          ];
    return buildPkiAlertTelemetryEvent(
      action,
      { orgId, projectId, applicationId: resourceId, alertScope: PkiAlertScope.Application },
      alertType
    );
  };

  const buildPayload = (alert: TAlertContext, targets: TApplicationAlertTarget[], viewUrl: string) => {
    const webhookSource = getWebhookSource({ alertId: alert.id, resourceId: alert.resourceId });
    if (alert.eventType === CertificateApplicationAlertEvent.SyncFailed) {
      return buildPkiSyncAlertPayload({
        alert,
        targets: targets.filter(isPkiSyncAlertTarget),
        viewUrl,
        webhookSource,
        resourceOwnerKind: "Application"
      });
    }
    const certificates = targets.filter((target): target is TAlertCertificate => !isPkiSyncAlertTarget(target));
    return buildCertificateAlertPayload({
      alert,
      targets: certificates,
      viewUrl,
      kind: ALERT_KIND_BY_EVENT[alert.eventType as TCertificateLifecycleApplicationAlertEvent],
      webhookSource,
      resourceOwnerKind: "Application",
      applicationName: certificates[0]?.applicationName ?? null
    });
  };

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

  const assertConditionInScope = async (input: {
    projectId?: string | null;
    resourceId?: string | null;
    condition: unknown;
    previousCondition?: unknown;
  }): Promise<void> => {
    const { projectId, resourceId } = input;
    if (!projectId || !resourceId) return;
    const { syncIds } = parseSyncFilters(input.condition);
    if (!syncIds?.length) return;
    const previous = parseSyncFilters(input.previousCondition);
    await assertAddedFilterIdsExist([
      {
        ids: syncIds,
        savedIds: previous.syncIds,
        findExisting: (ids) => certManagerPkiSyncAlertDAL.findProjectSyncIds(projectId, ids, resourceId),
        notFound: { one: "Certificate sync", many: "Certificate syncs" },
        requireLiveOnChange: true
      }
    ]);
  };

  const getFilters = async ({
    projectId,
    alerts
  }: {
    orgId: string;
    projectId: string | null;
    alerts: { id: string; condition: unknown }[];
  }): Promise<Map<string, TAlertFilters>> => {
    const filtersByAlert = alerts.map((alert) => ({ id: alert.id, ...parseSyncFilters(alert.condition) }));
    const syncIds = [...new Set(filtersByAlert.flatMap((filters) => filters.syncIds ?? []))];
    const syncs =
      projectId && syncIds.length ? await certManagerPkiSyncAlertDAL.findSyncNamesByIds(projectId, syncIds) : [];
    const withNames = withFilterNames(syncs);

    return new Map<string, TAlertFilters>(
      filtersByAlert.map((filters): [string, TAlertFilters] => [
        filters.id,
        filters.syncIds?.length ? { certificateSyncs: withNames(filters.syncIds) } : {}
      ])
    );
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
      })),
      {
        key: CertificateApplicationAlertEvent.SyncFailed,
        triggerType: AlertTriggerType.Event,
        conditionSchema: SyncFailedConditionSchema
      }
    ],
    findScheduledTargets,
    findEventTargets,
    buildViewUrl,
    buildPayload,
    getTelemetryEvent,
    targetId: (target) => target.id,
    dedupWindowHours: expiryDedupWindowHours,
    assertPermission,
    assertResourceInScope,
    assertConditionInScope,
    assertChannelTypesAllowed: (input) => assertCertManagerAlertChannelTypesAllowed(licenseService, input),
    recipientPolicy: { atOrgScope: true, allowEmailAddresses: true },
    includeLastRun: true,
    getWebhookSource,
    getFilters,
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
