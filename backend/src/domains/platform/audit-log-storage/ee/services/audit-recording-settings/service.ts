import type { AuditLogEventClass } from "@app/domains/platform/audit-log-core/ce/module";
import type { TOrganizationsService } from "@app/domains/platform/organizations/ce/module";
import { logger } from "@app/lib/logger";

import { AuditLogSettings } from "../../models/audit-log-settings";
import type { TAuditLogSettingsCache, TAuditLogSettingsStore } from "../dependencies";

// The audit log settings that apply to one org, or to one of its projects.
export type TAuditRecordingSettings = {
  readonly shouldUseNewPrivilegeSystem: boolean;
  isEventClassEnabled(eventClass: AuditLogEventClass): boolean;
  isEventEnabled(eventType: string): boolean;
};

// For code that records audit logs.
export type TAuditRecordingSettingsService = {
  // Null when the settings can't be read: the caller decides what to record without them.
  getEffectiveSettings(orgId: string, projectId?: string | null): Promise<TAuditRecordingSettings | null>;
  // Drops the org's cached settings, which carry its privilege system. Never throws.
  invalidateOrgSettings(orgId: string): Promise<void>;
};

export class AuditRecordingSettingsService implements TAuditRecordingSettingsService {
  constructor(
    private readonly auditLogSettingsStore: TAuditLogSettingsStore,
    private readonly auditLogSettingsCache: TAuditLogSettingsCache,
    private readonly organizationsService: TOrganizationsService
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
          shouldUseNewPrivilegeSystem: organization.shouldUseNewPrivilegeSystem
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
}
