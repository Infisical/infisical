import { Knex } from "knex";

import { TableName } from "@app/db/schemas";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { SsoMfaTrust } from "@app/domains/platform/user-accounts/ce/module";

import { describeOrgSsoSettingsStoreContract } from "../testing/org-sso-settings-store-contract";
import { OrgSsoSettingsStore } from "./org-sso-settings-store";

// Polls until a session waits on a row lock, so the test knows it's contended instead of guessing with a sleep.
const waitForRowLockWaiter = async (db: Knex) => {
  for (let attempt = 0; attempt < 5000; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    const waiting: { rows: unknown[] } = await db.raw(
      `SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()`
    );
    if (waiting.rows.length) return;
  }
  throw new Error("Nothing waited on a row lock");
};

describe("OrgSsoSettingsStore", () => {
  const h = setupIntegration();

  describeOrgSsoSettingsStoreContract("postgres", async () => ({
    orgSsoSettingsStore: new OrgSsoSettingsStore(poolStoreConnection(h.db, () => h.db)),
    newOrg: async () => (await h.factories.organization()).id,
    setScimEnabled: async (orgId, scimEnabled) => {
      await h.db(TableName.Organization).where({ id: orgId }).update({ scimEnabled });
    }
  }));

  test("should keep a change saved while another waited on the row lock", async () => {
    // Setup
    const org = await h.factories.organization();
    const first = await h.db.transaction();
    const firstStore = new OrgSsoSettingsStore(singleStoreConnection(first));
    const locked = await firstStore.findByOrgIdForUpdate(org.id);
    const second = await h.db.transaction();
    const secondStore = new OrgSsoSettingsStore(singleStoreConnection(second));
    let readWhileHeld = false;

    // Action
    const secondChange = secondStore.findByOrgIdForUpdate(org.id).then(async (settings) => {
      readWhileHeld = true;
      settings?.changeSignInSettings({ ssoMfaTrust: SsoMfaTrust.Signal }, []);
      await secondStore.saveSignInSettings(settings!);
    });
    await waitForRowLockWaiter(h.db);
    const secondReadWhileHeld = readWhileHeld;
    locked?.changeSignInSettings({ bypassOrgAuthEnabled: true }, []);
    await firstStore.saveSignInSettings(locked!);
    await first.commit();
    await secondChange;
    await second.commit();

    // Assert
    expect(secondReadWhileHeld).toBe(false);
    const saved = await new OrgSsoSettingsStore(poolStoreConnection(h.db, () => h.db)).findByOrgId(org.id);
    expect(saved?.allowsAdminBypass).toBe(true);
    expect(saved?.ssoMfaTrust).toBe(SsoMfaTrust.Signal);
  });

  test("should let rows referencing the org be inserted while it is locked", async () => {
    // Setup
    const org = await h.factories.organization();
    const holder = await h.db.transaction();
    await new OrgSsoSettingsStore(singleStoreConnection(holder)).findByOrgIdForUpdate(org.id);

    // Action
    const inserted = h.factories.organization({ rootOrgId: org.id, parentOrgId: org.id });
    const child = await inserted;
    await holder.commit();

    // Assert
    expect(child.rootOrgId).toBe(org.id);
  });
});
