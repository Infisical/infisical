import { TableName } from "@app/db/schemas";
import { singleStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { AuditLogEventClass } from "@app/domains/platform/audit-log-core/ce/module";

import { describeAuditLogSettingsStoreContract } from "../testing/audit-log-settings-store-contract";
import { AuditLogSettingsStore } from "./audit-log-settings-store";

describe("AuditLogSettingsStore on Postgres", () => {
  const h = setupIntegration();

  describeAuditLogSettingsStoreContract("AuditLogSettingsStore", async () => {
    const tn = await h.newTenant();
    return {
      store: new AuditLogSettingsStore(singleStoreConnection(h.db)),
      orgId: tn.org.id,
      projectId: tn.project.id
    };
  });

  test("should leave out a stored class this release doesn't know", async () => {
    // Setup
    const tn = await h.newTenant();
    await h.db(TableName.AuditLogSettings).insert([
      { orgId: tn.org.id, projectId: null, eventClass: AuditLogEventClass.Authentication, isEnabled: false },
      { orgId: tn.org.id, projectId: null, eventClass: "retired-class", isEnabled: true }
    ]);

    // Action
    const overrides = await new AuditLogSettingsStore(singleStoreConnection(h.db)).findOverrides({
      orgId: tn.org.id,
      projectId: null
    });

    // Assert
    expect(overrides.toJSON()).toEqual({ [AuditLogEventClass.Authentication]: false });
  });
});
