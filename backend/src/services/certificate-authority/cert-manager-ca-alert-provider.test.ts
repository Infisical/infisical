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

import { TCaAlertCertificate } from "./cert-manager-ca-alert-dal";
import { certManagerCaAlertProviderFactory, TCertManagerCaAlertProviderDep } from "./cert-manager-ca-alert-provider";

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ SITE_URL: "https://app.infisical.com" })
}));

const RESOURCE_TYPE = "cert-manager.certificate-authority";
const EXPIRY_EVENT = "cert-manager.certificate-authority.certificate.expiry";
const CA_ID = "2c9e4f1a-6b3d-4e8a-9f0c-1d5b7a3e6c24";
const OTHER_CA_ID = "8f1d3b6e-4a2c-4d9f-b7e0-3c5a9e1f2d68";
const CA_CERT_ID = "5d2b8e4f-1a3c-4b7d-9e6f-0c8a2d4b6e13";
const RENEWED_CA_CERT_ID = "e3a1c7f5-9b2d-4f6a-8c0e-4d6b8f2a1c35";
const SIGNER_ID = "7b0a6b54-3c1e-4f3a-9d5e-2f1b8c4d6e90";

const NOT_AFTER = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);

const expiringCa = (overrides: Partial<TCaAlertCertificate> = {}): TCaAlertCertificate => ({
  id: CA_ID,
  certificateId: CA_CERT_ID,
  name: "root-ca",
  status: "active",
  type: "root",
  commonName: "Example Root CA",
  serialNumber: "0a1b2c",
  notBefore: new Date("2026-01-01T00:00:00.000Z"),
  notAfter: NOT_AFTER,
  ...overrides
});

const caAlert: TAlertContext = {
  id: "alert-1",
  name: "ca-expiry",
  orgId: "org-1",
  projectId: "proj-1",
  resourceType: RESOURCE_TYPE,
  resourceId: null,
  eventType: EXPIRY_EVENT,
  condition: { alertBefore: "30d" }
};

const alreadyAlerted = { alertId: "alert-1", channelIds: ["channel-1"], since: new Date() };

const DELIVERED = [
  { targetId: CA_CERT_ID, lastDeliveredAt: new Date("2026-01-01T00:00:00Z"), deliveredOnEveryChannelSince: true }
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
  cas?: TCaAlertCertificate[];
  onFindExpiring?: (args: Record<string, unknown>) => void;
  onFindCaIds?: (ids: string[]) => void;
  onListDelivered?: (filter: unknown) => void;
  abilityRules?: { action: string; subject: string }[];
  projectRoles?: string[];
  pkiEnterpriseAlerting?: boolean;
}) =>
  certManagerCaAlertProviderFactory({
    certManagerCaAlertDAL: {
      findExpiringCas: async (args: Record<string, unknown>) => {
        opts?.onFindExpiring?.(args);
        return opts?.cas ?? [];
      },
      findProjectInternalCaIds: async (_projectId: string, ids: string[]) => {
        opts?.onFindCaIds?.(ids);
        return ids.filter((id) => id.toLowerCase() === CA_ID);
      },
      findCaNamesByIds: async (_projectId: string, ids: string[]) =>
        ids.includes(CA_ID) ? [{ id: CA_ID, name: "root-ca" }] : []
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
    certManagerProjectResolver: { getActiveProjectId: async (orgId: string) => (orgId === "org-1" ? "proj-1" : null) },
    alertDispatchService: {
      listDeliveredTargets: async (filter: unknown) => {
        opts?.onListDelivered?.(filter);
        return DELIVERED;
      }
    }
  } as unknown as TCertManagerCaAlertProviderDep);

describe("cert manager CA alert provider", () => {
  test("owns one scheduled event that takes alertBefore, dailyReminder and caIds", () => {
    const provider = buildProvider();
    expect(provider.resourceType).toBe(RESOURCE_TYPE);
    expect(provider.events.map((event) => event.key)).toEqual([EXPIRY_EVENT]);

    const [event] = provider.events;
    expect(event.triggerType).toBe("scheduled");
    expect(event.conditionSchema.safeParse({ alertBefore: "1y", dailyReminder: true }).success).toBe(true);
    expect(event.conditionSchema.safeParse({ alertBefore: "400d" }).success).toBe(false);
    expect(event.conditionSchema.safeParse({ alertBefore: "30d", signerIds: [SIGNER_ID] }).success).toBe(false);
    expect(event.conditionSchema.safeParse({ alertBefore: "30d", caIds: [CA_ID] }).success).toBe(true);
    expect(event.conditionSchema.safeParse({ alertBefore: "30d", caIds: [] }).success).toBe(false);
    expect(event.conditionSchema.safeParse({ alertBefore: "30d", caIds: ["not-a-uuid"] }).success).toBe(false);
    expect(event.conditionSchema.safeParse({ alertBefore: "30d", caIds: [CA_ID, CA_ID.toUpperCase()] }).success).toBe(
      false
    );
  });

  test("scans the project's CAs, and nothing for a bound alert or one with no channels", async () => {
    let scanArgs: Record<string, unknown> | undefined;
    const deliveredLookups: unknown[] = [];
    const provider = buildProvider({
      cas: [expiringCa()],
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

    await expect(provider.findScheduledTargets(input)).resolves.toEqual([expiringCa()]);
    expect(scanArgs).toMatchObject({ projectId: "proj-1", alertBeforeInterval: "14 days", asOf });
    expect(await (scanArgs!.listDelivered as (ids: string[]) => Promise<unknown>)([CA_CERT_ID])).toEqual(DELIVERED);
    expect(deliveredLookups).toEqual([{ ...alreadyAlerted, targetIds: [CA_CERT_ID] }]);
    expect(scanArgs?.caIds).toBeUndefined();
    await provider.findScheduledTargets({ ...input, condition: { alertBefore: "2w", caIds: [CA_ID] } });
    expect(scanArgs).toMatchObject({ caIds: [CA_ID] });
    await expect(provider.findScheduledTargets({ ...input, resourceId: CA_ID })).resolves.toEqual([]);
    await expect(
      provider.findScheduledTargets({ ...input, alreadyAlerted: { ...alreadyAlerted, channelIds: [] } })
    ).resolves.toEqual([]);
  });

  test("creating or editing one requires a project admin, reading and deleting only PKI alert access", async () => {
    const create = { action: AlertPermissionAction.Create, orgId: "org-1", projectId: "proj-1", actor };

    await expect(buildProvider({ projectRoles: ["admin"] }).assertPermission(create)).resolves.toBeUndefined();
    await expect(buildProvider({ projectRoles: ["member"] }).assertPermission(create)).rejects.toThrow(
      "only Certificate Manager admins"
    );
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

    await expect(provider.assertPermission({ ...bound, resourceId: CA_ID })).rejects.toThrow(
      "aren't bound to a single certificate authority"
    );
    await expect(provider.assertResourceInScope({ orgId: "org-1", resourceId: CA_ID })).rejects.toThrow(
      "aren't bound to a single certificate authority"
    );
    await expect(provider.resolveProjectId?.({ orgId: "org-1", resourceId: CA_ID })).rejects.toThrow(
      "aren't bound to a single certificate authority"
    );
    await expect(provider.resolveProjectId?.({ orgId: "org-1" })).resolves.toBe("proj-1");
  });

  test("assertConditionInScope rejects CAs that aren't internal CAs of the project, checking only added IDs", async () => {
    const lookups: string[][] = [];
    const provider = buildProvider({ onFindCaIds: (ids) => lookups.push(ids) });

    await expect(
      provider.assertConditionInScope?.({ projectId: "proj-1", condition: { alertBefore: "30d", caIds: [CA_ID] } })
    ).resolves.toBeUndefined();
    await expect(
      provider.assertConditionInScope?.({
        projectId: "proj-1",
        condition: { alertBefore: "30d", caIds: [OTHER_CA_ID] }
      })
    ).rejects.toThrow(`Internal certificate authority not found in Certificate Manager: '${OTHER_CA_ID}'`);

    lookups.length = 0;
    await expect(
      provider.assertConditionInScope?.({
        projectId: "proj-1",
        condition: { alertBefore: "30d", caIds: [OTHER_CA_ID, CA_ID] },
        previousCondition: { alertBefore: "30d", caIds: [OTHER_CA_ID] }
      })
    ).resolves.toBeUndefined();
    expect(lookups).toEqual([[CA_ID]]);
  });

  test("getFilters names each filtered CA, and a deleted one with a null name", async () => {
    const filters = await buildProvider().getFilters?.({
      orgId: "org-1",
      projectId: "proj-1",
      alerts: [
        { id: "alert-1", condition: { alertBefore: "30d", caIds: [CA_ID, OTHER_CA_ID] } },
        { id: "alert-2", condition: { alertBefore: "30d" } }
      ]
    });

    expect(filters?.get("alert-1")).toEqual({
      certificateAuthorities: [
        { id: CA_ID, name: "root-ca" },
        { id: OTHER_CA_ID, name: null }
      ]
    });
    expect(filters?.get("alert-2")).toEqual({ certificateAuthorities: [] });
  });

  test("buildPayload names the CA, links to it, and delivers under its own key", async () => {
    const provider = buildProvider();
    const viewUrl = await provider.buildViewUrl(caAlert);
    const payload = provider.buildPayload(caAlert, [expiringCa()], viewUrl);

    expect(viewUrl).toBe("https://app.infisical.com/organizations/org-1/cert-manager/certificate-authorities");
    expect(payload.eventKey).toBe(EXPIRY_EVENT);
    expect(payload.webhookType).toBe(`com.infisical.${EXPIRY_EVENT}`);
    expect(payload.webhookSource).toBe("/alerts/alert-1");
    expect(payload.resourceKind).toBe("CA Certificate");
    expect(payload.summary).toBe("1 CA certificate expiring within 30 days");
    expect(payload.items[0].title).toBe("root-ca");
    expect(payload.items[0].summary).toMatch(/^Certificate of CA 'root-ca' expires on /);
    expect(payload.items[0].url).toBe(`https://app.infisical.com/organizations/org-1/cert-manager/ca/${CA_ID}`);
    expect(payload.items[0].fields?.[0]).toEqual({ label: "Common Name", value: "Example Root CA" });
    expect(payload.items[0].resource).toMatchObject({
      id: CA_ID,
      certificateId: CA_CERT_ID,
      name: "root-ca",
      type: "root",
      status: "active"
    });
    expect(provider.dedupWindowHours?.({ alertBefore: "30d" })).toBe(44);
  });

  test("keys each delivery by the CA's current certificate, so a new certificate isn't held back by the old one", () => {
    const provider = buildProvider();
    const renewed = expiringCa({ certificateId: RENEWED_CA_CERT_ID });

    expect(provider.targetId(expiringCa())).toBe(CA_CERT_ID);
    expect(provider.targetId(renewed)).toBe(RENEWED_CA_CERT_ID);
    expect(provider.buildPayload(caAlert, [renewed], "https://example.com").items[0].id).toBe(RENEWED_CA_CERT_ID);
  });

  test("leaves out the serial number field when the CA has none", () => {
    const payload = buildProvider().buildPayload(caAlert, [expiringCa({ serialNumber: null })], "https://example.com");
    expect(payload.items[0].fields?.map((field) => field.label)).toEqual(["Common Name", "Expires"]);
  });

  test("leaves out the common name field when the CA has none", () => {
    const payload = buildProvider().buildPayload(caAlert, [expiringCa({ commonName: "" })], "https://example.com");
    expect(payload.items[0].fields?.map((field) => field.label)).toEqual(["Serial Number", "Expires"]);
  });

  test("maps alert creation to PKI alert telemetry", () => {
    expect(
      buildProvider().getTelemetryEvent?.({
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
        alertType: "ca-certificate-expiration"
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
  });
});

describe("certManagerCaAlertProviderFactory description", () => {
  test("sends the alert's description", () => {
    // Construction reads no dependency, so empty deps are enough to inspect the declared fields.
    const provider = certManagerCaAlertProviderFactory({} as never);

    expect(provider.resourceType).toBe("cert-manager.certificate-authority");
    expect(provider.sendsAlertDescription).toBe(true);
  });
});
