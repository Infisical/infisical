import { describe, expect, test } from "vitest";

import { AuditLogEventClass } from "@app/domains/platform/audit-log-core/ce/module";

import { EventClassOverrides } from "../models/event-class-overrides";
import type { TAuditLogSettingsStore } from "../services/dependencies";

export type TAuditLogSettingsStoreContractSetup = () => Promise<{
  store: TAuditLogSettingsStore;
  // An org and one of its projects.
  orgId: string;
  projectId: string;
}>;

const overridesOf = (authentication: boolean, authorization: boolean) =>
  EventClassOverrides.fromUpdate(
    [
      { eventClass: AuditLogEventClass.Authentication, isEnabled: authentication },
      { eventClass: AuditLogEventClass.Authorization, isEnabled: authorization }
    ],
    { shouldUseNewPrivilegeSystem: true }
  );

// The cases every TAuditLogSettingsStore passes, Postgres and in memory alike.
export const describeAuditLogSettingsStoreContract = (name: string, setup: TAuditLogSettingsStoreContractSetup) => {
  describe(`${name} (audit log settings store contract)`, () => {
    test("should find no overrides for a scope never saved", async () => {
      // Setup
      const { store, orgId } = await setup();

      // Action
      const overrides = await store.findOverrides({ orgId, projectId: null });

      // Assert
      expect(overrides.toJSON()).toEqual({});
    });

    test("should replace a scope's settings, leaving the other scopes alone", async () => {
      // Setup
      const { store, orgId, projectId } = await setup();
      await store.replaceOverrides({ orgId, projectId: null }, overridesOf(false, false));
      await store.replaceOverrides({ orgId, projectId }, overridesOf(true, false));

      // Action
      await store.replaceOverrides({ orgId, projectId: null }, overridesOf(true, true));

      // Assert
      expect((await store.findOverrides({ orgId, projectId: null })).toJSON()).toEqual({
        [AuditLogEventClass.Authentication]: true,
        [AuditLogEventClass.Authorization]: true
      });
      expect((await store.findOverrides({ orgId, projectId })).toJSON()).toEqual({
        [AuditLogEventClass.Authentication]: true,
        [AuditLogEventClass.Authorization]: false
      });
    });
  });
};
