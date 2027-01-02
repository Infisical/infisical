import { z } from "zod";

import { ProjectMembershipRole, ProjectType } from "@app/db/schemas";
import {
  AlertChannelType,
  AlertPermissionAction,
  AlertTelemetryAction,
  DEFAULT_DEDUP_WINDOW_HOURS,
  durationToDays,
  expirySeverity,
  formatUtcDate,
  humanizeDays,
  TAlertContext,
  TAlertLifecycleTransaction,
  TAlertPayload,
  TAlertPermissionInput,
  TAlertSeverity,
  TAlertTelemetryEvent
} from "@app/domains/platform/alerting/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  ProjectPermissionActions,
  ProjectPermissionSub,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";
import { PkiAlertScope } from "@app/domains/platform/telemetry-core/ce/module";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { toIdSet } from "@app/lib/fn";
import { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";
import { TCertManagerProjectResolverFactory } from "@app/services/cert-manager-instance/cert-manager-project-resolver";
import { getRevocationReasonLabel } from "@app/services/pki-alert-v2/pki-alert-v2-types";

import { TAlertCertificate } from "./cert-manager-certificate-alert-dal";

const MIN_ALERT_BEFORE_DAYS = 1;
const MAX_ALERT_BEFORE_DAYS = 365;

const isValidAlertBefore = (alertBefore: string): boolean => {
  const days = durationToDays(alertBefore);
  return days >= MIN_ALERT_BEFORE_DAYS && days <= MAX_ALERT_BEFORE_DAYS;
};

export const ExpiryFieldsSchema = z.object({
  alertBefore: z
    .string()
    .refine(
      isValidAlertBefore,
      `Must be a number of days, weeks, months or years adding up to ${MIN_ALERT_BEFORE_DAYS} to ${MAX_ALERT_BEFORE_DAYS} days, e.g. '30d' or '2w'`
    ),
  dailyReminder: z.boolean().optional()
});

const MAX_CERTIFICATE_ALERT_FILTER_IDS = 100;

export const filterIdsSchema = (field: string, noun: string) =>
  z
    .array(z.string().toLowerCase().uuid())
    .min(1, `${field} must list at least one ${noun}. To cover them all, leave ${field} out.`)
    .max(MAX_CERTIFICATE_ALERT_FILTER_IDS, `${field} can list at most ${MAX_CERTIFICATE_ALERT_FILTER_IDS} ${noun}s`)
    .superRefine((ids, ctx) => {
      const seen = new Set<string>();
      const duplicates = new Set<string>();
      ids.forEach((id) => {
        if (seen.has(id)) duplicates.add(id);
        seen.add(id);
      });
      if (duplicates.size) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${field} lists the same ID more than once: ${[...duplicates].map((id) => `'${id}'`).join(", ")}`
        });
      }
    })
    .optional();

export const formatIds = (ids: string[]) => ids.map((id) => `'${id}'`).join(", ");

type TFilterIdLookup = {
  ids?: string[];
  savedIds?: string[];
  findExisting: (ids: string[]) => Promise<string[]>;
  notFound: { one: string; many: string };
  requireLiveOnChange?: boolean;
};

// Only IDs the condition adds are looked up, so an edit isn't refused for an ID saved earlier whose resource has
// since been deleted. Lookups run together; the first filter with a missing ID decides the error.
export const assertAddedFilterIdsExist = async (lookups: TFilterIdLookup[]): Promise<void> => {
  const results = await Promise.all(
    lookups.map(async ({ ids = [], savedIds, findExisting, requireLiveOnChange }) => {
      const saved = toIdSet(savedIds);
      const added = ids.filter((id) => !saved.has(id.toLowerCase()));
      const changed =
        Boolean(requireLiveOnChange) &&
        ids.length > 0 &&
        saved.size > 0 &&
        (ids.length !== saved.size || ids.some((id) => !saved.has(id.toLowerCase())));
      if (!added.length && !changed) return { missing: [] as string[], allRemoved: false };
      const found = toIdSet(await findExisting(changed ? ids : added));
      return {
        missing: added.filter((id) => !found.has(id.toLowerCase())),
        allRemoved: changed && found.size === 0
      };
    })
  );
  lookups.forEach(({ notFound }, index) => {
    const { missing, allRemoved } = results[index];
    if (missing.length) {
      throw new NotFoundError({
        message: `${missing.length === 1 ? notFound.one : notFound.many} not found in Certificate Manager: ${formatIds(missing)}`
      });
    }
    if (allRemoved) {
      throw new BadRequestError({
        message: `Select at least one existing ${notFound.one.toLowerCase()}, or remove the filter.`
      });
    }
  });
};

export const withFilterNames = (entries: { id: string; name: string }[]) => {
  const nameById = new Map(entries.map((entry) => [entry.id.toLowerCase(), entry.name]));
  return (ids: string[] = []) => ids.map((id) => ({ id, name: nameById.get(id.toLowerCase()) ?? null }));
};

const DAILY_SCAN_DEDUP_MARGIN_HOURS = 4;

const dayMultipleDedupWindowHours = (days: number): number => days * 24 - DAILY_SCAN_DEDUP_MARGIN_HOURS;

const expirationDedupWindowHours = (days: number, dailyReminder?: boolean): number => {
  if (dailyReminder || days <= 7) return dayMultipleDedupWindowHours(1);
  if (days <= 30) return dayMultipleDedupWindowHours(2);
  if (days <= 90) return dayMultipleDedupWindowHours(7);
  return dayMultipleDedupWindowHours(30);
};

export const expiryDedupWindowHours = (condition: unknown): number => {
  const parsed = ExpiryFieldsSchema.safeParse(condition);
  if (!parsed.success) return DEFAULT_DEDUP_WINDOW_HOURS;
  return expirationDedupWindowHours(durationToDays(parsed.data.alertBefore), parsed.data.dailyReminder);
};

export const CERT_MANAGER_ALERT_PERMISSION_ACTIONS: Record<AlertPermissionAction, ProjectPermissionActions> = {
  [AlertPermissionAction.Read]: ProjectPermissionActions.Read,
  [AlertPermissionAction.Create]: ProjectPermissionActions.Create,
  [AlertPermissionAction.Edit]: ProjectPermissionActions.Edit,
  [AlertPermissionAction.Delete]: ProjectPermissionActions.Delete
};

export const getScopeWideAlertWebhookSource = ({ alertId }: { alertId: string }) => `/alerts/${alertId}`;

export const assertNoAlertResource = (resourceId: string | null | undefined, message: string) => {
  if (resourceId) throw new BadRequestError({ message });
};

export const assertCertManagerAdminAlertPermission = async (
  projectPermissionService: TProjectPermissionService,
  { action, projectId, actor }: Pick<TAlertPermissionInput, "action" | "actor"> & { projectId: string },
  adminOnlyMessage: string
) => {
  const permission = await projectPermissionService.getProjectPermission({
    actor,
    projectId,
    type: ProjectType.CertificateManager
  });
  permission.assert({ action: CERT_MANAGER_ALERT_PERMISSION_ACTIONS[action], subject: ProjectPermissionSub.PkiAlerts });

  const definesDelivery = action === AlertPermissionAction.Create || action === AlertPermissionAction.Edit;
  if (definesDelivery && !permission.hasRole({ slug: ProjectMembershipRole.Admin })) {
    throw new ForbiddenRequestError({ message: adminOnlyMessage });
  }
};

export const splitAltNames = (altNames: string | null): string[] =>
  (altNames ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);

export const certificateDisplayName = (certificate: {
  commonName: string;
  altNames: string | null;
  serialNumber: string;
}): string => certificate.commonName || splitAltNames(certificate.altNames)[0] || certificate.serialNumber;

export const assertCertManagerAlertChannelTypesAllowed = async (
  licenseService: TLicenseService,
  { orgId, channelTypes }: { orgId: string; channelTypes: string[] }
) => {
  const gatedType = channelTypes.find((channelType) => channelType !== AlertChannelType.Email);
  if (!gatedType) return;

  const plan = await licenseService.getPlan(orgId);
  if (!plan.has(PlanFeature.PkiEnterpriseAlerting)) {
    throw new BadRequestError({
      message: `Failed to save a ${gatedType} channel due to plan restriction. Upgrade plan to alert on channels other than email, or disable or remove the ${gatedType} channel.`
    });
  }
};

export const resolveCertManagerProjectId = async (
  certManagerProjectResolver: Pick<TCertManagerProjectResolverFactory, "getActiveProjectId">,
  orgId: string
) => {
  const projectId = await certManagerProjectResolver.getActiveProjectId(orgId);
  if (!projectId) {
    throw new NotFoundError({ message: "Certificate Manager isn't set up for this organization" });
  }
  return projectId;
};

export const buildPkiAlertTelemetryEvent = (
  action: AlertTelemetryAction,
  properties: { orgId: string; projectId: string; applicationId?: string; alertScope: PkiAlertScope },
  alertType: string
): TAlertTelemetryEvent => {
  switch (action) {
    case AlertTelemetryAction.Create:
      return { event: TelemetryEventType.PkiAlertCreated, properties: { ...properties, alertType } };
    case AlertTelemetryAction.Update:
      return { event: TelemetryEventType.PkiAlertUpdated, properties };
    default:
      return { event: TelemetryEventType.PkiAlertDeleted, properties };
  }
};

export enum CertificateAlertKind {
  Expiry = "expiry",
  Issuance = "issuance",
  Renewal = "renewal",
  Revocation = "revocation"
}

const CERTIFICATE_ALERT_KIND_LABELS: Record<CertificateAlertKind, string> = {
  [CertificateAlertKind.Expiry]: "Expiration",
  [CertificateAlertKind.Issuance]: "Issuance",
  [CertificateAlertKind.Renewal]: "Renewal",
  [CertificateAlertKind.Revocation]: "Revocation"
};

export const CERTIFICATE_ALERT_KIND_TELEMETRY_TYPES: Record<CertificateAlertKind, string> = {
  [CertificateAlertKind.Expiry]: "expiration",
  [CertificateAlertKind.Issuance]: "issuance",
  [CertificateAlertKind.Renewal]: "renewal",
  [CertificateAlertKind.Revocation]: "revocation"
};

const CERTIFICATE_ALERT_KIND_VERBS: Record<CertificateAlertKind, string> = {
  [CertificateAlertKind.Expiry]: "is expiring",
  [CertificateAlertKind.Issuance]: "was issued",
  [CertificateAlertKind.Renewal]: "was renewed",
  [CertificateAlertKind.Revocation]: "was revoked"
};

const certificateSeverity = (kind: CertificateAlertKind, targets: TAlertCertificate[]): TAlertSeverity => {
  if (kind === CertificateAlertKind.Expiry) return expirySeverity(targets.map((target) => target.notAfter));
  if (kind === CertificateAlertKind.Revocation) return "warning";
  return "info";
};

const inApplication = (applicationName?: string | null) =>
  applicationName ? ` in application '${applicationName}'` : "";

export const buildCertificateAlertPayload = ({
  alert,
  targets,
  viewUrl,
  kind,
  webhookSource,
  resourceOwnerKind,
  applicationName
}: {
  alert: TAlertContext;
  targets: TAlertCertificate[];
  viewUrl: string;
  kind: CertificateAlertKind;
  webhookSource?: string;
  resourceOwnerKind: string;
  applicationName: string | null;
}): TAlertPayload => {
  const alertBefore =
    kind === CertificateAlertKind.Expiry
      ? (alert.condition as { alertBefore?: string } | null)?.alertBefore
      : undefined;
  const verb = CERTIFICATE_ALERT_KIND_VERBS[kind];
  const certificates = `${targets.length} certificate${targets.length === 1 ? "" : "s"}`;
  let summary = `${certificates} ${verb}${inApplication(applicationName)}`;
  if (alertBefore) {
    summary = `${certificates}${inApplication(applicationName)} expiring within ${humanizeDays(durationToDays(alertBefore))}`;
  } else if (targets.length === 1) {
    summary = `Certificate '${certificateDisplayName(targets[0])}' ${verb}${inApplication(targets[0].applicationName)}`;
  }

  return {
    alert: {
      id: alert.id,
      name: alert.name,
      orgId: alert.orgId,
      ...(alert.projectId ? { projectId: alert.projectId } : {}),
      resourceType: alert.resourceType,
      ...(alert.resourceId ? { resourceId: alert.resourceId } : {}),
      ...(alertBefore ? { condition: alertBefore } : {}),
      viewUrl
    },
    eventKey: alert.eventType,
    eventLabel: CERTIFICATE_ALERT_KIND_LABELS[kind],
    webhookType: `com.infisical.${alert.eventType}`,
    webhookSource,
    resourceKind: "Certificate",
    resourceOwnerKind,
    severity: certificateSeverity(kind, targets),
    summary,
    items: targets.map((certificate) => {
      const revocationReason =
        kind === CertificateAlertKind.Revocation ? getRevocationReasonLabel(certificate.revocationReason) : undefined;
      const altNames = splitAltNames(certificate.altNames);
      const name = certificateDisplayName(certificate);
      return {
        id: certificate.id,
        title: name,
        summary:
          kind === CertificateAlertKind.Expiry
            ? `Certificate '${name}'${inApplication(certificate.applicationName)} expires on ${formatUtcDate(certificate.notAfter)}`
            : `Certificate '${name}' ${verb}${inApplication(certificate.applicationName)}`,
        severity: certificateSeverity(kind, [certificate]),
        fields: [
          { label: "Serial Number", value: certificate.serialNumber },
          ...(altNames.length ? [{ label: "SANs", value: altNames.join(", ") }] : []),
          ...(certificate.profileName ? [{ label: "Profile", value: certificate.profileName }] : []),
          ...(!alert.resourceId && certificate.applicationName
            ? [{ label: "Application", value: certificate.applicationName }]
            : []),
          { label: "Expires", value: formatUtcDate(certificate.notAfter) },
          ...(revocationReason ? [{ label: "Revocation Reason", value: revocationReason }] : [])
        ],
        resource: {
          id: certificate.id,
          serialNumber: certificate.serialNumber,
          commonName: certificate.commonName,
          altNames,
          status: certificate.status,
          notBefore: certificate.notBefore.toISOString(),
          notAfter: certificate.notAfter.toISOString(),
          revokedAt: certificate.revokedAt?.toISOString() ?? null,
          revocationReason: certificate.revocationReason,
          profileId: certificate.profileId,
          profileName: certificate.profileName,
          applicationId: certificate.applicationId,
          applicationName: certificate.applicationName
        },
        url: `${getConfig().SITE_URL}/organizations/${alert.orgId}/cert-manager/certificates/${certificate.id}`
      };
    })
  };
};

// The condition fields that name resources an alert is narrowed to, and that a resource's delete reaps alerts by.
export type TAlertResourceFilterField = "applicationIds" | "caIds" | "syncIds";

export const conditionResourceIds = (condition: unknown, field: TAlertResourceFilterField): string[] | null => {
  const ids = (condition as Record<string, unknown> | null | undefined)?.[field];
  if (!Array.isArray(ids)) return null;
  return ids.filter((id): id is string => typeof id === "string").map((id) => id.toLowerCase());
};

// The alerts whose condition[field] names any of these resources, each with the other IDs it names. Stored IDs are
// not normalized, so they are compared lowercased.
export const listAlertsNamingResources = (
  alerts: { id: string; condition: unknown }[],
  field: TAlertResourceFilterField,
  resourceIds: string[]
): { alertId: string; otherResourceIds: string[] }[] => {
  const targets = toIdSet(resourceIds);
  if (targets.size === 0) return [];
  return alerts.flatMap((alert) => {
    const ids = conditionResourceIds(alert.condition, field);
    if (!ids?.some((id) => targets.has(id))) return [];
    return [{ alertId: alert.id, otherResourceIds: ids.filter((id) => !targets.has(id)) }];
  });
};

// The alerts that name no live resource besides this one. IDs of resources deleted earlier stay in the list and don't
// count, so the alert goes with its last resource. `liveResourceIds` holds lowercased IDs.
export const selectAlertIdsTargetingOnlyResource = (
  alertsNamingResource: { alertId: string; otherResourceIds: string[] }[],
  liveResourceIds: Set<string>
): string[] =>
  alertsNamingResource
    .filter((alert) => !alert.otherResourceIds.some((id) => liveResourceIds.has(id)))
    .map((alert) => alert.alertId);

// For a resource deleted in the caller's transaction: deletes the alerts of `resourceType` whose last live resource in
// condition[field] it was, since an empty list would widen them to the whole project. One that names another live
// resource keeps this ID, which matches nothing. The alerts stay locked until commit, so a concurrent edit commits
// first and its condition is what decides. `findLiveIds` reads the project's resources that still exist, in the same
// transaction.
export const deleteAlertsTargetingOnlyResource = async (
  alertLifecycle: Pick<TAlertLifecycleTransaction, "listAlertsForResourceTypeForUpdate" | "deleteAlertsByIds">,
  {
    resourceType,
    projectId,
    field,
    resourceId,
    findLiveIds
  }: {
    resourceType: string;
    projectId: string;
    field: TAlertResourceFilterField;
    resourceId: string;
    findLiveIds: (ids: string[]) => Promise<string[]>;
  }
): Promise<number> => {
  const alertsNamingResource = listAlertsNamingResources(
    await alertLifecycle.listAlertsForResourceTypeForUpdate({ resourceType, projectId }),
    field,
    [resourceId]
  );
  const otherResourceIds = [...new Set(alertsNamingResource.flatMap((alert) => alert.otherResourceIds))].filter(
    isUuidV4
  );
  const liveIds = otherResourceIds.length ? await findLiveIds(otherResourceIds) : [];
  return alertLifecycle.deleteAlertsByIds(selectAlertIdsTargetingOnlyResource(alertsNamingResource, toIdSet(liveIds)));
};

// The payload shell shared by organization-wide expiry alerts (signers, CAs); each provider supplies its own items.
export const buildScopeWideExpiryPayload = ({
  alert,
  viewUrl,
  eventKey,
  resourceKind,
  noun,
  notAfters,
  items
}: {
  alert: TAlertContext;
  viewUrl: string;
  eventKey: string;
  resourceKind: string;
  noun: { one: string; many: string };
  notAfters: Date[];
  items: TAlertPayload["items"];
}): TAlertPayload => {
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
    eventKey,
    eventLabel: "Expiration",
    webhookType: `com.infisical.${eventKey}`,
    webhookSource: getScopeWideAlertWebhookSource({ alertId: alert.id }),
    resourceKind,
    resourceOwnerKind: "Certificate Manager",
    severity: expirySeverity(notAfters),
    summary: `${notAfters.length} ${notAfters.length === 1 ? noun.one : noun.many} expiring within ${humanizeDays(durationToDays(alertBefore))}`,
    items
  };
};
