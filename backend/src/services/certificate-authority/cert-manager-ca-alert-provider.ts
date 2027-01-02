import { z } from "zod";

import {
  ALERT_SCAN_LEAD_INTERVAL,
  AlertTriggerType,
  durationToDays,
  expirySeverity,
  formatUtcDate,
  TAlertContext,
  TAlertDispatchService,
  TAlertFilters,
  TAlertPayload,
  TAlertPermissionInput,
  TAlertTelemetryInput,
  TFindScheduledTargetsInput,
  TResourceAlertProvider,
  TScheduledAlertProvider
} from "@app/domains/platform/alerting/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TProjectPermissionService } from "@app/domains/platform/projects/ce/module";
import { PkiAlertScope } from "@app/domains/platform/telemetry-core/ce/module";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError } from "@app/lib/errors";
import { TCertManagerProjectResolverFactory } from "@app/services/cert-manager-instance/cert-manager-project-resolver";
import {
  assertAddedFilterIdsExist,
  assertCertManagerAdminAlertPermission,
  assertCertManagerAlertChannelTypesAllowed,
  assertNoAlertResource,
  buildPkiAlertTelemetryEvent,
  buildScopeWideExpiryPayload,
  expiryDedupWindowHours,
  ExpiryFieldsSchema,
  filterIdsSchema,
  getScopeWideAlertWebhookSource,
  resolveCertManagerProjectId,
  withFilterNames
} from "@app/services/certificate/cert-manager-alert-fns";

import { CaAlertEvent, CERT_MANAGER_CA_RESOURCE_TYPE } from "./ca-alert-events";
import { TCaAlertCertificate, TCertManagerCaAlertDALFactory } from "./cert-manager-ca-alert-dal";

const CaFilterSchema = z.object({ caIds: filterIdsSchema("caIds", "CA") });

const CaExpirationConditionSchema = ExpiryFieldsSchema.merge(CaFilterSchema).strict();

const parseFilters = (condition: unknown) => {
  const filters = CaFilterSchema.safeParse(condition ?? {});
  return filters.success ? filters.data : {};
};

const assertNoResource = (resourceId?: string | null) =>
  assertNoAlertResource(
    resourceId,
    "CA certificate expiration alerts aren't bound to a single certificate authority. Remove resourceId, and use caIds to narrow the alert to specific certificate authorities."
  );

export type TCertManagerCaAlertProviderDep = {
  certManagerCaAlertDAL: TCertManagerCaAlertDALFactory;
  projectPermissionService: TProjectPermissionService;
  licenseService: TLicenseService;
  certManagerProjectResolver: Pick<TCertManagerProjectResolverFactory, "getActiveProjectId">;
  alertDispatchService: Pick<TAlertDispatchService, "listDeliveredTargets">;
  recordDeliveryFailure?: TResourceAlertProvider["recordDeliveryFailure"];
};

export const certManagerCaAlertProviderFactory = ({
  certManagerCaAlertDAL,
  projectPermissionService,
  licenseService,
  certManagerProjectResolver,
  alertDispatchService,
  recordDeliveryFailure
}: TCertManagerCaAlertProviderDep): TScheduledAlertProvider<TCaAlertCertificate> => {
  const findScheduledTargets = async (input: TFindScheduledTargetsInput): Promise<TCaAlertCertificate[]> => {
    if (!input.projectId || input.resourceId || !input.alreadyAlerted?.channelIds.length) return [];
    const { alreadyAlerted } = input;
    const { alertBefore, caIds } = CaExpirationConditionSchema.parse(input.condition);

    return certManagerCaAlertDAL.findExpiringCas({
      projectId: input.projectId,
      caIds,
      alertBeforeInterval: `${durationToDays(alertBefore)} days`,
      leadInterval: ALERT_SCAN_LEAD_INTERVAL,
      asOf: input.asOf,
      listDelivered: (certificateIds) =>
        alertDispatchService.listDeliveredTargets({ ...alreadyAlerted, targetIds: certificateIds })
    });
  };

  const buildViewUrl = async (alert: TAlertContext): Promise<string> =>
    `${getConfig().SITE_URL}/organizations/${alert.orgId}/cert-manager/certificate-authorities`;

  const buildPayload = (alert: TAlertContext, targets: TCaAlertCertificate[], viewUrl: string): TAlertPayload =>
    buildScopeWideExpiryPayload({
      alert,
      viewUrl,
      eventKey: CaAlertEvent.CertificateExpiry,
      resourceKind: "CA Certificate",
      noun: { one: "CA certificate", many: "CA certificates" },
      notAfters: targets.map((target) => target.notAfter),
      items: targets.map((ca) => ({
        id: ca.certificateId,
        title: ca.name,
        summary: `Certificate of CA '${ca.name}' expires on ${formatUtcDate(ca.notAfter)}`,
        severity: expirySeverity([ca.notAfter]),
        url: `${getConfig().SITE_URL}/organizations/${alert.orgId}/cert-manager/ca/${ca.id}`,
        fields: [
          ...(ca.commonName ? [{ label: "Common Name", value: ca.commonName }] : []),
          ...(ca.serialNumber ? [{ label: "Serial Number", value: ca.serialNumber }] : []),
          { label: "Expires", value: formatUtcDate(ca.notAfter) }
        ],
        resource: {
          id: ca.id,
          certificateId: ca.certificateId,
          name: ca.name,
          type: ca.type,
          status: ca.status,
          commonName: ca.commonName,
          serialNumber: ca.serialNumber,
          notBefore: ca.notBefore.toISOString(),
          notAfter: ca.notAfter.toISOString()
        }
      }))
    });

  const assertPermission = async ({ action, projectId, resourceId, actor }: TAlertPermissionInput): Promise<void> => {
    if (!projectId) {
      throw new BadRequestError({ message: "CA certificate expiration alerts must be created in Certificate Manager" });
    }
    assertNoResource(resourceId);

    await assertCertManagerAdminAlertPermission(
      projectPermissionService,
      { action, projectId, actor },
      "CA certificate expiration alerts send details of every certificate authority, so only Certificate Manager admins can create or edit them."
    );
  };

  const assertConditionInScope = async (input: {
    projectId?: string | null;
    condition: unknown;
    previousCondition?: unknown;
  }): Promise<void> => {
    const { projectId } = input;
    if (!projectId) return;
    const { caIds } = CaFilterSchema.parse(input.condition ?? {});
    await assertAddedFilterIdsExist([
      {
        ids: caIds,
        savedIds: parseFilters(input.previousCondition).caIds,
        findExisting: (ids) => certManagerCaAlertDAL.findProjectInternalCaIds(projectId, ids),
        notFound: { one: "Internal certificate authority", many: "Internal certificate authorities" }
      }
    ]);
  };

  const getFilters = async ({
    projectId,
    alerts
  }: {
    projectId: string | null;
    alerts: { id: string; condition: unknown }[];
  }): Promise<Map<string, TAlertFilters>> => {
    const filtersByAlert = alerts.map((alert) => ({ id: alert.id, ...parseFilters(alert.condition) }));
    const caIds = [...new Set(filtersByAlert.flatMap((filters) => filters.caIds ?? []))];

    const withNames = withFilterNames(projectId ? await certManagerCaAlertDAL.findCaNamesByIds(projectId, caIds) : []);

    return new Map(filtersByAlert.map((filters) => [filters.id, { certificateAuthorities: withNames(filters.caIds) }]));
  };

  const getTelemetryEvent = ({ action, orgId, projectId }: TAlertTelemetryInput) => {
    if (!projectId) return undefined;
    return buildPkiAlertTelemetryEvent(
      action,
      { orgId, projectId, alertScope: PkiAlertScope.CertificateManager },
      "ca-certificate-expiration"
    );
  };

  return {
    resourceType: CERT_MANAGER_CA_RESOURCE_TYPE,
    sendsAlertDescription: true,
    allowsOneEmailToAllRecipients: true,
    recordDeliveryFailure,
    supportsScopeWideAlerts: true,
    events: [
      {
        key: CaAlertEvent.CertificateExpiry,
        triggerType: AlertTriggerType.Scheduled,
        conditionSchema: CaExpirationConditionSchema
      }
    ],
    findScheduledTargets,
    buildViewUrl,
    buildPayload,
    targetId: (ca) => ca.certificateId,
    dedupWindowHours: expiryDedupWindowHours,
    assertPermission,
    assertResourceInScope: async ({ resourceId }) => assertNoResource(resourceId),
    assertConditionInScope,
    assertChannelTypesAllowed: (input) => assertCertManagerAlertChannelTypesAllowed(licenseService, input),
    recipientPolicy: { atOrgScope: true, allowEmailAddresses: true },
    includeLastRun: true,
    getWebhookSource: getScopeWideAlertWebhookSource,
    getFilters,
    getTelemetryEvent,
    resolveProjectId: async ({ orgId, resourceId }) => {
      assertNoResource(resourceId);
      return resolveCertManagerProjectId(certManagerProjectResolver, orgId);
    }
  };
};
