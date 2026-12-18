import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";

import { GithubOrgSyncConfig } from "../models/github-org-sync-config";
import { TGithubOrgSyncConfigStore } from "../services/dependencies";
import { InMemoryGithubOrgSyncConfigStore } from "./in-memory-github-org-sync-config-store";

// A config hangs off an org, so each backend creates its own.
export type TGithubOrgSyncConfigStoreFixture = {
  githubOrgSyncConfigStore: TGithubOrgSyncConfigStore;
  newOrg: () => Promise<string>;
};

export const inMemoryGithubOrgSyncConfigStoreFixture = async (): Promise<TGithubOrgSyncConfigStoreFixture> => ({
  githubOrgSyncConfigStore: new InMemoryGithubOrgSyncConfigStore(),
  newOrg: async () => randomUUID()
});

const newConfig = (orgId: string) =>
  GithubOrgSyncConfig.create({
    orgId,
    githubOrgName: "acme",
    isActive: true,
    encryptedGithubOrgAccessToken: Buffer.from("token")
  });

export const describeGithubOrgSyncConfigStoreContract = (
  name: string,
  setup: () => Promise<TGithubOrgSyncConfigStoreFixture>
) => {
  describe(`GithubOrgSyncConfigStore contract: ${name}`, () => {
    test("should insert a config and find it by org", async () => {
      // Setup
      const { githubOrgSyncConfigStore, newOrg } = await setup();
      const orgId = await newOrg();

      // Action
      const inserted = await githubOrgSyncConfigStore.insert(newConfig(orgId));

      // Assert
      expect((await githubOrgSyncConfigStore.findByOrgId(orgId))?.toJSON()).toMatchObject({
        id: inserted.id,
        githubOrgName: "acme",
        isActive: true,
        encryptedGithubOrgAccessToken: Buffer.from("token")
      });
      expect(await githubOrgSyncConfigStore.findByOrgId(await newOrg())).toBeNull();
    });

    test("should refuse a second config for the same org", async () => {
      // Setup
      const { githubOrgSyncConfigStore, newOrg } = await setup();
      const orgId = await newOrg();
      await githubOrgSyncConfigStore.insert(newConfig(orgId));

      // Action
      const second = githubOrgSyncConfigStore.insert(newConfig(orgId));

      // Assert
      await expect(second).rejects.toThrow(RuleViolationError);
      await expect(second).rejects.toThrow(`Organization ${orgId} already has GitHub Organization sync config.`);
    });

    test("should save a change and return null once the config is gone", async () => {
      // Setup
      const { githubOrgSyncConfigStore, newOrg } = await setup();
      const config = await githubOrgSyncConfigStore.insert(newConfig(await newOrg()));
      config.reconfigure({ githubOrgName: "acme-corp", isActive: false });

      // Action
      const saved = await githubOrgSyncConfigStore.saveConfiguration(config);
      const deleted = await githubOrgSyncConfigStore.delete(config.id);
      const savedAfterDelete = await githubOrgSyncConfigStore.saveConfiguration(config);

      // Assert
      expect(saved?.toJSON()).toMatchObject({
        githubOrgName: "acme-corp",
        isActive: false,
        encryptedGithubOrgAccessToken: Buffer.from("token")
      });
      expect(deleted?.id).toBe(config.id);
      expect(savedAfterDelete).toBeNull();
    });
  });
};
