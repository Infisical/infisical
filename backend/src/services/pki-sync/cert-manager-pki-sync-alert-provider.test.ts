import { vi } from "vitest";

import { Permission } from "@app/domains/platform/access-control/ce/module";
import {
  AlertChannelType,
  AlertPermissionAction,
  AlertTelemetryAction,
  AlertTriggerType,
  TAlertContext
} from "@app/domains/platform/alerting/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { PkiAlertScope } from "@app/domains/platform/telemetry-core/ce/module";
import { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";
import {
  CERT_MANAGER_APPLICATION_RESOURCE_TYPE,
  CertificateApplicationAlertEvent
} from "@app/services/certificate/certificate-alert-events";

import { TAlertPkiSync } from "./cert-manager-pki-sync-alert-dal";
import { buildPkiSyncAlertPayload, TPkiSyncAlertTarget } from "./cert-manager-pki-sync-alert-fns";
import {
  certManagerPkiSyncAlertProviderFactory,
  TCertManagerPkiSyncAlertProviderDep
} from "./cert-manager-pki-sync-alert-provider";
import { CERT_MANAGER_PKI_SYNC_RESOURCE_TYPE, PkiSyncAlertEvent } from "./pki-sync-alert-events";
import { PkiSync, PkiSyncAction, PkiSyncFailureKind } from "./pki-sync-enums";

vi.mock("@app/lib/config/env", () => ({ getConfig: () => ({ SITE_URL: "https://app.infisical.com" }) }));

const APP_ID = "a1111111-1111-4111-8111-11111111111a";
const OTHER_APP_ID = "b2222222-2222-4222-8222-22222222222b";
const SYNC_ID = "c3333333-3333-4333-8333-33333333333c";
const OTHER_SYNC_ID = "d4444444-4444-4444-8444-44444444444d";
const ATTEMPTED_AT = new Date("2026-12-20T15:30:00.000Z");

const baseSync = (overrides: Partial<TAlertPkiSync> = {}): TAlertPkiSync => ({
  id: SYNC_ID,
  name: "prod-acm-sync",
  destination: PkiSync.AwsCertificateManager,
  applicationId: APP_ID,
  applicationName: "payments-api",
  ...overrides
});

const syncTarget = (overrides: Partial<TPkiSyncAlertTarget> = {}): TPkiSyncAlertTarget => ({
  ...baseSync(),
  action: PkiSyncAction.SyncCertificates,
  failureKind: PkiSyncFailureKind.Sync,
  failureMessage: "AccessDeniedException",
  attemptedAt: ATTEMPTED_AT,
  ...overrides
});

const syncAlert: TAlertContext = {
  id: "alert-1",
  name: "sync-failures",
  orgId: "org-1",
  projectId: "proj-1",
  resourceType: CERT_MANAGER_PKI_SYNC_RESOURCE_TYPE,
  resourceId: null,
  eventType: PkiSyncAlertEvent.Failed,
  condition: null
};

const actor = { principal: { type: "user", id: "u1", authMethod: null }, org: { id: "org-1" } } as never;
const alertRules = ["create", "edit", "read", "delete"].map((action) => ({ action, subject: "pki-alerts" }));

const buildProvider = (opts?: {
  syncs?: TAlertPkiSync[];
  onFindSyncs?: (args: Record<string, unknown>) => void;
  projectRoles?: string[];
  pkiEnterpriseAlerting?: boolean;
}) =>
  certManagerPkiSyncAlertProviderFactory({
    certManagerPkiSyncAlertDAL: {
      findSyncsByIds: async (args: Record<string, unknown>) => {
        opts?.onFindSyncs?.(args);
        return opts?.syncs ?? [];
      },
      findProjectSyncIds: async (_projectId: string, ids: string[]) => ids.filter((id) => id.toLowerCase() === SYNC_ID),
      findSyncNamesByIds: async (_projectId: string, ids: string[]) =>
        ids.includes(SYNC_ID) ? [{ id: SYNC_ID, name: "prod-acm-sync" }] : []
    },
    certManagerCertificateAlertDAL: {
      findProjectApplicationIds: async (_projectId: string, ids: string[]) =>
        ids.filter((id) => id.toLowerCase() === APP_ID || id.toLowerCase() === OTHER_APP_ID),
      findApplicationNamesByIds: async (ids: string[]) =>
        ids.includes(APP_ID) ? [{ id: APP_ID, name: "payments-api" }] : []
    },
    projectPermissionService: {
      getProjectPermission: async () =>
        Object.assign(Permission.fromRules({ rules: alertRules as never }), {
          hasRole: ({ slug }: { slug: string }) => (opts?.projectRoles ?? []).includes(slug)
        })
    },
    licenseService: new FakeLicenseService().setPlan("org-1", {
      pkiEnterpriseAlerting: opts?.pkiEnterpriseAlerting ?? false
    }),
    certManagerProjectResolver: { getActiveProjectId: async (orgId: string) => (orgId === "org-1" ? "proj-1" : null) }
  } as unknown as TCertManagerPkiSyncAlertProviderDep);

describe("cert manager certificate sync alert provider", () => {
  test("declares sourceEvent and validates applicationIds/syncIds", () => {
    const provider = buildProvider();
    expect(provider.resourceType).toBe(CERT_MANAGER_PKI_SYNC_RESOURCE_TYPE);
    expect(provider.sendsAlertDescription).toBe(true);
    expect(provider.allowsOneEmailToAllRecipients).toBe(true);
    expect(provider.supportsScopeWideAlerts).toBe(true);

    const [event] = provider.events;
    expect(event.key).toBe(PkiSyncAlertEvent.Failed);
    expect(event.triggerType).toBe(AlertTriggerType.Event);
    expect(event.sourceEvent).toEqual({
      resourceType: CERT_MANAGER_APPLICATION_RESOURCE_TYPE,
      eventKey: CertificateApplicationAlertEvent.SyncFailed
    });
    expect(event.conditionSchema.safeParse(null).success).toBe(true);
    expect(event.conditionSchema.safeParse({ applicationIds: [APP_ID], syncIds: [SYNC_ID] }).success).toBe(true);
    expect(event.conditionSchema.safeParse({ syncIds: [] }).success).toBe(false);
    expect(event.conditionSchema.safeParse({ syncIds: ["not-a-uuid"] }).success).toBe(false);
    expect(event.conditionSchema.safeParse({ syncIds: [SYNC_ID, SYNC_ID.toUpperCase()] }).success).toBe(false);
    expect(event.conditionSchema.safeParse({ profileIds: [APP_ID] }).success).toBe(false);
  });

  test("finds event targets with optional applicationIds and syncIds filters", async () => {
    let seenArgs: Record<string, unknown> | undefined;
    const provider = buildProvider({
      syncs: [baseSync()],
      onFindSyncs: (args) => {
        seenArgs = args;
      }
    });

    const targets = await provider.findEventTargets({
      orgId: "org-1",
      projectId: "proj-1",
      resourceId: null,
      eventType: PkiSyncAlertEvent.Failed,
      condition: { applicationIds: [APP_ID], syncIds: [SYNC_ID] },
      targetIds: [SYNC_ID],
      payload: {
        action: PkiSyncAction.ImportCertificates,
        failureKind: PkiSyncFailureKind.Sync,
        failureMessage: "Timeout",
        attemptedAt: ATTEMPTED_AT.toISOString()
      }
    });
    expect(seenArgs).toEqual({
      projectId: "proj-1",
      syncIds: [SYNC_ID],
      applicationIds: [APP_ID],
      filterSyncIds: [SYNC_ID]
    });
    expect(targets).toEqual([syncTarget({ action: PkiSyncAction.ImportCertificates, failureMessage: "Timeout" })]);
    await expect(
      provider.findEventTargets({
        orgId: "org-1",
        projectId: "proj-1",
        resourceId: APP_ID,
        eventType: PkiSyncAlertEvent.Failed,
        condition: null,
        targetIds: [SYNC_ID],
        payload: {}
      })
    ).resolves.toEqual([]);
  });

  test.each([
    {
      label: "sync",
      overrides: {},
      summary: "AWS Certificate Manager certificate sync 'prod-acm-sync' failed to sync certificates",
      actionLabel: "Sync",
      stage: undefined,
      hasAppField: true
    },
    {
      label: "import",
      overrides: { action: PkiSyncAction.ImportCertificates },
      summary: "AWS Certificate Manager certificate sync 'prod-acm-sync' failed to import certificates",
      actionLabel: "Import",
      stage: undefined,
      hasAppField: true
    },
    {
      label: "remove without application",
      overrides: { action: PkiSyncAction.RemoveCertificates, applicationId: null, applicationName: null },
      summary: "AWS Certificate Manager certificate sync 'prod-acm-sync' failed to remove certificates",
      actionLabel: "Remove",
      stage: undefined,
      hasAppField: false
    },
    {
      label: "pre-sync health check",
      overrides: { action: PkiSyncAction.SyncCertificates, failureKind: PkiSyncFailureKind.HealthCheck },
      summary: "Pre-sync health check failed for AWS Certificate Manager certificate sync 'prod-acm-sync'",
      actionLabel: "Sync",
      stage: "Health check",
      hasAppField: true
    },
    {
      label: "post-sync command",
      overrides: { action: PkiSyncAction.SyncCertificates, failureKind: PkiSyncFailureKind.PostSyncCommand },
      summary: "Post-sync command failed for AWS Certificate Manager certificate sync 'prod-acm-sync'",
      actionLabel: "Sync",
      stage: "Post-sync command",
      hasAppField: true
    },
    {
      label: "scheduled health check",
      overrides: { action: PkiSyncAction.HealthCheck, failureKind: PkiSyncFailureKind.HealthCheck },
      summary: "Health check failed for AWS Certificate Manager certificate sync 'prod-acm-sync'",
      actionLabel: "Health check",
      stage: undefined,
      hasAppField: true
    }
  ])("builds error payload for $label", async ({ overrides, summary, actionLabel, stage, hasAppField }) => {
    const provider = buildProvider();
    const viewUrl = await provider.buildViewUrl(syncAlert);
    const payload = provider.buildPayload(syncAlert, [syncTarget(overrides)], viewUrl);
    expect(viewUrl).toBe("https://app.infisical.com/organizations/org-1/cert-manager/integrations");
    expect(payload.severity).toBe("error");
    expect(payload.webhookType).toBe("com.infisical.cert-manager.certificate-sync.failed");
    expect(payload.summary).toBe(summary);
    expect(payload.items[0].url).toBe(
      `https://app.infisical.com/organizations/org-1/cert-manager/integrations/${SYNC_ID}`
    );
    expect(payload.items[0].fields).toEqual(
      expect.arrayContaining([
        { label: "Destination", value: "AWS Certificate Manager" },
        { label: "Action", value: actionLabel },
        { label: "Error", value: "AccessDeniedException" },
        ...(stage ? [{ label: "Failure Stage", value: stage }] : [])
      ])
    );
    expect(payload.items[0].fields?.some((f) => f.label === "Application")).toBe(hasAppField);
    if (!stage) expect(payload.items[0].fields?.some((f) => f.label === "Failure Stage")).toBe(false);
  });

  test("application alert items link back to their application; organization-wide items do not", () => {
    const itemUrl = (alert: TAlertContext, applicationName = "payments-api") =>
      buildPkiSyncAlertPayload({
        alert,
        targets: [syncTarget({ applicationName })],
        viewUrl: "",
        resourceOwnerKind: "Application"
      }).items[0].url;

    expect(itemUrl({ ...syncAlert, resourceId: APP_ID })).toBe(
      `https://app.infisical.com/organizations/org-1/cert-manager/integrations/${SYNC_ID}?fromApplication=%22payments-api%22`
    );
    const numericNameUrl = new URL(itemUrl({ ...syncAlert, resourceId: APP_ID }, "123") ?? "");
    expect(JSON.parse(numericNameUrl.searchParams.get("fromApplication") ?? "")).toBe("123");
    expect(itemUrl(syncAlert)).toBe(
      `https://app.infisical.com/organizations/org-1/cert-manager/integrations/${SYNC_ID}`
    );
  });

  test("enforces permissions, validates filters and compatibility, resolves names, and checks channels", async () => {
    for (const action of [AlertPermissionAction.Create, AlertPermissionAction.Edit]) {
      const req = { action, orgId: "org-1", projectId: "proj-1", actor };
      // eslint-disable-next-line no-await-in-loop
      await expect(buildProvider({ projectRoles: ["admin"] }).assertPermission(req)).resolves.toBeUndefined();
      // eslint-disable-next-line no-await-in-loop
      await expect(buildProvider({ projectRoles: ["member"] }).assertPermission(req)).rejects.toThrow(
        "only Certificate Manager admins"
      );
    }
    await expect(
      buildProvider({ projectRoles: ["admin"] }).assertPermission({
        action: AlertPermissionAction.Create,
        orgId: "org-1",
        projectId: "proj-1",
        resourceId: APP_ID,
        actor
      })
    ).rejects.toThrow("Remove resourceId");

    const provider = buildProvider({ syncs: [baseSync()] });
    await expect(
      provider.assertConditionInScope!({
        projectId: "proj-1",
        condition: { applicationIds: [APP_ID], syncIds: [SYNC_ID] }
      })
    ).resolves.toBeUndefined();
    await expect(
      provider.assertConditionInScope!({
        projectId: "proj-1",
        condition: { applicationIds: [OTHER_APP_ID], syncIds: [SYNC_ID] }
      })
    ).rejects.toThrow("from the selected applications");
    await expect(
      provider.assertConditionInScope!({ projectId: "proj-1", condition: { syncIds: [OTHER_SYNC_ID] } })
    ).rejects.toThrow("Certificate sync not found");
    await expect(
      provider.assertConditionInScope!({
        projectId: "proj-1",
        condition: { syncIds: [OTHER_SYNC_ID, SYNC_ID] },
        previousCondition: { syncIds: [OTHER_SYNC_ID] }
      })
    ).resolves.toBeUndefined();
    await expect(
      provider.assertConditionInScope!({
        projectId: "proj-1",
        condition: { syncIds: [OTHER_SYNC_ID] },
        previousCondition: { syncIds: [OTHER_SYNC_ID, SYNC_ID] }
      })
    ).rejects.toThrow("Select at least one existing");

    const filters = await provider.getFilters!({
      orgId: "org-1",
      projectId: "proj-1",
      alerts: [{ id: "a1", condition: { applicationIds: [APP_ID, OTHER_APP_ID], syncIds: [SYNC_ID, OTHER_SYNC_ID] } }]
    });
    expect(filters.get("a1")).toEqual({
      applications: [
        { id: APP_ID, name: "payments-api" },
        { id: OTHER_APP_ID, name: null }
      ],
      certificateSyncs: [
        { id: SYNC_ID, name: "prod-acm-sync" },
        { id: OTHER_SYNC_ID, name: null }
      ]
    });

    await expect(
      buildProvider({ pkiEnterpriseAlerting: false }).assertChannelTypesAllowed!({
        orgId: "org-1",
        channelTypes: [AlertChannelType.Slack]
      })
    ).rejects.toThrow("Upgrade plan");
    expect(
      provider.getTelemetryEvent!({
        action: AlertTelemetryAction.Create,
        orgId: "org-1",
        projectId: "proj-1",
        resourceId: null,
        eventType: PkiSyncAlertEvent.Failed
      })
    ).toEqual({
      event: TelemetryEventType.PkiAlertCreated,
      properties: {
        orgId: "org-1",
        projectId: "proj-1",
        alertScope: PkiAlertScope.CertificateManager,
        alertType: "certificate-sync-failure"
      }
    });
  });
});
