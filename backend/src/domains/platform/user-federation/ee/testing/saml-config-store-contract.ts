import { randomUUID } from "node:crypto";

import { StateConflictError } from "@app/domains/lib/errors";

import { SamlConfig, TSamlConfigSettings } from "../models/saml-config";
import { SamlProviders } from "../models/sso-config-fields";
import { TSamlConfigStore } from "../services/dependencies";
import { InMemorySamlConfigStore } from "./in-memory-saml-config-store";

// A config hangs off an org, so each backend creates its own.
export type TSamlConfigStoreFixture = {
  samlConfigStore: TSamlConfigStore;
  newOrg: () => Promise<string>;
};

export const inMemorySamlConfigStoreFixture = async (): Promise<TSamlConfigStoreFixture> => ({
  samlConfigStore: new InMemorySamlConfigStore(),
  newOrg: async () => randomUUID()
});

export const samlSettings = (overrides: Partial<TSamlConfigSettings> = {}): TSamlConfigSettings => ({
  authProvider: SamlProviders.OKTA_SAML,
  isActive: true,
  mfaAuthnContexts: ["urn:oasis:names:tc:SAML:2.0:ac:classes:MobileTwoFactorContract"],
  encryptedSamlEntryPoint: Buffer.from("entry-point"),
  encryptedSamlIssuer: Buffer.from("issuer"),
  encryptedSamlCertificate: Buffer.from("certificate"),
  ...overrides
});

const newConfig = (orgId: string, overrides: Partial<TSamlConfigSettings> = {}) =>
  SamlConfig.create({ orgId, ...samlSettings(overrides) }, { hasCertificate: true });

export const describeSamlConfigStoreContract = (name: string, setup: () => Promise<TSamlConfigStoreFixture>) => {
  describe(`SamlConfigStore contract: ${name}`, () => {
    test("should insert a config and find it by id and org, and by org only while active", async () => {
      // Setup
      const { samlConfigStore, newOrg } = await setup();
      const [orgId, inactiveOrgId] = await Promise.all([newOrg(), newOrg()]);
      await samlConfigStore.insert(newConfig(inactiveOrgId, { isActive: false }));

      // Action
      const inserted = await samlConfigStore.insert(newConfig(orgId));

      // Assert
      expect((await samlConfigStore.findById(inserted.id))?.toJSON()).toMatchObject({
        orgId,
        authProvider: SamlProviders.OKTA_SAML,
        enableGroupSync: false,
        mfaAuthnContexts: ["urn:oasis:names:tc:SAML:2.0:ac:classes:MobileTwoFactorContract"],
        encryptedSamlCertificate: Buffer.from("certificate")
      });
      expect((await samlConfigStore.findByOrgId(orgId))?.id).toBe(inserted.id);
      expect((await samlConfigStore.findActiveByOrgId(orgId))?.id).toBe(inserted.id);
      expect(await samlConfigStore.findActiveByOrgId(inactiveOrgId)).toBeNull();
      expect(await samlConfigStore.findById(randomUUID())).toBeNull();
    });

    test("should refuse a second config for the same org", async () => {
      // Setup
      const { samlConfigStore, newOrg } = await setup();
      const orgId = await newOrg();
      const first = await samlConfigStore.insert(newConfig(orgId));

      // Action
      const second = samlConfigStore.insert(newConfig(orgId));

      // Assert
      await expect(second).rejects.toThrow(StateConflictError);
      await expect(second).rejects.toThrow(`A SAML configuration already exists for organization with ID '${orgId}'.`);
      expect((await samlConfigStore.findByOrgId(orgId))?.id).toBe(first.id);
    });

    test("should keep a concurrent sign-in's last use when a change leaves the connection as it was", async () => {
      // Setup
      const { samlConfigStore, newOrg } = await setup();
      const orgId = await newOrg();
      const config = await samlConfigStore.insert(newConfig(orgId));
      const signIn = (await samlConfigStore.findByOrgId(orgId))!;
      signIn.recordUse(new Date("2026-01-01T00:00:00Z"));
      await samlConfigStore.saveLastUsed(signIn);
      config.reconfigure({ mfaSignalAttribute: "amr" }, { secretsChanged: false, hasCertificate: true });

      // Action
      const saved = await samlConfigStore.saveConfiguration(config);

      // Assert
      expect(saved?.toJSON().mfaSignalAttribute).toBe("amr");
      expect(saved?.lastUsed).toEqual(new Date("2026-01-01T00:00:00Z"));
    });

    test("should clear the last use when a change resets it", async () => {
      // Setup
      const { samlConfigStore, newOrg } = await setup();
      const orgId = await newOrg();
      const config = await samlConfigStore.insert(newConfig(orgId));
      config.recordUse();
      await samlConfigStore.saveLastUsed(config);
      config.reconfigure(
        { encryptedSamlCertificate: Buffer.from("new-certificate") },
        { secretsChanged: true, hasCertificate: true }
      );

      // Action
      const saved = await samlConfigStore.saveConfiguration(config);

      // Assert
      expect(saved?.encryptedCertificate).toEqual(Buffer.from("new-certificate"));
      expect(saved?.hasBeenUsed).toBe(false);
    });

    test("should return the deleted config, and null for one already gone", async () => {
      // Setup
      const { samlConfigStore, newOrg } = await setup();
      const orgId = await newOrg();
      const config = await samlConfigStore.insert(newConfig(orgId));

      // Action
      const deleted = await samlConfigStore.delete(config.id);
      const again = await samlConfigStore.delete(config.id);
      const saved = await samlConfigStore.saveConfiguration(config);

      // Assert
      expect(deleted?.id).toBe(config.id);
      expect(again).toBeNull();
      expect(saved).toBeNull();
      expect(await samlConfigStore.findByOrgId(orgId)).toBeNull();
    });

    test("should list the given orgs that have an active config, once each", async () => {
      // Setup
      const { samlConfigStore, newOrg } = await setup();
      const [activeOrgId, inactiveOrgId, bareOrgId] = await Promise.all([newOrg(), newOrg(), newOrg()]);
      await samlConfigStore.insert(newConfig(activeOrgId));
      await samlConfigStore.insert(newConfig(inactiveOrgId, { isActive: false }));

      // Action
      const orgIds = await samlConfigStore.listActiveOrgIds([activeOrgId, inactiveOrgId, bareOrgId, activeOrgId]);

      // Assert
      expect(orgIds).toEqual([activeOrgId]);
      expect(await samlConfigStore.listActiveOrgIds([])).toEqual([]);
    });
  });
};
