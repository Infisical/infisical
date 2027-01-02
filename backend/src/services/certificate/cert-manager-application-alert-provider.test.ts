import { vi } from "vitest";

import { Permission } from "@app/domains/platform/access-control/ce/module";
import {
  AlertChannelType,
  AlertPermissionAction,
  AlertTelemetryAction,
  TAlertContext
} from "@app/domains/platform/alerting/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { PkiAlertScope } from "@app/domains/platform/telemetry-core/ce/module";
import { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";

import {
  certManagerApplicationAlertProviderFactory,
  TCertManagerApplicationAlertProviderDep
} from "./cert-manager-application-alert-provider";
import { TAlertCertificate } from "./cert-manager-certificate-alert-dal";

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ SITE_URL: "https://app.infisical.com" })
}));

const RESOURCE_TYPE = "cert-manager.application";
const EXPIRY_EVENT = "cert-manager.application.certificate.expiry";
const ISSUANCE_EVENT = "cert-manager.application.certificate.issuance";
const REVOCATION_EVENT = "cert-manager.application.certificate.revocation";
const APPLICATION_ID = "7b0a6b54-3c1e-4f3a-9d5e-2f1b8c4d6e90";
const PROFILE_ID = "7d9f5b2a-0c3e-4a4d-9f8b-3c4d5e6f7081";

const futureDate = (days: number) => new Date(Date.now() + days * 24 * 60 * 60 * 1000);

const sampleCertificate = (overrides: Partial<TAlertCertificate> = {}): TAlertCertificate => ({
  id: "cert-1",
  serialNumber: "105d3b4c",
  commonName: "api.example.com",
  altNames: "api.example.com, www.api.example.com",
  profileId: "profile-1",
  profileName: "tls-server",
  status: "active",
  notBefore: new Date("2026-09-01T00:00:00.000Z"),
  notAfter: futureDate(5),
  revokedAt: null,
  revocationReason: null,
  applicationId: "app-1",
  applicationName: "payments-api",
  ...overrides
});

const alertContext = (overrides: Partial<TAlertContext> = {}): TAlertContext => ({
  id: "alert-1",
  name: "tls-expiry",
  orgId: "org-1",
  projectId: "proj-1",
  resourceType: RESOURCE_TYPE,
  resourceId: "7b0a6b54-3c1e-4f3a-9d5e-2f1b8c4d6e90",
  eventType: EXPIRY_EVENT,
  condition: { alertBefore: "30d" },
  ...overrides
});

const DELIVERED = [
  { targetId: "cert-0", lastDeliveredAt: new Date("2026-01-01T00:00:00Z"), deliveredOnEveryChannelSince: false }
];

const buildProvider = (opts?: {
  application?: { id: string; name: string; projectId: string; orgId: string };
  certificates?: TAlertCertificate[];
  onFindExpiring?: (args: Record<string, unknown>) => void;
  onFindByIds?: (args: Record<string, unknown>) => void;
  onFindNames?: (ids: string[], orgId: string) => void;
  abilityRules?: { action: string; subject: string; inverted?: boolean; conditions?: unknown }[];
  pkiEnterpriseAlerting?: boolean;
}) => {
  const application = opts?.application ?? {
    id: "7b0a6b54-3c1e-4f3a-9d5e-2f1b8c4d6e90",
    name: "payments-api",
    projectId: "proj-1",
    orgId: "org-1"
  };
  const dal = {
    findApplicationById: async (id: string) => (id === application.id ? application : undefined),
    findApplicationNamesByIds: async (ids: string[], orgId: string) => {
      opts?.onFindNames?.(ids, orgId);
      return ids.some((id) => id.toLowerCase() === application.id) && orgId === application.orgId
        ? [{ id: application.id, name: application.name }]
        : [];
    },
    findExpiringCertificates: async (args: Record<string, unknown>) => {
      opts?.onFindExpiring?.(args);
      return opts?.certificates ?? [];
    },
    findCertificatesByIds: async (args: Record<string, unknown>) => {
      opts?.onFindByIds?.(args);
      return opts?.certificates ?? [];
    }
  };
  const applicationPermissionService = {
    getApplicationPermission: vi.fn(async () =>
      Permission.fromRules({ rules: (opts?.abilityRules ?? [{ action: "read", subject: "pki-alerts" }]) as never })
    )
  };
  const licenseService = new FakeLicenseService().setPlan("org-1", {
    pkiEnterpriseAlerting: opts?.pkiEnterpriseAlerting ?? false
  });
  const deliveredLookups: unknown[] = [];
  const alertDispatchService = {
    listDeliveredTargets: async (filter: unknown) => {
      deliveredLookups.push(filter);
      return DELIVERED;
    }
  };
  const provider = certManagerApplicationAlertProviderFactory({
    certManagerCertificateAlertDAL: dal,
    certManagerPkiSyncAlertDAL: {
      findSyncsByIds: async (args: Record<string, unknown>) => {
        opts?.onFindByIds?.(args);
        return [
          {
            id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            name: "app-acm-sync",
            destination: "aws-certificate-manager",
            applicationId: application.id,
            applicationName: application.name
          }
        ];
      },
      findProjectSyncIds: async (_projectId: string, ids: string[], applicationId?: string) =>
        applicationId === application.id
          ? ids.filter((id) => id.toLowerCase() === "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
          : [],
      findSyncNamesByIds: async (_projectId: string, ids: string[]) =>
        ids.includes("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
          ? [{ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", name: "app-acm-sync" }]
          : []
    },
    alertDispatchService,
    applicationPermissionService,
    licenseService
  } as unknown as TCertManagerApplicationAlertProviderDep);
  return { provider, applicationPermissionService, deliveredLookups };
};

const actor = {
  principal: { type: "user", id: "u1", authMethod: null },
  org: { id: "org-1" }
} as never;

const expiryConditionSchema = (provider: ReturnType<typeof buildProvider>["provider"]) =>
  provider.events.find((event) => event.key === EXPIRY_EVENT)!.conditionSchema;

describe("cert manager application alert provider", () => {
  test("allows several alerts of the same event on an application", () => {
    const { provider } = buildProvider();
    // alert_unique_single_per_event lists this resource type in its NOT IN too; change both together.
    expect(provider.supportsMultipleAlertsPerEvent).toBe(true);
  });

  test("expiry condition accepts 1 to 365 days in any unit and rejects everything else", () => {
    const schema = expiryConditionSchema(buildProvider().provider);
    ["1d", "30d", "2w", "12m", "1y", "365d"].forEach((alertBefore) =>
      expect(schema.safeParse({ alertBefore }).success).toBe(true)
    );
    ["0d", "366d", "2y", "13m", "30", "d", "30h", "12345d"].forEach((alertBefore) =>
      expect(schema.safeParse({ alertBefore }).success).toBe(false)
    );
    expect(schema.safeParse({ alertBefore: "30d", filters: [] }).success).toBe(false);
  });

  test("findScheduledTargets scans nothing when the alert has no channel to deliver to", async () => {
    let scanned = false;
    const { provider } = buildProvider({
      onFindExpiring: () => {
        scanned = true;
      }
    });

    const targets = await provider.findScheduledTargets({
      orgId: "org-1",
      projectId: "proj-1",
      resourceId: null,
      eventType: EXPIRY_EVENT,
      condition: { alertBefore: "2w" },
      asOf: new Date(),
      alreadyAlerted: { alertId: "alert-1", channelIds: [], since: new Date() }
    });

    expect(targets).toEqual([]);
    expect(scanned).toBe(false);
  });

  test("findScheduledTargets converts alertBefore to days and scopes the scan to the alert's application", async () => {
    let args: Record<string, unknown> | undefined;
    const since = new Date("2026-01-01T00:00:00Z");
    const { provider, deliveredLookups } = buildProvider({
      onFindExpiring: (value) => {
        args = value;
      }
    });
    await provider.findScheduledTargets({
      orgId: "org-1",
      projectId: "proj-1",
      resourceId: "7b0a6b54-3c1e-4f3a-9d5e-2f1b8c4d6e90",
      eventType: EXPIRY_EVENT,
      condition: { alertBefore: "2w" },
      asOf: new Date(),
      alreadyAlerted: { alertId: "alert-1", channelIds: ["channel-1"], since }
    });
    expect(args).toMatchObject({
      projectId: "proj-1",
      applicationId: "7b0a6b54-3c1e-4f3a-9d5e-2f1b8c4d6e90",
      alertBeforeInterval: "14 days"
    });
    expect(await (args!.listDelivered as (ids: string[]) => Promise<unknown>)(["cert-0"])).toEqual(DELIVERED);
    expect(deliveredLookups).toEqual([{ alertId: "alert-1", channelIds: ["channel-1"], since, targetIds: ["cert-0"] }]);
  });

  test("dedup window tightens as the lead time shrinks and a daily reminder forces 24h", () => {
    const { provider } = buildProvider();
    expect(provider.dedupWindowHours?.({ alertBefore: "7d" })).toBe(20);
    expect(provider.dedupWindowHours?.({ alertBefore: "30d" })).toBe(44);
    expect(provider.dedupWindowHours?.({ alertBefore: "12w" })).toBe(164);
    expect(provider.dedupWindowHours?.({ alertBefore: "1y" })).toBe(716);
    expect(provider.dedupWindowHours?.({ alertBefore: "1y", dailyReminder: true })).toBe(20);
  });

  test("buildPayload summarises expiring certificates with the lead time and singular wording", async () => {
    const { provider } = buildProvider();
    const payload = provider.buildPayload(
      alertContext({ condition: { alertBefore: "1d" } }),
      [sampleCertificate()],
      "https://app.infisical.com/view"
    );
    expect(payload.summary).toBe("1 certificate in application 'payments-api' expiring within 1 day");
    expect(payload.alert.condition).toBe("1d");
    expect(payload.webhookType).toBe(`com.infisical.${EXPIRY_EVENT}`);
    expect(payload.eventKey).toBe(EXPIRY_EVENT);
    expect(payload.webhookSource).toBe(`/applications/${alertContext().resourceId}/alerts/alert-1`);
    expect(payload.alert.resourceType).toBe(RESOURCE_TYPE);
    expect(payload.alert.resourceId).toBe(alertContext().resourceId);
    expect(payload.severity).toBe("critical");
    expect(payload.items[0]).toMatchObject({ id: "cert-1", title: "api.example.com" });
    expect(payload.items[0].fields?.map((field) => field.label)).toEqual([
      "Serial Number",
      "SANs",
      "Profile",
      "Expires"
    ]);
    expect(payload.items[0].resource).toEqual({
      id: "cert-1",
      serialNumber: "105d3b4c",
      commonName: "api.example.com",
      altNames: ["api.example.com", "www.api.example.com"],
      status: "active",
      notBefore: "2026-09-01T00:00:00.000Z",
      notAfter: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) as string,
      revokedAt: null,
      revocationReason: null,
      profileId: "profile-1",
      profileName: "tls-server",
      applicationId: "app-1",
      applicationName: "payments-api"
    });
  });

  test("buildPayload links each certificate to its own page and keeps the application as the overview link", async () => {
    const { provider } = buildProvider();
    const payload = provider.buildPayload(
      alertContext(),
      [sampleCertificate(), sampleCertificate({ id: "cert-2" })],
      "https://app.infisical.com/view"
    );
    expect(payload.alert.viewUrl).toBe("https://app.infisical.com/view");
    expect(payload.items.map((item) => item.url)).toEqual([
      "https://app.infisical.com/organizations/org-1/cert-manager/certificates/cert-1",
      "https://app.infisical.com/organizations/org-1/cert-manager/certificates/cert-2"
    ]);
  });

  test("buildPayload keeps the application as the overview link even for one certificate", async () => {
    const { provider } = buildProvider();
    const payload = provider.buildPayload(alertContext(), [sampleCertificate()], "https://app.infisical.com/view");
    expect(payload.alert.viewUrl).toBe("https://app.infisical.com/view");
  });

  test("buildPayload names a certificate without a common name by its first SAN, then its serial", async () => {
    const { provider } = buildProvider();
    const issuance = alertContext({ eventType: ISSUANCE_EVENT, condition: null });
    const bySan = provider.buildPayload(issuance, [sampleCertificate({ commonName: "" })], "https://x");
    expect(bySan.summary).toBe("Certificate 'api.example.com' was issued in application 'payments-api'");
    expect(bySan.items[0].title).toBe("api.example.com");
    const bySerial = provider.buildPayload(
      issuance,
      [sampleCertificate({ commonName: "", altNames: null })],
      "https://x"
    );
    expect(bySerial.items[0].title).toBe("105d3b4c");
  });

  test("buildPayload for a revocation names the certificate and adds the revocation reason", async () => {
    const { provider } = buildProvider();
    const payload = provider.buildPayload(
      alertContext({ eventType: REVOCATION_EVENT, condition: null }),
      [sampleCertificate({ revocationReason: 1, altNames: null, profileName: null })],
      "https://app.infisical.com/view"
    );
    expect(payload.summary).toBe("Certificate 'api.example.com' was revoked in application 'payments-api'");
    expect(payload.severity).toBe("warning");
    expect(payload.alert.condition).toBeUndefined();
    expect(payload.items[0].fields).toEqual([
      { label: "Serial Number", value: "105d3b4c" },
      { label: "Expires", value: expect.any(String) as string },
      { label: "Revocation Reason", value: "Key Compromise" }
    ]);
  });

  test("buildViewUrl deep-links to the application and falls back to the applications list", async () => {
    const { provider } = buildProvider();
    await expect(provider.buildViewUrl(alertContext())).resolves.toBe(
      "https://app.infisical.com/organizations/org-1/cert-manager/applications/payments-api"
    );
    await expect(provider.buildViewUrl(alertContext({ resourceId: "missing" }))).resolves.toBe(
      "https://app.infisical.com/organizations/org-1/cert-manager/applications"
    );
  });

  test("assertPermission checks the application's resource permission when the alert is bound to one", async () => {
    const { provider, applicationPermissionService } = buildProvider();
    await expect(
      provider.assertPermission({
        action: AlertPermissionAction.Read,
        orgId: "org-1",
        projectId: "proj-1",
        resourceId: "7b0a6b54-3c1e-4f3a-9d5e-2f1b8c4d6e90",
        actor
      })
    ).resolves.toBeUndefined();
    await expect(
      provider.assertPermission({
        action: AlertPermissionAction.Create,
        orgId: "org-1",
        projectId: "proj-1",
        resourceId: "7b0a6b54-3c1e-4f3a-9d5e-2f1b8c4d6e90",
        actor
      })
    ).rejects.toThrow();
    expect(applicationPermissionService.getApplicationPermission).toHaveBeenCalled();
  });

  test("assertPermission requires a project", async () => {
    const { provider } = buildProvider();
    await expect(
      provider.assertPermission({ action: AlertPermissionAction.Read, orgId: "org-1", actor })
    ).rejects.toThrow("Certificate alerts must be created in Certificate Manager");
  });

  test("assertResourceInScope rejects an application from another project or org", async () => {
    const { provider } = buildProvider();
    await expect(
      provider.assertResourceInScope({
        orgId: "org-1",
        projectId: "proj-1",
        resourceId: "7b0a6b54-3c1e-4f3a-9d5e-2f1b8c4d6e90"
      })
    ).resolves.toBeUndefined();
    await expect(
      provider.assertResourceInScope({
        orgId: "org-1",
        projectId: "proj-2",
        resourceId: "7b0a6b54-3c1e-4f3a-9d5e-2f1b8c4d6e90"
      })
    ).rejects.toThrow("Application with ID '7b0a6b54-3c1e-4f3a-9d5e-2f1b8c4d6e90' not found in Certificate Manager");
    await expect(
      provider.assertResourceInScope({
        orgId: "org-2",
        projectId: "proj-1",
        resourceId: "7b0a6b54-3c1e-4f3a-9d5e-2f1b8c4d6e90"
      })
    ).rejects.toThrow();
    await expect(provider.assertResourceInScope({ orgId: "org-1", projectId: "proj-1" })).resolves.toBeUndefined();
  });

  test("resolveProjectId returns the application's project and hides applications from other orgs", async () => {
    const { provider } = buildProvider();
    await expect(
      provider.resolveProjectId?.({ orgId: "org-1", resourceId: "7b0a6b54-3c1e-4f3a-9d5e-2f1b8c4d6e90" })
    ).resolves.toBe("proj-1");
    await expect(
      provider.resolveProjectId?.({ orgId: "org-2", resourceId: "7b0a6b54-3c1e-4f3a-9d5e-2f1b8c4d6e90" })
    ).rejects.toThrow("Application with ID '7b0a6b54-3c1e-4f3a-9d5e-2f1b8c4d6e90' not found");
  });

  test("rejects a malformed application ID with a bad request before any lookup", async () => {
    const { provider, applicationPermissionService } = buildProvider();
    const expected = "Invalid application ID 'not-a-uuid': must be a UUID";
    await expect(
      provider.assertPermission({
        action: AlertPermissionAction.Read,
        orgId: "org-1",
        projectId: "proj-1",
        resourceId: "not-a-uuid",
        actor
      })
    ).rejects.toThrow(expected);
    await expect(
      provider.assertResourceInScope({ orgId: "org-1", projectId: "proj-1", resourceId: "not-a-uuid" })
    ).rejects.toThrow(expected);
    await expect(provider.resolveProjectId?.({ orgId: "org-1", resourceId: "not-a-uuid" })).rejects.toThrow(expected);
    expect(applicationPermissionService.getApplicationPermission).not.toHaveBeenCalled();
  });

  test("assertChannelTypesAllowed lets email through and gates other channels on the plan", async () => {
    await expect(
      buildProvider().provider.assertChannelTypesAllowed?.({ orgId: "org-1", channelTypes: [AlertChannelType.Email] })
    ).resolves.toBeUndefined();
    await expect(
      buildProvider().provider.assertChannelTypesAllowed?.({
        orgId: "org-1",
        channelTypes: [AlertChannelType.Email, AlertChannelType.Slack]
      })
    ).rejects.toThrow("plan restriction");
    await expect(
      buildProvider({ pkiEnterpriseAlerting: true }).provider.assertChannelTypesAllowed?.({
        orgId: "org-1",
        channelTypes: [AlertChannelType.Slack]
      })
    ).resolves.toBeUndefined();
  });

  test("getResourceNames scopes the lookup to the caller's org", async () => {
    let lookup: { ids: string[]; orgId: string } | undefined;
    const { provider } = buildProvider({
      onFindNames: (ids, orgId) => {
        lookup = { ids, orgId };
      }
    });
    const names = await provider.getResourceNames?.({
      orgId: "org-1",
      resourceIds: ["7b0a6b54-3c1e-4f3a-9d5e-2f1b8c4d6e90"]
    });
    expect(lookup).toEqual({ ids: ["7b0a6b54-3c1e-4f3a-9d5e-2f1b8c4d6e90"], orgId: "org-1" });
    expect(names?.get("7b0a6b54-3c1e-4f3a-9d5e-2f1b8c4d6e90")).toBe("payments-api");
    const foreign = await provider.getResourceNames?.({
      orgId: "org-2",
      resourceIds: ["7b0a6b54-3c1e-4f3a-9d5e-2f1b8c4d6e90"]
    });
    expect(foreign?.size).toBe(0);
  });

  test("telemetry reports the same alertType values as the deprecated application routes", () => {
    const { provider } = buildProvider();
    expect(
      provider.getTelemetryEvent?.({
        action: AlertTelemetryAction.Create,
        orgId: "org-1",
        projectId: "proj-1",
        resourceId: "7b0a6b54-3c1e-4f3a-9d5e-2f1b8c4d6e90",
        eventType: EXPIRY_EVENT
      })
    ).toEqual({
      event: TelemetryEventType.PkiAlertCreated,
      properties: {
        orgId: "org-1",
        projectId: "proj-1",
        applicationId: "7b0a6b54-3c1e-4f3a-9d5e-2f1b8c4d6e90",
        alertScope: PkiAlertScope.Application,
        alertType: "expiration"
      }
    });
    expect(
      provider.getTelemetryEvent?.({
        action: AlertTelemetryAction.Delete,
        orgId: "org-1",
        projectId: "proj-1",
        resourceId: "7b0a6b54-3c1e-4f3a-9d5e-2f1b8c4d6e90",
        eventType: ISSUANCE_EVENT
      })?.event
    ).toBe(TelemetryEventType.PkiAlertDeleted);
  });

  test("only takes alerts bound to an application, with no filters", async () => {
    const { provider } = buildProvider({ abilityRules: [{ action: "create", subject: "pki-alerts" }] });
    expect(provider.supportsScopeWideAlerts).toBeUndefined();
    await expect(
      provider.assertPermission({
        action: AlertPermissionAction.Create,
        orgId: "org-1",
        projectId: "proj-1",
        resourceId: null,
        actor
      })
    ).rejects.toThrow("Application alerts require an application ID");
    await expect(provider.resolveProjectId?.({ orgId: "org-1", resourceId: null })).rejects.toThrow(
      "Application alerts require an application ID"
    );
    const eventSchema = provider.events.find((event) => event.key === ISSUANCE_EVENT)!.conditionSchema;
    expect(eventSchema.safeParse({ applicationIds: [APPLICATION_ID] }).success).toBe(false);
    expect(expiryConditionSchema(provider).safeParse({ alertBefore: "30d", profileIds: [PROFILE_ID] }).success).toBe(
      false
    );
  });

  test("handles application certificate sync failure alerts with application-scoped syncIds filter", async () => {
    const syncEventKey = "cert-manager.application.certificate-sync.failed";
    const syncId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const otherSyncId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    let findArgs: Record<string, unknown> | undefined;
    const { provider } = buildProvider({
      onFindByIds: (args) => {
        findArgs = args;
      }
    });

    const syncEvent = provider.events.find((event) => event.key === syncEventKey)!;
    expect(syncEvent.conditionSchema.safeParse(null).success).toBe(true);
    expect(syncEvent.conditionSchema.safeParse({ syncIds: [syncId] }).success).toBe(true);
    expect(syncEvent.conditionSchema.safeParse({ syncIds: [] }).success).toBe(false);
    expect(syncEvent.conditionSchema.safeParse({ applicationIds: [APPLICATION_ID] }).success).toBe(false);

    await expect(
      provider.assertConditionInScope!({
        projectId: "proj-1",
        resourceId: APPLICATION_ID,
        condition: { syncIds: [syncId] }
      })
    ).resolves.toBeUndefined();
    await expect(
      provider.assertConditionInScope!({
        projectId: "proj-1",
        resourceId: APPLICATION_ID,
        condition: { syncIds: [otherSyncId] }
      })
    ).rejects.toThrow("Certificate sync not found");
    await expect(
      provider.assertConditionInScope!({
        projectId: "proj-1",
        resourceId: APPLICATION_ID,
        condition: { syncIds: [otherSyncId, syncId] },
        previousCondition: { syncIds: [otherSyncId] }
      })
    ).resolves.toBeUndefined();

    const targets = await provider.findEventTargets({
      orgId: "org-1",
      projectId: "proj-1",
      resourceId: APPLICATION_ID,
      eventType: syncEventKey,
      condition: { syncIds: [syncId] },
      targetIds: [syncId],
      payload: {
        action: "sync-certificates",
        failureKind: "sync",
        failureMessage: "Permission denied",
        attemptedAt: "2026-12-20T10:00:00.000Z"
      }
    });
    expect(findArgs).toEqual({
      projectId: "proj-1",
      applicationId: APPLICATION_ID,
      syncIds: [syncId],
      filterSyncIds: [syncId]
    });

    const alertCtx = {
      id: "alert-sync",
      name: "app-sync-alert",
      orgId: "org-1",
      projectId: "proj-1",
      resourceType: "cert-manager.application",
      resourceId: APPLICATION_ID,
      eventType: syncEventKey,
      condition: { syncIds: [syncId] }
    };
    const viewUrl = await provider.buildViewUrl(alertCtx);
    expect(viewUrl).toBe(
      "https://app.infisical.com/organizations/org-1/cert-manager/applications/payments-api?selectedTab=syncs"
    );

    const payload = provider.buildPayload(alertCtx, targets, viewUrl);
    expect(payload.severity).toBe("error");
    expect(payload.webhookType).toBe("com.infisical.cert-manager.application.certificate-sync.failed");
    expect(payload.webhookSource).toBe(`/applications/${APPLICATION_ID}/alerts/alert-sync`);
    expect(payload.items[0].fields?.some((f) => f.label === "Application")).toBe(false);

    const filters = await provider.getFilters!({
      orgId: "org-1",
      projectId: "proj-1",
      alerts: [
        { id: "a-sync", condition: { syncIds: [syncId, otherSyncId] } },
        { id: "a-cert", condition: { alertBefore: "30d" } }
      ]
    });
    expect(filters.get("a-sync")).toEqual({
      certificateSyncs: [
        { id: syncId, name: "app-acm-sync" },
        { id: otherSyncId, name: null }
      ]
    });
    expect(filters.get("a-cert")).toEqual({});
  });
});

describe("certManagerApplicationAlertProviderFactory description", () => {
  test("sends the alert's description", () => {
    // Construction reads no dependency, so empty deps are enough to inspect the declared fields.
    const provider = certManagerApplicationAlertProviderFactory({} as never);

    expect(provider.resourceType).toBe("cert-manager.application");
    expect(provider.sendsAlertDescription).toBe(true);
  });
});
