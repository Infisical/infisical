import { AuditLogEventClass, getAuditLogEventClass } from "@app/domains/platform/audit-log-core/ce/module";

import { EventClassOverrides, TEventClassOverridesRecord } from "./event-class-overrides";

export type TAuditLogSettingsRecord = {
  org: TEventClassOverridesRecord;
  // Set when the settings were read for a project.
  project?: TEventClassOverridesRecord;
  shouldUseNewPrivilegeSystem: boolean;
};

// What an org, or one of its projects, records. No inheritance: a project without its own setting for a class gets
// the default, not the org's value.
export class AuditLogSettings {
  private constructor(
    private readonly org: EventClassOverrides,
    private readonly project: EventClassOverrides | undefined,
    private readonly usesNewPrivilegeSystem: boolean
  ) {}

  static restore(record: TAuditLogSettingsRecord): AuditLogSettings {
    return new AuditLogSettings(
      EventClassOverrides.restore(record.org),
      record.project ? EventClassOverrides.restore(record.project) : undefined,
      record.shouldUseNewPrivilegeSystem
    );
  }

  // Orgs on the legacy privilege system never record permission denials.
  get shouldUseNewPrivilegeSystem(): boolean {
    return this.usesNewPrivilegeSystem;
  }

  isEventClassEnabled(eventClass: AuditLogEventClass): boolean {
    return (this.project ?? this.org).isEnabled(eventClass);
  }

  isEventEnabled(eventType: string): boolean {
    return this.isEventClassEnabled(getAuditLogEventClass(eventType));
  }

  toJSON(): TAuditLogSettingsRecord {
    return {
      org: this.org.toJSON(),
      ...(this.project && { project: this.project.toJSON() }),
      shouldUseNewPrivilegeSystem: this.usesNewPrivilegeSystem
    };
  }
}
