import { ProjectType } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import { AuditLogEventClass, EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  OrgPermissionActions,
  OrgPermissionAuditLogsActions,
  OrgPermissionSubjects
} from "@app/domains/platform/organizations/ce/module";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";
import {
  ProjectPermissionActions,
  ProjectPermissionAuditLogsActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { FakeProjectsService } from "@app/domains/platform/projects/ce/testing/fake-projects-service";
import { ActorType } from "@app/lib/auth/actor-types";

import { AuditLogSettingsCache } from "../../data-access/audit-log-settings-cache";
import { EventClassOverrides } from "../../models/event-class-overrides";
import { InMemoryAuditLogSettingsStore } from "../../testing/in-memory-audit-log-settings-store";
import type { TAuditLogSettingsStores } from "../dependencies";
import { AuditLogSettingsService } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const ORG_ID = "org-1";
const PROJECT_ID = "p1";

const actorWith = (shouldUseNewPrivilegeSystem: boolean) =>
  ({
    principal: { type: ActorType.USER, id: "user-1", authMethod: null },
    org: { id: ORG_ID, rootOrgId: ORG_ID, parentOrgId: ORG_ID, shouldUseNewPrivilegeSystem }
  }) as unknown as TActorContext;

const fullEventClasses = [
  { eventClass: AuditLogEventClass.Authentication, isEnabled: true },
  { eventClass: AuditLogEventClass.Authorization, isEnabled: false }
];

const createHarness = ({
  canEditAuditLogs = true,
  canReadAuditLogs = true,
  planHasAuditLogs = true,
  shouldUseNewPrivilegeSystem = true
} = {}) => {
  const auditLogSettingsStore = new InMemoryAuditLogSettingsStore();
  const settingsUpdateLock = vi.fn<(scopeId: string) => Promise<void>>(async () => undefined);
  const transactionRunner = new InMemoryTransactionRunner<TAuditLogSettingsStores>(auditLogSettingsStore, (locks) => ({
    auditLogSettingsStore,
    auditLogSettingsLocks: { settingsUpdate: settingsUpdateLock },
    locks
  }));
  const keyStore = new InMemoryKeyStore();
  const organizationsService = new FakeOrganizationsService();
  organizationsService.orgs.set(ORG_ID, { shouldUseNewPrivilegeSystem });
  const projectsService = new FakeProjectsService();
  projectsService.rows.set(PROJECT_ID, {
    id: PROJECT_ID,
    name: "Project",
    slug: "project",
    orgId: ORG_ID,
    type: ProjectType.SecretManager
  });
  const orgPermissionService = {
    getOrgPermission: vi.fn(async () =>
      Permission.fromRules({
        rules: [
          { action: [OrgPermissionActions.Read, OrgPermissionActions.Edit], subject: OrgPermissionSubjects.Settings },
          ...(canReadAuditLogs
            ? [{ action: OrgPermissionAuditLogsActions.Read, subject: OrgPermissionSubjects.AuditLogs }]
            : []),
          ...(canEditAuditLogs
            ? [{ action: OrgPermissionAuditLogsActions.Edit, subject: OrgPermissionSubjects.AuditLogs }]
            : [])
        ]
      })
    )
  };
  const projectPermissionService = {
    getProjectPermission: vi.fn(async () =>
      Permission.fromRules({
        rules: [
          {
            action: [ProjectPermissionActions.Read, ProjectPermissionActions.Edit],
            subject: ProjectPermissionSub.Settings
          },
          ...(canReadAuditLogs
            ? [{ action: ProjectPermissionAuditLogsActions.Read, subject: ProjectPermissionSub.AuditLogs }]
            : []),
          ...(canEditAuditLogs
            ? [{ action: ProjectPermissionAuditLogsActions.Edit, subject: ProjectPermissionSub.AuditLogs }]
            : [])
        ]
      })
    )
  };
  const licenseService = new FakeLicenseService().setPlan(ORG_ID, { auditLogs: planHasAuditLogs });

  const service = new AuditLogSettingsService(
    auditLogSettingsStore,
    transactionRunner,
    new AuditLogSettingsCache(keyStore),
    organizationsService,
    projectsService,
    orgPermissionService as never,
    projectPermissionService as never,
    licenseService
  );
  return {
    service,
    auditLogSettingsStore,
    keyStore,
    organizationsService,
    projectsService,
    settingsUpdateLock,
    actor: actorWith(shouldUseNewPrivilegeSystem)
  };
};

const overridesOf = (authentication: boolean, authorization: boolean) =>
  EventClassOverrides.fromUpdate([
    { eventClass: AuditLogEventClass.Authentication, isEnabled: authentication },
    { eventClass: AuditLogEventClass.Authorization, isEnabled: authorization }
  ]);

describe("AuditLogSettingsService.getEffectiveSettings", () => {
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

describe("AuditLogSettingsService.updateOrgSettings", () => {
  test("should refuse an actor without edit on audit logs, even with edit on settings", async () => {
    // Setup
    const { service, actor, settingsUpdateLock } = createHarness({ canEditAuditLogs: false });

    // Action
    const result = service.updateOrgSettings({ actor, eventClasses: fullEventClasses });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
    expect(settingsUpdateLock).not.toHaveBeenCalled();
  });

  test("should still let an actor without edit on audit logs read them", async () => {
    // Setup
    const { service, actor } = createHarness({ canEditAuditLogs: false });

    // Action
    const settings = await service.getOrgSettings(actor);

    // Assert
    expect(settings.eventClasses).toHaveLength(4);
  });

  test("should refuse to read without read on audit logs, even with read on settings", async () => {
    // Setup
    const { service, actor } = createHarness({ canReadAuditLogs: false });

    // Action
    const result = service.getOrgSettings(actor);

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });

  test("should refuse to save on a plan without audit logs, but still let it read", async () => {
    // Setup
    const { service, actor, settingsUpdateLock } = createHarness({ planHasAuditLogs: false });

    // Action
    const result = service.updateOrgSettings({ actor, eventClasses: fullEventClasses });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message:
          "Audit log settings can only be changed on a plan that includes audit logs. Upgrade your plan to continue."
      })
    );
    expect(settingsUpdateLock).not.toHaveBeenCalled();
    expect((await service.getOrgSettings(actor)).eventClasses).toHaveLength(4);
  });

  test.each([
    [AuditLogEventClass.Management, false],
    [AuditLogEventClass.Management, true],
    [AuditLogEventClass.DataAccess, false],
    [AuditLogEventClass.DataAccess, true]
  ])("should refuse any %s entry (isEnabled=%s)", async (eventClass, isEnabled) => {
    // Setup
    const { service, actor, settingsUpdateLock } = createHarness();

    // Action
    const result = service.updateOrgSettings({ actor, eventClasses: [...fullEventClasses, { eventClass, isEnabled }] });

    // Assert
    await expect(result).rejects.toThrow(`Event class '${eventClass}' is always recorded and cannot be changed`);
    expect(settingsUpdateLock).not.toHaveBeenCalled();
  });

  test("should refuse a request that leaves a class out", async () => {
    // Setup
    const { service, actor } = createHarness();

    // Action
    const result = service.updateOrgSettings({
      actor,
      eventClasses: [{ eventClass: AuditLogEventClass.Authentication, isEnabled: false }]
    });

    // Assert
    await expect(result).rejects.toThrow(
      "Every event class except management and data-access must be included. Missing: authorization"
    );
  });

  test("should refuse a request that names a class twice", async () => {
    // Setup
    const { service, actor } = createHarness();

    // Action
    const result = service.updateOrgSettings({
      actor,
      eventClasses: [
        { eventClass: AuditLogEventClass.Authentication, isEnabled: false },
        { eventClass: AuditLogEventClass.Authentication, isEnabled: true },
        { eventClass: AuditLogEventClass.Authorization, isEnabled: false }
      ]
    });

    // Assert
    await expect(result).rejects.toThrow("Event class 'authentication' appears more than once");
  });

  test("should refuse to turn on authorization for an org on the legacy privilege system", async () => {
    // Setup
    const { service, actor, settingsUpdateLock } = createHarness({ shouldUseNewPrivilegeSystem: false });

    // Action
    const result = service.updateOrgSettings({
      actor,
      eventClasses: [
        { eventClass: AuditLogEventClass.Authentication, isEnabled: true },
        { eventClass: AuditLogEventClass.Authorization, isEnabled: true }
      ]
    });

    // Assert
    await expect(result).rejects.toThrow(
      "Permission denials are only recorded for organizations on the new privilege system"
    );
    expect(settingsUpdateLock).not.toHaveBeenCalled();
  });

  test("should let an org on the legacy privilege system save with authorization off", async () => {
    // Setup
    const { service, actor } = createHarness({ shouldUseNewPrivilegeSystem: false });

    // Action
    const settings = await service.updateOrgSettings({ actor, eventClasses: fullEventClasses });

    // Assert
    expect(settings.shouldUseNewPrivilegeSystem).toBe(false);
  });

  test("should replace only the org's settings, drop its cache and answer from the request", async () => {
    // Setup
    const { service, actor, auditLogSettingsStore, keyStore } = createHarness();
    await auditLogSettingsStore.replaceOverrides({ orgId: ORG_ID, projectId: PROJECT_ID }, overridesOf(false, false));
    await service.getEffectiveSettings(ORG_ID, PROJECT_ID);

    // Action
    const settings = await service.updateOrgSettings({
      actor,
      eventClasses: [
        { eventClass: AuditLogEventClass.Authorization, isEnabled: true },
        { eventClass: AuditLogEventClass.Authentication, isEnabled: false }
      ]
    });

    // Assert
    expect(auditLogSettingsStore.rows).toEqual([
      { orgId: ORG_ID, projectId: PROJECT_ID, eventClass: "authentication", isEnabled: false },
      { orgId: ORG_ID, projectId: PROJECT_ID, eventClass: "authorization", isEnabled: false },
      { orgId: ORG_ID, projectId: null, eventClass: "authentication", isEnabled: false },
      { orgId: ORG_ID, projectId: null, eventClass: "authorization", isEnabled: true }
    ]);
    expect(await keyStore.getItem(`audit-log-settings-org-${ORG_ID}`)).toBeNull();
    expect(await keyStore.getItem(`audit-log-settings-project-${ORG_ID}-${PROJECT_ID}`)).not.toBeNull();
    expect(settings).toEqual({
      shouldUseNewPrivilegeSystem: true,
      eventClasses: [
        { eventClass: AuditLogEventClass.Management, isEnabled: true },
        { eventClass: AuditLogEventClass.DataAccess, isEnabled: true },
        { eventClass: AuditLogEventClass.Authentication, isEnabled: false },
        { eventClass: AuditLogEventClass.Authorization, isEnabled: true }
      ]
    });
  });

  test("should take the org's settings lock before replacing its settings", async () => {
    // Setup
    const { service, actor, auditLogSettingsStore, settingsUpdateLock } = createHarness();
    const replaceOverrides = vi.spyOn(auditLogSettingsStore, "replaceOverrides");

    // Action
    await service.updateOrgSettings({ actor, eventClasses: fullEventClasses });

    // Assert
    expect(settingsUpdateLock).toHaveBeenCalledWith(ORG_ID);
    expect(settingsUpdateLock.mock.invocationCallOrder[0]).toBeLessThan(replaceOverrides.mock.invocationCallOrder[0]);
  });

  test("should still succeed when the cache can't be dropped after the write", async () => {
    // Setup
    const { service, actor, keyStore } = createHarness();
    vi.spyOn(keyStore, "deleteItem").mockRejectedValueOnce(new Error("redis down"));

    // Action
    const result = service.updateOrgSettings({ actor, eventClasses: fullEventClasses });

    // Assert
    await expect(result).resolves.toBeDefined();
  });
});

describe("AuditLogSettingsService.updateProjectSettings", () => {
  test("should refuse an actor without edit on audit logs, even with edit on settings", async () => {
    // Setup
    const { service, actor, settingsUpdateLock } = createHarness({ canEditAuditLogs: false });

    // Action
    const result = service.updateProjectSettings({ actor, projectId: PROJECT_ID, eventClasses: fullEventClasses });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
    expect(settingsUpdateLock).not.toHaveBeenCalled();
  });

  test("should replace the project's settings under the project's lock and drop only its cache", async () => {
    // Setup
    const { service, actor, auditLogSettingsStore, keyStore, settingsUpdateLock } = createHarness();
    await service.getEffectiveSettings(ORG_ID, PROJECT_ID);

    // Action
    await service.updateProjectSettings({ actor, projectId: PROJECT_ID, eventClasses: fullEventClasses });

    // Assert
    expect(settingsUpdateLock).toHaveBeenCalledWith(PROJECT_ID);
    expect((await auditLogSettingsStore.findOverrides({ orgId: ORG_ID, projectId: PROJECT_ID })).toJSON()).toEqual({
      authentication: true,
      authorization: false
    });
    expect(await keyStore.getItem(`audit-log-settings-project-${ORG_ID}-${PROJECT_ID}`)).toBeNull();
    expect(await keyStore.getItem(`audit-log-settings-org-${ORG_ID}`)).not.toBeNull();
  });

  test("should refuse to read without read on audit logs, even with read on settings", async () => {
    // Setup
    const { service, actor } = createHarness({ canReadAuditLogs: false });

    // Action
    const result = service.getProjectSettings({ actor, projectId: PROJECT_ID });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });

  test("should refuse to save on a plan without audit logs", async () => {
    // Setup
    const { service, actor } = createHarness({ planHasAuditLogs: false });

    // Action
    const result = service.updateProjectSettings({ actor, projectId: PROJECT_ID, eventClasses: fullEventClasses });

    // Assert
    await expect(result).rejects.toThrow("Audit log settings can only be changed on a plan that includes audit logs");
  });

  test("should refuse a project that doesn't exist", async () => {
    // Setup
    const { service, actor } = createHarness();

    // Action
    const result = service.getProjectSettings({ actor, projectId: "missing" });

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: "Project with ID 'missing' not found" }));
  });
});
