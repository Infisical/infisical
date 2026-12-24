import { RuleViolationError } from "@app/domains/lib/errors";
import {
  AUDIT_LOG_EVENT_CLASS_DEFAULTS,
  AUDIT_LOG_EVENT_CLASSES,
  AuditLogEventClass,
  CONFIGURABLE_AUDIT_LOG_EVENT_CLASSES,
  isAlwaysRecordedEventClass,
  TConfigurableAuditLogEventClass
} from "@app/domains/platform/audit-log-core/ce/module";

// Missing key = not set at this scope. Stored as is in the settings cache, which pods of the previous release read.
export type TEventClassOverridesRecord = Partial<Record<AuditLogEventClass, boolean>>;

export type TEventClassSetting = { eventClass: AuditLogEventClass; isEnabled: boolean };

const isKnownEventClass = (value: string): value is AuditLogEventClass =>
  (Object.values(AuditLogEventClass) as string[]).includes(value);

// Which event classes one scope (an org, or one of its projects) records, where it differs from the defaults.
export class EventClassOverrides {
  private constructor(private readonly overrides: Readonly<TEventClassOverridesRecord>) {}

  static restore(record: TEventClassOverridesRecord): EventClassOverrides {
    return new EventClassOverrides({ ...record });
  }

  // Rows naming a class this release doesn't know are left out.
  static fromRows(rows: { eventClass: string; isEnabled: boolean }[]): EventClassOverrides {
    return new EventClassOverrides(
      Object.fromEntries(
        rows.filter((row) => isKnownEventClass(row.eventClass)).map((row) => [row.eventClass, row.isEnabled])
      )
    );
  }

  // An update replaces the scope's settings, so every configurable class has to be sent exactly once. Legacy
  // privilege orgs never record denials, so they can't save a toggle that would do nothing.
  static fromUpdate(
    eventClasses: TEventClassSetting[],
    org: { shouldUseNewPrivilegeSystem: boolean }
  ): EventClassOverrides {
    const alwaysRecorded = eventClasses.find((el) => isAlwaysRecordedEventClass(el.eventClass));
    if (alwaysRecorded) {
      throw new RuleViolationError({
        message: `Event class '${alwaysRecorded.eventClass}' is always recorded and cannot be changed`
      });
    }
    const seen = new Set<AuditLogEventClass>();
    eventClasses.forEach((el) => {
      if (seen.has(el.eventClass)) {
        throw new RuleViolationError({ message: `Event class '${el.eventClass}' appears more than once` });
      }
      seen.add(el.eventClass);
    });
    const missing = CONFIGURABLE_AUDIT_LOG_EVENT_CLASSES.filter((eventClass) => !seen.has(eventClass));
    if (missing.length) {
      throw new RuleViolationError({
        message: `Every event class except management and data-access must be included. Missing: ${missing.join(", ")}`
      });
    }
    const overrides: TEventClassOverridesRecord = Object.fromEntries(
      eventClasses.map((el) => [el.eventClass, el.isEnabled])
    );
    if (overrides[AuditLogEventClass.Authorization] && !org.shouldUseNewPrivilegeSystem) {
      throw new RuleViolationError({
        message:
          "Permission denials are only recorded for organizations on the new privilege system. Upgrade the privilege system under Access Control before turning on the authorization class."
      });
    }
    return new EventClassOverrides(overrides);
  }

  isEnabled(eventClass: AuditLogEventClass): boolean {
    if (isAlwaysRecordedEventClass(eventClass)) return true;
    return this.overrides[eventClass] ?? AUDIT_LOG_EVENT_CLASS_DEFAULTS[eventClass];
  }

  // Every class, as the API shows it.
  toSettings(): TEventClassSetting[] {
    return AUDIT_LOG_EVENT_CLASSES.map((eventClass) => ({ eventClass, isEnabled: this.isEnabled(eventClass) }));
  }

  // One row per configurable class, as an update stores them.
  toRows(): { eventClass: TConfigurableAuditLogEventClass; isEnabled: boolean }[] {
    return CONFIGURABLE_AUDIT_LOG_EVENT_CLASSES.map((eventClass) => ({
      eventClass,
      isEnabled: this.isEnabled(eventClass)
    }));
  }

  toJSON(): TEventClassOverridesRecord {
    return { ...this.overrides };
  }
}
