import { randomUUID } from "node:crypto";

import { SsoMfaTrust } from "@app/domains/platform/user-accounts/ce/module";
import { SsoProvider } from "@app/lib/types";

import { OrgSsoSettings } from "../models/org-sso-settings";
import { TOrgSsoSettingsStore } from "../services/dependencies";
import { InMemoryOrgSsoSettingsStore } from "./in-memory-org-sso-settings-store";

// Settings live on the org's row, so each backend creates its own orgs.
export type TOrgSsoSettingsStoreFixture = {
  orgSsoSettingsStore: TOrgSsoSettingsStore;
  newOrg: () => Promise<string>;
  // Writes scimEnabled the way the legacy org update does, outside the store.
  setScimEnabled: (orgId: string, scimEnabled: boolean) => Promise<void>;
};

export const inMemoryOrgSsoSettingsStoreFixture = async (): Promise<TOrgSsoSettingsStoreFixture> => {
  const orgSsoSettingsStore = new InMemoryOrgSsoSettingsStore();
  return {
    orgSsoSettingsStore,
    newOrg: async () => {
      const orgId = randomUUID();
      orgSsoSettingsStore.addOrg(orgId);
      return orgId;
    },
    setScimEnabled: async (orgId, scimEnabled) => orgSsoSettingsStore.setScimEnabled(orgId, scimEnabled)
  };
};

const usedSaml = [{ method: SsoProvider.Saml, lastUsed: new Date("2026-01-01T00:00:00Z") }];

export const describeOrgSsoSettingsStoreContract = (
  name: string,
  setup: () => Promise<TOrgSsoSettingsStoreFixture>
) => {
  describe(`OrgSsoSettingsStore contract: ${name}`, () => {
    test("should read a new org's settings with nothing enforced, and nothing for an unknown org", async () => {
      // Setup
      const { orgSsoSettingsStore, newOrg } = await setup();
      const orgId = await newOrg();

      // Action
      const settings = await orgSsoSettingsStore.findByOrgId(orgId);
      const unknown = await orgSsoSettingsStore.findByOrgId(randomUUID());

      // Assert
      expect(settings?.toJSON()).toEqual({
        orgId,
        authEnforced: false,
        scimEnabled: false,
        googleSsoAuthEnforced: false,
        googleSsoAuthLastUsed: null,
        bypassOrgAuthEnabled: false,
        ssoMfaTrust: SsoMfaTrust.None,
        trustSsoEmails: false
      });
      expect(unknown).toBeNull();
    });

    test("should save the sign-in settings without undoing a SCIM change made since they were read", async () => {
      // Setup
      const { orgSsoSettingsStore, newOrg, setScimEnabled } = await setup();
      const orgId = await newOrg();
      const settings = (await orgSsoSettingsStore.findByOrgId(orgId))!;
      await setScimEnabled(orgId, true);
      settings.changeSignInSettings(
        { authEnforced: true, bypassOrgAuthEnabled: true, ssoMfaTrust: SsoMfaTrust.Signal, trustSsoEmails: true },
        usedSaml
      );

      // Action
      const saved = await orgSsoSettingsStore.saveSignInSettings(settings);

      // Assert
      expect(saved?.toJSON()).toMatchObject({
        authEnforced: true,
        bypassOrgAuthEnabled: true,
        ssoMfaTrust: SsoMfaTrust.Signal,
        trustSsoEmails: true,
        scimEnabled: true
      });
    });

    test("should turn enforcement and SCIM off, leaving the other settings", async () => {
      // Setup
      const { orgSsoSettingsStore, newOrg, setScimEnabled } = await setup();
      const orgId = await newOrg();
      await setScimEnabled(orgId, true);
      const settings = (await orgSsoSettingsStore.findByOrgId(orgId))!;
      settings.changeSignInSettings({ authEnforced: true, bypassOrgAuthEnabled: true }, usedSaml);
      await orgSsoSettingsStore.saveSignInSettings(settings);
      settings.disableEnforcement();

      // Action
      await orgSsoSettingsStore.saveEnforcementDisabled(settings);

      // Assert
      expect((await orgSsoSettingsStore.findByOrgId(orgId))?.toJSON()).toMatchObject({
        authEnforced: false,
        scimEnabled: false,
        bypassOrgAuthEnabled: true
      });
    });

    test("should record a Google sign-in", async () => {
      // Setup
      const { orgSsoSettingsStore, newOrg } = await setup();
      const orgId = await newOrg();
      const settings = (await orgSsoSettingsStore.findByOrgId(orgId))!;
      settings.recordGoogleSsoUse(new Date("2026-02-01T00:00:00Z"));

      // Action
      await orgSsoSettingsStore.saveGoogleSsoLastUsed(settings);

      // Assert
      expect((await orgSsoSettingsStore.findByOrgId(orgId))?.toJSON().googleSsoAuthLastUsed).toEqual(
        new Date("2026-02-01T00:00:00Z")
      );
    });

    test("should read the settings it locks, and nothing for an unknown org", async () => {
      // Setup
      const { orgSsoSettingsStore, newOrg } = await setup();
      const orgId = await newOrg();
      const settings = (await orgSsoSettingsStore.findByOrgId(orgId))!;
      settings.changeSignInSettings({ bypassOrgAuthEnabled: true }, []);
      await orgSsoSettingsStore.saveSignInSettings(settings);

      // Action
      const locked = await orgSsoSettingsStore.findByOrgIdForUpdate(orgId);
      const unknown = await orgSsoSettingsStore.findByOrgIdForUpdate(randomUUID());

      // Assert
      expect(locked?.allowsAdminBypass).toBe(true);
      expect(unknown).toBeNull();
    });

    test("should save nothing for an org that is gone", async () => {
      // Setup
      const { orgSsoSettingsStore, newOrg } = await setup();
      const existing = (await orgSsoSettingsStore.findByOrgId(await newOrg()))!;
      const orphan = OrgSsoSettings.restore({ ...existing.toJSON(), orgId: randomUUID() });

      // Action
      const saved = await orgSsoSettingsStore.saveSignInSettings(orphan);

      // Assert
      expect(saved).toBeNull();
      expect(await orgSsoSettingsStore.findByOrgId(orphan.orgId)).toBeNull();
    });
  });
};
