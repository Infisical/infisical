import {
  AlertTriggerType,
  TAlertContext,
  TAlertFilters,
  TAlertPermissionInput,
  TAlertTelemetryInput,
  TEventAlertProvider,
  TFindEventTargetsInput,
  TResourceAlertProvider
} from "@app/domains/platform/alerting/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TProjectPermissionService } from "@app/domains/platform/projects/ce/module";
import { PkiAlertScope } from "@app/domains/platform/telemetry-core/ce/module";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError } from "@app/lib/errors";
import { toIdSet } from "@app/lib/fn";
import { TCertManagerProjectResolverFactory } from "@app/services/cert-manager-instance/cert-manager-project-resolver";
import {
  assertAddedFilterIdsExist,
  assertCertManagerAdminAlertPermission,
  assertCertManagerAlertChannelTypesAllowed,
  assertNoAlertResource,
  buildPkiAlertTelemetryEvent,
  getScopeWideAlertWebhookSource,
  resolveCertManagerProjectId,
  withFilterNames
} from "@app/services/certificate/cert-manager-alert-fns";
import { TCertManagerCertificateAlertDALFactory } from "@app/services/certificate/cert-manager-certificate-alert-dal";
import {
  CERT_MANAGER_APPLICATION_RESOURCE_TYPE,
  CertificateApplicationAlertEvent
} from "@app/services/certificate/certificate-alert-events";

import { TCertManagerPkiSyncAlertDALFactory } from "./cert-manager-pki-sync-alert-dal";
import {
  buildPkiSyncAlertPayload,
  PkiSyncFilterSchema,
  toPkiSyncAlertTargets,
  TPkiSyncAlertTarget
} from "./cert-manager-pki-sync-alert-fns";
import { CERT_MANAGER_PKI_SYNC_RESOURCE_TYPE, PkiSyncAlertEvent } from "./pki-sync-alert-events";

const PkiSyncConditionSchema = PkiSyncFilterSchema.strict().nullish();

const parseFilters = (condition: unknown) => {
  const filters = PkiSyncFilterSchema.safeParse(condition ?? {});
  return filters.success ? filters.data : {};
};

const assertNoResource = (resourceId?: string | null) =>
  assertNoAlertResource(
    resourceId,
    "Certificate sync failure alerts at Certificate Manager scope aren't bound to a single resource. Remove resourceId, and use applicationIds or syncIds to narrow the alert."
  );

export type TCertManagerPkiSyncAlertProviderDep = {
  certManagerPkiSyncAlertDAL: TCertManagerPkiSyncAlertDALFactory;
  certManagerCertificateAlertDAL: Pick<
    TCertManagerCertificateAlertDALFactory,
    "findProjectApplicationIds" | "findApplicationNamesByIds"
  >;
  projectPermissionService: TProjectPermissionService;
  licenseService: TLicenseService;
  certManagerProjectResolver: Pick<TCertManagerProjectResolverFactory, "getActiveProjectId">;
  recordDeliveryFailure?: TResourceAlertProvider["recordDeliveryFailure"];
};

export const certManagerPkiSyncAlertProviderFactory = ({
  certManagerPkiSyncAlertDAL,
  certManagerCertificateAlertDAL,
  projectPermissionService,
  licenseService,
  certManagerProjectResolver,
  recordDeliveryFailure
}: TCertManagerPkiSyncAlertProviderDep): TEventAlertProvider<TPkiSyncAlertTarget> => {
  const buildViewUrl = async (alert: TAlertContext): Promise<string> =>
    `${getConfig().SITE_URL}/organizations/${alert.orgId}/cert-manager/integrations`;

  const findEventTargets = async (input: TFindEventTargetsInput): Promise<TPkiSyncAlertTarget[]> => {
    if (!input.projectId || input.resourceId) return [];
    const condition = PkiSyncConditionSchema.parse(input.condition);

    const syncs = await certManagerPkiSyncAlertDAL.findSyncsByIds({
      projectId: input.projectId,
      syncIds: input.targetIds,
      applicationIds: condition?.applicationIds,
      filterSyncIds: condition?.syncIds
    });

    return toPkiSyncAlertTargets(PkiSyncAlertEvent.Failed, input.payload, syncs);
  };

  const buildPayload = (alert: TAlertContext, targets: TPkiSyncAlertTarget[], viewUrl: string) =>
    buildPkiSyncAlertPayload({
      alert,
      targets,
      viewUrl,
      webhookSource: getScopeWideAlertWebhookSource({ alertId: alert.id }),
      resourceOwnerKind: "Certificate Manager"
    });

  const assertPermission = async ({ action, projectId, resourceId, actor }: TAlertPermissionInput): Promise<void> => {
    if (!projectId) {
      throw new BadRequestError({ message: "Certificate sync failure alerts must be created in Certificate Manager" });
    }
    assertNoResource(resourceId);

    await assertCertManagerAdminAlertPermission(
      projectPermissionService,
      { action, projectId, actor },
      "Certificate sync failure alerts can send details of syncs from any application, so only Certificate Manager admins can create or edit them. Create the alert on an application instead."
    );
  };

  const assertConditionInScope = async (input: {
    projectId?: string | null;
    condition: unknown;
    previousCondition?: unknown;
  }): Promise<void> => {
    const { projectId } = input;
    if (!projectId) return;
    const { applicationIds, syncIds } = PkiSyncFilterSchema.parse(input.condition ?? {});
    const previous = parseFilters(input.previousCondition);
    await assertAddedFilterIdsExist([
      {
        ids: applicationIds,
        savedIds: previous.applicationIds,
        findExisting: (ids) => certManagerCertificateAlertDAL.findProjectApplicationIds(projectId, ids),
        notFound: { one: "Application", many: "Applications" },
        requireLiveOnChange: true
      },
      {
        ids: syncIds,
        savedIds: previous.syncIds,
        findExisting: (ids) => certManagerPkiSyncAlertDAL.findProjectSyncIds(projectId, ids),
        notFound: { one: "Certificate sync", many: "Certificate syncs" },
        requireLiveOnChange: true
      }
    ]);
    if (applicationIds?.length && syncIds?.length) {
      const liveSyncs = await certManagerPkiSyncAlertDAL.findSyncsByIds({ projectId, syncIds });
      const allowedApps = toIdSet(applicationIds);
      if (
        liveSyncs.length > 0 &&
        !liveSyncs.some((sync) => sync.applicationId && allowedApps.has(sync.applicationId.toLowerCase()))
      ) {
        throw new BadRequestError({
          message:
            "Select a certificate sync from the selected applications, change the applications, or remove the certificate sync filter."
        });
      }
    }
  };

  const getFilters = async ({
    orgId,
    projectId,
    alerts
  }: {
    orgId: string;
    projectId: string | null;
    alerts: { id: string; condition: unknown }[];
  }): Promise<Map<string, TAlertFilters>> => {
    const filtersByAlert = alerts.map((alert) => ({ id: alert.id, ...parseFilters(alert.condition) }));
    const applicationIds = [...new Set(filtersByAlert.flatMap((filters) => filters.applicationIds ?? []))];
    const syncIds = [...new Set(filtersByAlert.flatMap((filters) => filters.syncIds ?? []))];

    const [applications, syncs] = await Promise.all([
      certManagerCertificateAlertDAL.findApplicationNamesByIds(applicationIds, orgId),
      projectId ? certManagerPkiSyncAlertDAL.findSyncNamesByIds(projectId, syncIds) : []
    ]);
    const withNames = withFilterNames([...applications, ...syncs]);

    return new Map(
      filtersByAlert.map((filters) => [
        filters.id,
        { applications: withNames(filters.applicationIds), certificateSyncs: withNames(filters.syncIds) }
      ])
    );
  };

  const getTelemetryEvent = ({ action, orgId, projectId }: TAlertTelemetryInput) => {
    if (!projectId) return undefined;
    return buildPkiAlertTelemetryEvent(
      action,
      { orgId, projectId, alertScope: PkiAlertScope.CertificateManager },
      "certificate-sync-failure"
    );
  };

  return {
    resourceType: CERT_MANAGER_PKI_SYNC_RESOURCE_TYPE,
    sendsAlertDescription: true,
    allowsOneEmailToAllRecipients: true,
    recordDeliveryFailure,
    supportsScopeWideAlerts: true,
    events: [
      {
        key: PkiSyncAlertEvent.Failed,
        triggerType: AlertTriggerType.Event,
        conditionSchema: PkiSyncConditionSchema,
        sourceEvent: {
          resourceType: CERT_MANAGER_APPLICATION_RESOURCE_TYPE,
          eventKey: CertificateApplicationAlertEvent.SyncFailed
        }
      }
    ],
    findEventTargets,
    buildViewUrl,
    buildPayload,
    targetId: (sync) => sync.id,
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
