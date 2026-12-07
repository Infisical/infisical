import { z } from "zod";

import {
  ALERT_SCAN_LEAD_INTERVAL,
  AlertTriggerType,
  durationToDays,
  expirySeverity,
  formatUtcDate,
  humanizeDays,
  TAlertContext,
  TAlertDispatchService,
  TAlertFilters,
  TAlertPayload,
  TAlertPermissionInput,
  TAlertTelemetryInput,
  TFindScheduledTargetsInput,
  TScheduledAlertProvider
} from "@app/domains/platform/alerting/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TProjectPermissionService } from "@app/domains/platform/projects/ce/module";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { toIdSet } from "@app/lib/fn";
import { TCertManagerProjectResolverFactory } from "@app/services/cert-manager-instance/cert-manager-project-resolver";
import {
  assertCertManagerAdminAlertPermission,
  assertCertManagerAlertChannelTypesAllowed,
  assertNoAlertResource,
  buildPkiAlertTelemetryEvent,
  certificateDisplayName,
  expiryDedupWindowHours,
  ExpiryFieldsSchema,
  filterIdsSchema,
  formatIds,
  getScopeWideAlertWebhookSource,
  resolveCertManagerProjectId,
  splitAltNames
} from "@app/services/certificate/cert-manager-alert-fns";
import { CERT_MANAGER_SIGNER_RESOURCE_TYPE, SignerAlertEvent } from "@app/services/signer/signer-alert-events";
import { PkiAlertScope } from "@app/services/telemetry/telemetry-types";

import { TCertManagerSignerAlertDALFactory, TSignerAlertCertificate } from "./cert-manager-signer-alert-dal";

const SignerFilterSchema = z.object({ signerIds: filterIdsSchema("signerIds", "signer") });

const SignerExpirationConditionSchema = ExpiryFieldsSchema.merge(SignerFilterSchema).strict();

const parseFilters = (condition: unknown) => {
  const filters = SignerFilterSchema.safeParse(condition ?? {});
  return filters.success ? filters.data : {};
};

const assertNoResource = (resourceId?: string | null) =>
  assertNoAlertResource(
    resourceId,
    "Signer certificate expiration alerts aren't bound to a single signer. Remove resourceId, and use signerIds to narrow the alert to specific signers."
  );

const formatSigners = (signerNames: string[]) =>
  `${signerNames.length === 1 ? "signer" : "signers"} ${signerNames.map((name) => `'${name}'`).join(", ")}`;

export type TCertManagerSignerAlertProviderDep = {
  certManagerSignerAlertDAL: TCertManagerSignerAlertDALFactory;
  projectPermissionService: TProjectPermissionService;
  licenseService: TLicenseService;
  certManagerProjectResolver: Pick<TCertManagerProjectResolverFactory, "getActiveProjectId">;
  alertDispatchService: Pick<TAlertDispatchService, "listDeliveredTargets">;
};

export const certManagerSignerAlertProviderFactory = ({
  certManagerSignerAlertDAL,
  projectPermissionService,
  licenseService,
  certManagerProjectResolver,
  alertDispatchService
}: TCertManagerSignerAlertProviderDep): TScheduledAlertProvider<TSignerAlertCertificate> => {
  const findScheduledTargets = async (input: TFindScheduledTargetsInput): Promise<TSignerAlertCertificate[]> => {
    if (!input.projectId || input.resourceId || !input.alreadyAlerted?.channelIds.length) return [];
    const { alreadyAlerted } = input;
    const { alertBefore, signerIds } = SignerExpirationConditionSchema.parse(input.condition);

    return certManagerSignerAlertDAL.findExpiringSignerCertificates({
      projectId: input.projectId,
      signerIds,
      alertBeforeInterval: `${durationToDays(alertBefore)} days`,
      leadInterval: ALERT_SCAN_LEAD_INTERVAL,
      asOf: input.asOf,
      listDelivered: (certificateIds) =>
        alertDispatchService.listDeliveredTargets({ ...alreadyAlerted, targetIds: certificateIds })
    });
  };

  const buildViewUrl = async (alert: TAlertContext): Promise<string> =>
    `${getConfig().SITE_URL}/organizations/${alert.orgId}/cert-manager/code-signing`;

  const buildPayload = (alert: TAlertContext, targets: TSignerAlertCertificate[], viewUrl: string): TAlertPayload => {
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
      eventKey: SignerAlertEvent.CertificateExpiry,
      eventLabel: "Expiration",
      webhookType: `com.infisical.${SignerAlertEvent.CertificateExpiry}`,
      webhookSource: getScopeWideAlertWebhookSource({ alertId: alert.id }),
      resourceKind: "Signer Certificate",
      resourceOwnerKind: "Certificate Manager",
      severity: expirySeverity(targets.map((target) => target.notAfter)),
      summary: `${targets.length} signer certificate${targets.length === 1 ? "" : "s"} expiring within ${humanizeDays(durationToDays(alertBefore))}`,
      items: targets.map((certificate) => {
        const altNames = splitAltNames(certificate.altNames);
        return {
          id: certificate.id,
          title: certificateDisplayName(certificate),
          summary: `Certificate '${certificateDisplayName(certificate)}' of ${formatSigners(certificate.signerNames)} expires on ${formatUtcDate(certificate.notAfter)}`,
          severity: expirySeverity([certificate.notAfter]),
          fields: [
            {
              label: certificate.signerNames.length === 1 ? "Signer" : "Signers",
              value: certificate.signerNames.join(", ")
            },
            { label: "Serial Number", value: certificate.serialNumber },
            ...(altNames.length ? [{ label: "SANs", value: altNames.join(", ") }] : []),
            { label: "Expires", value: formatUtcDate(certificate.notAfter) }
          ],
          resource: {
            id: certificate.id,
            serialNumber: certificate.serialNumber,
            commonName: certificate.commonName,
            altNames,
            status: certificate.status,
            notBefore: certificate.notBefore.toISOString(),
            notAfter: certificate.notAfter.toISOString(),
            signerIds: certificate.signerIds,
            signerNames: certificate.signerNames
          }
        };
      })
    };
  };

  const assertPermission = async ({ action, projectId, resourceId, actor }: TAlertPermissionInput): Promise<void> => {
    if (!projectId) {
      throw new BadRequestError({ message: "Signer alerts must be created in Certificate Manager" });
    }
    assertNoResource(resourceId);

    await assertCertManagerAdminAlertPermission(
      projectPermissionService,
      { action, projectId, actor },
      "Signer certificate expiration alerts send certificate details from every signer, so only Certificate Manager admins can create or edit them."
    );
  };

  const assertConditionInScope = async (input: {
    projectId?: string | null;
    condition: unknown;
    previousCondition?: unknown;
  }): Promise<void> => {
    if (!input.projectId) return;
    const { signerIds = [] } = SignerFilterSchema.parse(input.condition ?? {});

    const savedSignerIds = toIdSet(parseFilters(input.previousCondition).signerIds);
    const addedSignerIds = signerIds.filter((id) => !savedSignerIds.has(id.toLowerCase()));
    if (!addedSignerIds.length) return;

    const foundSignerIds = toIdSet(
      await certManagerSignerAlertDAL.findProjectSignerIds(input.projectId, addedSignerIds)
    );
    const missingSignerIds = addedSignerIds.filter((id) => !foundSignerIds.has(id.toLowerCase()));
    if (missingSignerIds.length) {
      throw new NotFoundError({
        message: `${missingSignerIds.length === 1 ? "Signer" : "Signers"} not found in Certificate Manager: ${formatIds(missingSignerIds)}`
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
    const signerIds = [...new Set(filtersByAlert.flatMap((filters) => filters.signerIds ?? []))];

    const signers = projectId ? await certManagerSignerAlertDAL.findSignerNamesByIds(projectId, signerIds) : [];
    const nameById = new Map(signers.map((signer) => [signer.id.toLowerCase(), signer.name]));

    return new Map(
      filtersByAlert.map((filters) => [
        filters.id,
        {
          signers: (filters.signerIds ?? []).map((id) => ({ id, name: nameById.get(id.toLowerCase()) ?? null }))
        }
      ])
    );
  };

  const getTelemetryEvent = ({ action, orgId, projectId }: TAlertTelemetryInput) => {
    if (!projectId) return undefined;
    return buildPkiAlertTelemetryEvent(
      action,
      { orgId, projectId, alertScope: PkiAlertScope.CertificateManager },
      "signer-certificate-expiration"
    );
  };

  return {
    resourceType: CERT_MANAGER_SIGNER_RESOURCE_TYPE,
    sendsAlertDescription: true,
    supportsScopeWideAlerts: true,
    events: [
      {
        key: SignerAlertEvent.CertificateExpiry,
        triggerType: AlertTriggerType.Scheduled,
        conditionSchema: SignerExpirationConditionSchema
      }
    ],
    findScheduledTargets,
    buildViewUrl,
    buildPayload,
    targetId: (certificate) => certificate.id,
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
