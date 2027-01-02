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

import { TSignerAlertCertificate } from "./cert-manager-signer-alert-dal";
import {
  certManagerSignerAlertProviderFactory,
  TCertManagerSignerAlertProviderDep
} from "./cert-manager-signer-alert-provider";

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ SITE_URL: "https://app.infisical.com" })
}));

const RESOURCE_TYPE = "cert-manager.signer";
const EXPIRY_EVENT = "cert-manager.signer.certificate.expiry";
const APPLICATION_ID = "7b0a6b54-3c1e-4f3a-9d5e-2f1b8c4d6e90";
const SIGNER_ID = "2c9e4f1a-6b3d-4e8a-9f0c-1d5b7a3e6c24";
const OTHER_SIGNER_ID = "8f1d3b6e-4a2c-4d9f-b7e0-3c5a9e1f2d68";

const NOT_AFTER = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);

const signerCertificate = (overrides: Partial<TSignerAlertCertificate> = {}): TSignerAlertCertificate => ({
  id: "cert-signer",
  serialNumber: "0a1b2c",
  commonName: "release signing",
  altNames: null,
  status: "active",
  notBefore: new Date("2026-01-01T00:00:00.000Z"),
  notAfter: NOT_AFTER,
  signerIds: ["signer-1"],
  signerNames: ["release-signer"],
  ...overrides
});

const signerAlert: TAlertContext = {
  id: "alert-1",
  name: "signer-expiry",
  orgId: "org-1",
  projectId: "proj-1",
  resourceType: RESOURCE_TYPE,
  resourceId: null,
  eventType: EXPIRY_EVENT,
  condition: { alertBefore: "30d" }
};

const alreadyAlerted = { alertId: "alert-1", channelIds: ["channel-1"], since: new Date() };

const DELIVERED = [
  { targetId: "cert-0", lastDeliveredAt: new Date("2026-01-01T00:00:00Z"), deliveredOnEveryChannelSince: false }
];

const actor = {
  principal: { type: "user", id: "u1", authMethod: null },
  org: { id: "org-1" }
} as never;

const alertRules = [
  { action: "create", subject: "pki-alerts" },
  { action: "edit", subject: "pki-alerts" },
  { action: "read", subject: "pki-alerts" }
];

const buildProvider = (opts?: {
  certificates?: TSignerAlertCertificate[];
  onFindExpiring?: (args: Record<string, unknown>) => void;
  onFindSignerIds?: (ids: string[]) => void;
  abilityRules?: { action: string; subject: string }[];
  projectRoles?: string[];
  pkiEnterpriseAlerting?: boolean;
  onListDelivered?: (filter: unknown) => void;
}) =>
  certManagerSignerAlertProviderFactory({
    alertDispatchService: {
      listDeliveredTargets: async (filter: unknown) => {
        opts?.onListDelivered?.(filter);
        return DELIVERED;
      }
    },
    certManagerSignerAlertDAL: {
      findExpiringSignerCertificates: async (args: Record<string, unknown>) => {
        opts?.onFindExpiring?.(args);
        return opts?.certificates ?? [];
      },
      findProjectSignerIds: async (_projectId: string, ids: string[]) => {
        opts?.onFindSignerIds?.(ids);
        return ids.filter((id) => id.toLowerCase() === SIGNER_ID);
      },
      findSignerNamesByIds: async (_projectId: string, ids: string[]) =>
        ids.includes(SIGNER_ID) ? [{ id: SIGNER_ID, name: "release-signer" }] : []
    },
    projectPermissionService: {
      getProjectPermission: async () =>
        Object.assign(Permission.fromRules({ rules: (opts?.abilityRules ?? alertRules) as never }), {
          hasRole: ({ slug }: { slug: string }) => (opts?.projectRoles ?? []).includes(slug)
        })
    },
    licenseService: new FakeLicenseService().setPlan("org-1", {
      pkiEnterpriseAlerting: opts?.pkiEnterpriseAlerting ?? false
    }),
    certManagerProjectResolver: { getActiveProjectId: async (orgId: string) => (orgId === "org-1" ? "proj-1" : null) }
  } as unknown as TCertManagerSignerAlertProviderDep);

describe("cert manager signer alert provider", () => {
  test("owns one scheduled event that takes alertBefore, dailyReminder and signerIds", () => {
    const provider = buildProvider();
    expect(provider.resourceType).toBe(RESOURCE_TYPE);
    expect(provider.events.map((event) => event.key)).toEqual([EXPIRY_EVENT]);

    const [event] = provider.events;
    expect(event.triggerType).toBe("scheduled");
    expect(event.conditionSchema.safeParse({ alertBefore: "30d", dailyReminder: true }).success).toBe(true);
    expect(event.conditionSchema.safeParse({ alertBefore: "30d", applicationIds: [APPLICATION_ID] }).success).toBe(
      false
    );
    expect(event.conditionSchema.safeParse({ alertBefore: "400d" }).success).toBe(false);
    expect(event.conditionSchema.safeParse({ alertBefore: "30d", signerIds: [SIGNER_ID] }).success).toBe(true);
    expect(event.conditionSchema.safeParse({ alertBefore: "30d", signerIds: [] }).success).toBe(false);
    expect(event.conditionSchema.safeParse({ alertBefore: "30d", signerIds: ["not-a-uuid"] }).success).toBe(false);
    expect(
      event.conditionSchema.safeParse({ alertBefore: "30d", signerIds: [SIGNER_ID, SIGNER_ID.toUpperCase()] }).success
    ).toBe(false);
  });

  test("scans every active signer's certificate, and nothing for a bound alert or one with no channels", async () => {
    let scanArgs: Record<string, unknown> | undefined;
    const deliveredLookups: unknown[] = [];
    const provider = buildProvider({
      certificates: [signerCertificate()],
      onFindExpiring: (args) => {
        scanArgs = args;
      },
      onListDelivered: (filter) => deliveredLookups.push(filter)
    });
    const asOf = new Date("2026-10-01T00:00:00.000Z");
    const input = {
      orgId: "org-1",
      projectId: "proj-1",
      resourceId: null,
      eventType: EXPIRY_EVENT,
      condition: { alertBefore: "2w" },
      asOf,
      alreadyAlerted
    };

    await expect(provider.findScheduledTargets(input)).resolves.toEqual([signerCertificate()]);
    expect(scanArgs).toMatchObject({ projectId: "proj-1", alertBeforeInterval: "14 days", asOf });
    expect(deliveredLookups).toEqual([]);
    expect(await (scanArgs!.listDelivered as (ids: string[]) => Promise<unknown>)(["cert-0"])).toEqual(DELIVERED);
    expect(deliveredLookups).toEqual([{ ...alreadyAlerted, targetIds: ["cert-0"] }]);
    expect(scanArgs?.signerIds).toBeUndefined();
    await provider.findScheduledTargets({ ...input, condition: { alertBefore: "2w", signerIds: [SIGNER_ID] } });
    expect(scanArgs).toMatchObject({ signerIds: [SIGNER_ID] });
    await expect(provider.findScheduledTargets({ ...input, resourceId: APPLICATION_ID })).resolves.toEqual([]);
    await expect(
      provider.findScheduledTargets({ ...input, alreadyAlerted: { ...alreadyAlerted, channelIds: [] } })
    ).resolves.toEqual([]);
    expect(deliveredLookups).toHaveLength(1);
  });

  test("creating or editing one requires a project admin, reading and deleting only PKI alert access", async () => {
    const create = { action: AlertPermissionAction.Create, orgId: "org-1", projectId: "proj-1", actor };

    await expect(buildProvider({ projectRoles: ["admin"] }).assertPermission(create)).resolves.toBeUndefined();
    await expect(
      buildProvider({
        abilityRules: [...alertRules, { action: "read", subject: "code-signers" }],
        projectRoles: ["member"]
      }).assertPermission(create)
    ).rejects.toThrow("only Certificate Manager admins");
    await expect(buildProvider().assertPermission({ ...create, action: AlertPermissionAction.Edit })).rejects.toThrow(
      "only Certificate Manager admins"
    );
    await expect(
      buildProvider().assertPermission({ ...create, action: AlertPermissionAction.Read })
    ).resolves.toBeUndefined();
    await expect(
      buildProvider({ abilityRules: [], projectRoles: ["admin"] }).assertPermission(create)
    ).rejects.toThrow();
  });

  test("refuses a resource everywhere a caller can name one", async () => {
    const provider = buildProvider({ projectRoles: ["admin"] });
    const bound = { action: AlertPermissionAction.Create, orgId: "org-1", projectId: "proj-1", actor };

    await expect(provider.assertPermission({ ...bound, resourceId: APPLICATION_ID })).rejects.toThrow(
      "aren't bound to a single signer"
    );
    await expect(provider.assertResourceInScope({ orgId: "org-1", resourceId: APPLICATION_ID })).rejects.toThrow(
      "aren't bound to a single signer"
    );
    await expect(provider.resolveProjectId?.({ orgId: "org-1", resourceId: APPLICATION_ID })).rejects.toThrow(
      "aren't bound to a single signer"
    );
    await expect(provider.resolveProjectId?.({ orgId: "org-1" })).resolves.toBe("proj-1");
    await expect(provider.resolveProjectId?.({ orgId: "org-2" })).rejects.toThrow("Certificate Manager isn't set up");
  });

  test("assertConditionInScope rejects signers outside the project, checking only the IDs an update adds", async () => {
    const lookups: string[][] = [];
    const provider = buildProvider({ onFindSignerIds: (ids) => lookups.push(ids) });

    await expect(
      provider.assertConditionInScope?.({
        projectId: "proj-1",
        condition: { alertBefore: "30d", signerIds: [SIGNER_ID] }
      })
    ).resolves.toBeUndefined();
    await expect(
      provider.assertConditionInScope?.({
        projectId: "proj-1",
        condition: { alertBefore: "30d", signerIds: [OTHER_SIGNER_ID] }
      })
    ).rejects.toThrow(`Signer not found in Certificate Manager: '${OTHER_SIGNER_ID}'`);

    lookups.length = 0;
    await expect(
      provider.assertConditionInScope?.({
        projectId: "proj-1",
        condition: { alertBefore: "30d", signerIds: [OTHER_SIGNER_ID, SIGNER_ID] },
        previousCondition: { alertBefore: "30d", signerIds: [OTHER_SIGNER_ID] }
      })
    ).resolves.toBeUndefined();
    expect(lookups).toEqual([[SIGNER_ID]]);
  });

  test("getFilters names each filtered signer, and a deleted one with a null name", async () => {
    const filters = await buildProvider().getFilters?.({
      orgId: "org-1",
      projectId: "proj-1",
      alerts: [
        { id: "alert-1", condition: { alertBefore: "30d", signerIds: [SIGNER_ID, OTHER_SIGNER_ID] } },
        { id: "alert-2", condition: { alertBefore: "30d" } }
      ]
    });

    expect(filters?.get("alert-1")).toEqual({
      signers: [
        { id: SIGNER_ID, name: "release-signer" },
        { id: OTHER_SIGNER_ID, name: null }
      ]
    });
    expect(filters?.get("alert-2")).toEqual({ signers: [] });
  });

  test("buildPayload names the signer, links to Code Signing, and delivers under its own key", async () => {
    const provider = buildProvider();
    const viewUrl = await provider.buildViewUrl(signerAlert);
    const payload = provider.buildPayload(signerAlert, [signerCertificate()], viewUrl);

    expect(viewUrl).toBe("https://app.infisical.com/organizations/org-1/cert-manager/code-signing");
    expect(payload.eventKey).toBe(EXPIRY_EVENT);
    expect(payload.webhookType).toBe(`com.infisical.${EXPIRY_EVENT}`);
    expect(payload.webhookSource).toBe("/alerts/alert-1");
    expect(payload.resourceKind).toBe("Signer Certificate");
    expect(payload.resourceOwnerKind).toBe("Certificate Manager");
    expect(payload.eventLabel).toBe("Expiration");
    expect(payload.summary).toBe("1 signer certificate expiring within 30 days");
    expect(payload.items[0].summary).toMatch(/^Certificate 'release signing' of signer 'release-signer' expires on /);
    expect(payload.items[0].fields?.[0]).toEqual({ label: "Signer", value: "release-signer" });
    expect(payload.items[0].resource).toMatchObject({ signerIds: ["signer-1"], signerNames: ["release-signer"] });
    expect(provider.dedupWindowHours?.({ alertBefore: "30d" })).toBe(44);
    expect(provider.dedupWindowHours?.({ alertBefore: "30d", dailyReminder: true })).toBe(20);
  });

  // A Product Member assigned only to a signer can open Code Signing but not the certificate page,
  // which needs product-wide certificate access or assignment to the certificate's application.
  test("buildPayload gives signer certificates no link to the certificate page", async () => {
    const provider = buildProvider();
    const viewUrl = await provider.buildViewUrl(signerAlert);
    const payload = provider.buildPayload(signerAlert, [signerCertificate()], viewUrl);
    expect(payload.items[0]).not.toHaveProperty("url");
  });

  test("a certificate shared by several signers is one item naming every signer", () => {
    const payload = buildProvider().buildPayload(
      signerAlert,
      [signerCertificate({ signerIds: ["signer-1", "signer-2"], signerNames: ["build-signer", "release-signer"] })],
      "https://example.com"
    );

    expect(payload.items).toHaveLength(1);
    expect(payload.items[0].summary).toMatch(
      /^Certificate 'release signing' of signers 'build-signer', 'release-signer' expires on /
    );
    expect(payload.items[0].fields?.[0]).toEqual({ label: "Signers", value: "build-signer, release-signer" });
  });

  test("maps alert creation to PKI alert telemetry", () => {
    const provider = buildProvider();

    expect(
      provider.getTelemetryEvent?.({
        action: AlertTelemetryAction.Create,
        orgId: "org-1",
        projectId: "proj-1",
        resourceId: null,
        eventType: EXPIRY_EVENT
      })
    ).toEqual({
      event: TelemetryEventType.PkiAlertCreated,
      properties: {
        orgId: "org-1",
        projectId: "proj-1",
        alertScope: PkiAlertScope.CertificateManager,
        alertType: "signer-certificate-expiration"
      }
    });
  });

  test("gates channels other than email on the enterprise alerting plan", async () => {
    await expect(
      buildProvider().assertChannelTypesAllowed?.({ orgId: "org-1", channelTypes: [AlertChannelType.Webhook] })
    ).rejects.toThrow("plan restriction");
    await expect(
      buildProvider().assertChannelTypesAllowed?.({ orgId: "org-1", channelTypes: [AlertChannelType.Email] })
    ).resolves.toBeUndefined();
    await expect(
      buildProvider({ pkiEnterpriseAlerting: true }).assertChannelTypesAllowed?.({
        orgId: "org-1",
        channelTypes: [AlertChannelType.Webhook]
      })
    ).resolves.toBeUndefined();
  });
});

describe("certManagerSignerAlertProviderFactory description", () => {
  test("sends the alert's description", () => {
    // Construction reads no dependency, so empty deps are enough to inspect the declared fields.
    const provider = certManagerSignerAlertProviderFactory({} as never);

    expect(provider.resourceType).toBe("cert-manager.signer");
    expect(provider.sendsAlertDescription).toBe(true);
  });
});
