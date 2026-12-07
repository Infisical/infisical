import { z } from "zod";

import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TProjectPermissionService } from "@app/domains/platform/projects/ce/module";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { toIdSet } from "@app/lib/fn";
import { TCertManagerProjectResolverFactory } from "@app/services/cert-manager-instance/cert-manager-project-resolver";
import { CaAlertEvent, CERT_MANAGER_CA_RESOURCE_TYPE } from "@app/services/certificate-authority/ca-alert-events";
import { PkiAlertScope } from "@app/services/telemetry/telemetry-types";

import { TAlertPayload } from "../alert-channel-types";
import { durationToDays, expirySeverity, formatUtcDate, humanizeDays } from "../alert-format-fns";
import {
  ALERT_SCAN_LEAD_INTERVAL,
  AlertTriggerType,
  IScheduledAlertProvider,
  TAlertContext,
  TAlertFilters,
  TAlertPermissionInput,
  TAlertTelemetryInput,
  TFindScheduledTargetsInput
} from "../alert-types";
import {
  assertCertManagerAdminAlertPermission,
  assertCertManagerAlertChannelTypesAllowed,
  assertNoAlertResource,
  buildPkiAlertTelemetryEvent,
  expiryDedupWindowHours,
  ExpiryFieldsSchema,
  filterIdsSchema,
  formatIds,
  getScopeWideAlertWebhookSource,
  resolveCertManagerProjectId
} from "./cert-manager-alert-fns";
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
};

export const certManagerCaAlertProviderFactory = ({
  certManagerCaAlertDAL,
  projectPermissionService,
  licenseService,
  certManagerProjectResolver
}: TCertManagerCaAlertProviderDep): IScheduledAlertProvider<TCaAlertCertificate> => {
  const findScheduledTargets = async (input: TFindScheduledTargetsInput): Promise<TCaAlertCertificate[]> => {
    if (!input.projectId || input.resourceId || !input.alreadyAlerted?.channelIds.length) return [];
    const { alertBefore, caIds } = CaExpirationConditionSchema.parse(input.condition);

    return certManagerCaAlertDAL.findExpiringCas({
      projectId: input.projectId,
      caIds,
      alertBeforeInterval: `${durationToDays(alertBefore)} days`,
      leadInterval: ALERT_SCAN_LEAD_INTERVAL,
      asOf: input.asOf,
      alreadyAlerted: input.alreadyAlerted
    });
  };

  const buildViewUrl = async (alert: TAlertContext): Promise<string> =>
    `${getConfig().SITE_URL}/organizations/${alert.orgId}/cert-manager/certificate-authorities`;

  const buildPayload = (alert: TAlertContext, targets: TCaAlertCertificate[], viewUrl: string): TAlertPayload => {
    const { alertBefore } = alert.condition as { alertBefore: string };

    return {
      alert: {
        id: alert.id,
        name: alert.name,
        orgId: alert.orgId,
        ...(alert.projectId ? { projectId: alert.projectId } : {}),
        resourceType: alert.resourceType,
        condition: alertBefore,
        viewUrl
      },
      eventKey: CaAlertEvent.CertificateExpiry,
      eventLabel: "Expiration",
      webhookType: `com.infisical.${CaAlertEvent.CertificateExpiry}`,
      webhookSource: getScopeWideAlertWebhookSource({ alertId: alert.id }),
      resourceKind: "CA Certificate",
      resourceOwnerKind: "Certificate Manager",
      severity: expirySeverity(targets.map((target) => target.notAfter)),
      summary: `${targets.length} CA certificate${targets.length === 1 ? "" : "s"} expiring within ${humanizeDays(durationToDays(alertBefore))}`,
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
    };
  };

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
    if (!input.projectId) return;
    const { caIds = [] } = CaFilterSchema.parse(input.condition ?? {});

    const savedCaIds = toIdSet(parseFilters(input.previousCondition).caIds);
    const addedCaIds = caIds.filter((id) => !savedCaIds.has(id.toLowerCase()));
    if (!addedCaIds.length) return;

    const foundCaIds = toIdSet(await certManagerCaAlertDAL.findProjectInternalCaIds(input.projectId, addedCaIds));
    const missingCaIds = addedCaIds.filter((id) => !foundCaIds.has(id.toLowerCase()));
    if (missingCaIds.length) {
      throw new NotFoundError({
        message: `${missingCaIds.length === 1 ? "Internal certificate authority" : "Internal certificate authorities"} not found in Certificate Manager: ${formatIds(missingCaIds)}`
      });
    }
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

    const cas = projectId ? await certManagerCaAlertDAL.findCaNamesByIds(projectId, caIds) : [];
    const nameById = new Map(cas.map((ca) => [ca.id.toLowerCase(), ca.name]));

    return new Map(
      filtersByAlert.map((filters) => [
        filters.id,
        {
          certificateAuthorities: (filters.caIds ?? []).map((id) => ({
            id,
            name: nameById.get(id.toLowerCase()) ?? null
          }))
        }
      ])
    );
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
