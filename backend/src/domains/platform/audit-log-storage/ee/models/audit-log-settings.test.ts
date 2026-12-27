import { AuditLogEventClass, EventType } from "@app/domains/platform/audit-log-core/ce/module";

import { AuditLogSettings, type TAuditLogSettingsRecord } from "./audit-log-settings";

const settings = (record: Partial<TAuditLogSettingsRecord> = {}) =>
  AuditLogSettings.restore({ org: {}, shouldUseNewPrivilegeSystem: true, ...record });

describe("AuditLogSettings.isEventEnabled", () => {
  const eventClass = AuditLogEventClass.Authentication;

  test("should use a project's own setting or the default, never the org's", () => {
    // Action
    const withOrgOff = settings({ org: { [eventClass]: false }, project: {} });
    const withProjectOff = settings({ project: { [eventClass]: false } });

    // Assert
    expect(withOrgOff.isEventEnabled(EventType.USER_LOGIN)).toBe(true);
    expect(withProjectOff.isEventEnabled(EventType.USER_LOGIN)).toBe(false);
  });

  test("should use the org's setting or the default for an org-level read", () => {
    // Action
    const defaults = settings();
    const orgOff = settings({ org: { [eventClass]: false } });

    // Assert
    expect(defaults.isEventEnabled(EventType.USER_LOGIN)).toBe(true);
    expect(orgOff.isEventEnabled(EventType.USER_LOGIN)).toBe(false);
    expect(defaults.isEventEnabled(EventType.PERMISSION_DENIED)).toBe(false);
  });

  test("should always record management, even with a setting that says otherwise", () => {
    // Action
    const off = settings({ org: { [AuditLogEventClass.Management]: false } });

    // Assert
    expect(off.isEventEnabled(EventType.UPDATE_SECRET)).toBe(true);
    expect(off.isEventEnabled(EventType.UPDATE_AUDIT_LOG_SETTINGS)).toBe(true);
  });

  test("should always record data access, even with a setting that says otherwise", () => {
    // Action
    const orgOff = settings({ org: { [AuditLogEventClass.DataAccess]: false } });
    const projectOff = settings({ project: { [AuditLogEventClass.DataAccess]: false } });

    // Assert
    expect(orgOff.isEventEnabled(EventType.GET_SECRETS)).toBe(true);
    expect(projectOff.isEventEnabled(EventType.GET_SECRETS)).toBe(true);
  });
});
