import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { AuditLogEventClass, EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";

import { AuditLogSettingsCache } from "../../data-access/audit-log-settings-cache";
import { EventClassOverrides } from "../../models/event-class-overrides";
import { InMemoryAuditLogSettingsStore } from "../../testing/in-memory-audit-log-settings-store";
import { AuditRecordingSettingsService } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const ORG_ID = "org-1";
const PROJECT_ID = "p1";

const createHarness = ({ shouldUseNewPrivilegeSystem = true } = {}) => {
  const auditLogSettingsStore = new InMemoryAuditLogSettingsStore();
  const keyStore = new InMemoryKeyStore();
  const organizationsService = new FakeOrganizationsService();
  organizationsService.orgs.set(ORG_ID, { shouldUseNewPrivilegeSystem });
  const service = new AuditRecordingSettingsService(
    auditLogSettingsStore,
    new AuditLogSettingsCache(keyStore),
    organizationsService
  );
  return { service, auditLogSettingsStore, keyStore, organizationsService };
};

const overridesOf = (authentication: boolean, authorization: boolean) =>
  EventClassOverrides.fromUpdate(
    [
      { eventClass: AuditLogEventClass.Authentication, isEnabled: authentication },
      { eventClass: AuditLogEventClass.Authorization, isEnabled: authorization }
    ],
    { shouldUseNewPrivilegeSystem: true }
  );

describe("AuditRecordingSettingsService.getEffectiveSettings", () => {
  test("should use the project's own setting or the default, never the org's", async () => {
    // Setup
    const { service, auditLogSettingsStore } = createHarness();
    await auditLogSettingsStore.replaceOverrides({ orgId: ORG_ID, projectId: null }, overridesOf(false, false));

    // Action
    const projectSettings = await service.getEffectiveSettings(ORG_ID, PROJECT_ID);
    const orgSettings = await service.getEffectiveSettings(ORG_ID);

    // Assert
    expect(projectSettings?.isEventEnabled(EventType.USER_LOGIN)).toBe(true);
    expect(orgSettings?.isEventEnabled(EventType.USER_LOGIN)).toBe(false);
  });

  test("should cache each scope's settings, the org's with its privilege system", async () => {
    // Setup
    const { service, auditLogSettingsStore, keyStore } = createHarness({ shouldUseNewPrivilegeSystem: false });
    await auditLogSettingsStore.replaceOverrides({ orgId: ORG_ID, projectId: PROJECT_ID }, overridesOf(false, false));

    // Action
    await service.getEffectiveSettings(ORG_ID, PROJECT_ID);

    // Assert
    expect(JSON.parse((await keyStore.getItem(`audit-log-settings-org-${ORG_ID}`)) as string)).toEqual({
      overrides: {},
      shouldUseNewPrivilegeSystem: false
    });
    expect(
      JSON.parse((await keyStore.getItem(`audit-log-settings-project-${ORG_ID}-${PROJECT_ID}`)) as string)
    ).toEqual({ authentication: false, authorization: false });
  });

  test("should cache a project without settings as empty, so it isn't read again", async () => {
    // Setup
    const { service, keyStore } = createHarness();

    // Action
    await service.getEffectiveSettings(ORG_ID, "p-none");

    // Assert
    expect(await keyStore.getItem(`audit-log-settings-project-${ORG_ID}-p-none`)).toBe("{}");
  });

  test("should serve both scopes from the cache without reading the database", async () => {
    // Setup
    const { service, auditLogSettingsStore, organizationsService, keyStore } = createHarness();
    await keyStore.setItemWithExpiry(
      `audit-log-settings-org-${ORG_ID}`,
      600,
      JSON.stringify({ overrides: { authentication: false }, shouldUseNewPrivilegeSystem: false })
    );
    await keyStore.setItemWithExpiry(
      `audit-log-settings-project-${ORG_ID}-${PROJECT_ID}`,
      600,
      JSON.stringify({ authorization: true })
    );
    const findOverrides = vi.spyOn(auditLogSettingsStore, "findOverrides");
    const findOrg = vi.spyOn(organizationsService, "findAnyOrganization");

    // Action
    const settings = await service.getEffectiveSettings(ORG_ID, PROJECT_ID);

    // Assert
    expect(findOverrides).not.toHaveBeenCalled();
    expect(findOrg).not.toHaveBeenCalled();
    expect(settings?.toJSON()).toEqual({
      org: { authentication: false },
      project: { authorization: true },
      shouldUseNewPrivilegeSystem: false
    });
  });

  test("should answer null, so everything is recorded, when the database read fails", async () => {
    // Setup
    const { service, auditLogSettingsStore } = createHarness();
    vi.spyOn(auditLogSettingsStore, "findOverrides").mockRejectedValueOnce(new Error("db down"));

    // Action
    const settings = await service.getEffectiveSettings(ORG_ID, PROJECT_ID);

    // Assert
    expect(settings).toBeNull();
  });

  test("should answer null for an org that doesn't exist", async () => {
    // Setup
    const { service, organizationsService } = createHarness();
    organizationsService.missing.add(ORG_ID);

    // Action
    const settings = await service.getEffectiveSettings(ORG_ID);

    // Assert
    expect(settings).toBeNull();
  });

  test("should read through the cache when Redis fails", async () => {
    // Setup
    const { service, keyStore } = createHarness();
    vi.spyOn(keyStore, "getItems").mockRejectedValueOnce(new Error("redis down"));

    // Action
    const settings = await service.getEffectiveSettings(ORG_ID);

    // Assert
    expect(settings?.shouldUseNewPrivilegeSystem).toBe(true);
  });
});
