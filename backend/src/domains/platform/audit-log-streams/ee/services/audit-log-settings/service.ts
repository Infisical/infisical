import type { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError } from "@app/domains/lib/errors";
import type { TTransactionRunner } from "@app/domains/lib/transactions";
import type { TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionAuditLogsActions,
  type TOrganizationsService,
  type TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  ProjectPermissionAuditLogsActions,
  type TProjectPermissionService,
  type TProjectsService
} from "@app/domains/platform/projects/ce/module";
import { logger } from "@app/lib/logger";

import type { TAuditRecordingSettingsService } from "../../../ce/services/dependencies";
import { AuditLogSettings } from "../../models/audit-log-settings";
import { EventClassOverrides, type TEventClassSetting } from "../../models/event-class-overrides";
import type {
  TAuditLogSettingsCache,
  TAuditLogSettingsScope,
  TAuditLogSettingsStore,
  TAuditLogSettingsStores
} from "../dependencies";
import {
  assertOrgAuditLogPermission,
  assertPlanIncludesAuditLogs,
  assertProjectAuditLogPermission
} from "../helpers/audit-log-access";

export type TAuditLogSettingsView = { eventClasses: TEventClassSetting[]; shouldUseNewPrivilegeSystem: boolean };

export type TAuditLogSettingsService = TAuditRecordingSettingsService & {
  getEffectiveSettings(orgId: string, projectId?: string | null): Promise<AuditLogSettings | null>;
  getOrgSettings(actor: TActorContext): Promise<TAuditLogSettingsView>;
  // Replaces the org's settings: every configurable class has to be sent.
  updateOrgSettings(input: {
    actor: TActorContext;
    eventClasses: TEventClassSetting[];
  }): Promise<TAuditLogSettingsView>;
  getProjectSettings(input: { actor: TActorContext; projectId: string }): Promise<TAuditLogSettingsView>;
  // Replaces the project's settings: every configurable class has to be sent.
  updateProjectSettings(input: {
    actor: TActorContext;
    projectId: string;
    eventClasses: TEventClassSetting[];
  }): Promise<TAuditLogSettingsView>;
};

const PLAN_REFUSAL =
  "Audit log settings can only be changed on a plan that includes audit logs. Upgrade your plan to continue.";

const toView = (
  overrides: EventClassOverrides,
  org: { shouldUseNewPrivilegeSystem: boolean }
): TAuditLogSettingsView => ({
  eventClasses: overrides.toSettings(),
  shouldUseNewPrivilegeSystem: org.shouldUseNewPrivilegeSystem
});

export class AuditLogSettingsService implements TAuditLogSettingsService {
  constructor(
    private readonly auditLogSettingsStore: TAuditLogSettingsStore,
    private readonly transactionRunner: TTransactionRunner<TAuditLogSettingsStores>,
    private readonly auditLogSettingsCache: TAuditLogSettingsCache,
    private readonly organizationsService: TOrganizationsService,
    private readonly projectsService: TProjectsService,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly projectPermissionService: TProjectPermissionService,
    private readonly licenseService: TLicenseService
  ) {}

  // Read on every recorded event, so it is cached and never throws: null when the settings can't be read, and the
  // caller records everything.
  async getEffectiveSettings(orgId: string, projectId?: string | null): Promise<AuditLogSettings | null> {
    try {
      const cached = await this.auditLogSettingsCache.read(orgId, projectId ?? undefined);

      let { org } = cached;
      if (!org) {
        const organization = await this.organizationsService.findAnyOrganization(orgId);
        if (!organization) return null;
        const overrides = await this.auditLogSettingsStore.findOverrides({ orgId, projectId: null });
        org = {
          overrides: overrides.toJSON(),
          shouldUseNewPrivilegeSystem: organization.toJSON().shouldUseNewPrivilegeSystem
        };
        await this.auditLogSettingsCache.saveOrg(orgId, org);
      }

      let project = projectId ? cached.project : null;
      if (projectId && !project) {
        project = (await this.auditLogSettingsStore.findOverrides({ orgId, projectId })).toJSON();
        await this.auditLogSettingsCache.saveProject(orgId, projectId, project);
      }

      return AuditLogSettings.restore({
        org: org.overrides,
        ...(project && { project }),
        shouldUseNewPrivilegeSystem: org.shouldUseNewPrivilegeSystem
      });
    } catch (error) {
      logger.warn(
        error,
        `audit-log-settings: failed to load settings, recording all events [orgId=${orgId}] [projectId=${projectId}]`
      );
      return null;
    }
  }

  async invalidateOrgSettings(orgId: string): Promise<void> {
    await this.auditLogSettingsCache.invalidate({ orgId, projectId: null });
  }

  async getOrgSettings(actor: TActorContext): Promise<TAuditLogSettingsView> {
    await assertOrgAuditLogPermission(this.orgPermissionService, actor, OrgPermissionAuditLogsActions.Read);
    const overrides = await this.auditLogSettingsStore.findOverrides({ orgId: actor.org.id, projectId: null });
    return toView(overrides, actor.org);
  }

  async updateOrgSettings({
    actor,
    eventClasses
  }: {
    actor: TActorContext;
    eventClasses: TEventClassSetting[];
  }): Promise<TAuditLogSettingsView> {
    await assertOrgAuditLogPermission(this.orgPermissionService, actor, OrgPermissionAuditLogsActions.Edit);
    await assertPlanIncludesAuditLogs(this.licenseService, actor.org.id, PLAN_REFUSAL);
    const overrides = EventClassOverrides.fromUpdate(eventClasses);
    overrides.assertAllowedFor(actor.org);
    await this.replaceSettings({ orgId: actor.org.id, projectId: null }, overrides);
    return toView(overrides, actor.org);
  }

  async getProjectSettings({
    actor,
    projectId
  }: {
    actor: TActorContext;
    projectId: string;
  }): Promise<TAuditLogSettingsView> {
    await assertProjectAuditLogPermission(
      this.projectPermissionService,
      actor,
      projectId,
      ProjectPermissionAuditLogsActions.Read
    );
    await this.findProjectOrThrow(projectId);
    const overrides = await this.auditLogSettingsStore.findOverrides({ orgId: actor.org.id, projectId });
    return toView(overrides, actor.org);
  }

  async updateProjectSettings({
    actor,
    projectId,
    eventClasses
  }: {
    actor: TActorContext;
    projectId: string;
    eventClasses: TEventClassSetting[];
  }): Promise<TAuditLogSettingsView> {
    await assertProjectAuditLogPermission(
      this.projectPermissionService,
      actor,
      projectId,
      ProjectPermissionAuditLogsActions.Edit
    );
    const project = await this.findProjectOrThrow(projectId);
    await assertPlanIncludesAuditLogs(this.licenseService, actor.org.id, PLAN_REFUSAL);
    const overrides = EventClassOverrides.fromUpdate(eventClasses);
    overrides.assertAllowedFor(actor.org);
    await this.replaceSettings({ orgId: actor.org.id, projectId: project.id }, overrides);
    return toView(overrides, actor.org);
  }

  private async findProjectOrThrow(projectId: string) {
    const project = await this.projectsService.findProject(projectId);
    if (!project) throw new EntityNotFoundError({ message: `Project with ID '${projectId}' not found` });
    return project;
  }

  // The lock keeps two updates of one scope from interleaving their delete and insert. The cache is dropped after the
  // commit, so an entry cached from the old settings while the transaction ran doesn't outlive it.
  private async replaceSettings(scope: TAuditLogSettingsScope, overrides: EventClassOverrides): Promise<void> {
    await this.transactionRunner.run(async ({ stores }) => {
      await stores.auditLogSettingsLocks.settingsUpdate(scope.projectId ?? scope.orgId);
      await stores.auditLogSettingsStore.replaceOverrides(scope, overrides);
    });
    await this.auditLogSettingsCache.invalidate(scope);
  }
}
