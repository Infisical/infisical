import type { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError } from "@app/domains/lib/errors";
import type { TTransactionRunner } from "@app/domains/lib/transactions";
import { PlanFeature, type TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionAuditLogsActions,
  OrgPermissionSubjects,
  type TOrganizationsService,
  type TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  ProjectPermissionAuditLogsActions,
  ProjectPermissionSub,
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
    private readonly cache: TAuditLogSettingsCache,
    private readonly organizationsService: Pick<TOrganizationsService, "findAnyOrganization">,
    private readonly projectsService: Pick<TProjectsService, "findProject">,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly projectPermissionService: TProjectPermissionService,
    private readonly licenseService: TLicenseService
  ) {}

  // Read on every recorded event, so it is cached and never throws: null when the settings can't be read, and the
  // caller records everything.
  async getEffectiveSettings(orgId: string, projectId?: string | null): Promise<AuditLogSettings | null> {
    try {
      const cached = await this.cache.read(orgId, projectId ?? undefined);

      let { org } = cached;
      if (!org) {
        const organization = await this.organizationsService.findAnyOrganization(orgId);
        if (!organization) return null;
        const overrides = await this.auditLogSettingsStore.findOverrides({ orgId, projectId: null });
        org = {
          overrides: overrides.toJSON(),
          shouldUseNewPrivilegeSystem: organization.toJSON().shouldUseNewPrivilegeSystem
        };
        await this.cache.saveOrg(orgId, org);
      }

      let project = projectId ? cached.project : null;
      if (projectId && !project) {
        project = (await this.auditLogSettingsStore.findOverrides({ orgId, projectId })).toJSON();
        await this.cache.saveProject(orgId, projectId, project);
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
    await this.cache.invalidate({ orgId, projectId: null });
  }

  async getOrgSettings(actor: TActorContext): Promise<TAuditLogSettingsView> {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionAuditLogsActions.Read, subject: OrgPermissionSubjects.AuditLogs });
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
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionAuditLogsActions.Edit, subject: OrgPermissionSubjects.AuditLogs });
    await this.assertPlanAllowsAuditLogs(actor.org.id);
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
    const permission = await this.projectPermissionService.getProjectPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionAuditLogsActions.Read, subject: ProjectPermissionSub.AuditLogs });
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
    const permission = await this.projectPermissionService.getProjectPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionAuditLogsActions.Edit, subject: ProjectPermissionSub.AuditLogs });
    const project = await this.findProjectOrThrow(projectId);
    await this.assertPlanAllowsAuditLogs(actor.org.id);
    const overrides = EventClassOverrides.fromUpdate(eventClasses);
    overrides.assertAllowedFor(actor.org);
    await this.replaceSettings({ orgId: actor.org.id, projectId: project.id }, overrides);
    return toView(overrides, actor.org);
  }

  private async assertPlanAllowsAuditLogs(orgId: string): Promise<void> {
    const plan = await this.licenseService.getPlan(orgId);
    plan.assert(PlanFeature.AuditLogs, PLAN_REFUSAL);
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
    await this.cache.invalidate(scope);
  }
}
