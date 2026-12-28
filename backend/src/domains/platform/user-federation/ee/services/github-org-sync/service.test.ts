import { createMongoAbility, MongoAbility } from "@casl/ability";

import { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import { OrgPermissionActions, OrgPermissionSubjects } from "@app/domains/platform/organizations/ce/module";

import { GithubOrgSyncConfig } from "../../models/github-org-sync-config";
import { buildUserFederationEe } from "../../testing/build-user-federation-ee";

const ORG_ID = "org-id";

const actor = {
  principal: { type: "user", id: "actor-id" },
  org: { id: ORG_ID, rootOrgId: ORG_ID }
} as unknown as TActorContext;

const setup = ({ plan = { githubOrgSync: true } }: { plan?: Record<string, boolean> } = {}) => {
  const federation = buildUserFederationEe();
  federation.licenseService.setPlan(ORG_ID, plan);
  federation.github.readable.set("acme", "ghp_acme");
  return federation;
};

const ability = (actions: OrgPermissionActions[]) =>
  createMongoAbility<MongoAbility>([{ action: actions, subject: OrgPermissionSubjects.GithubOrgSync }]);

const seedConfig = async (federation: ReturnType<typeof setup>, { isActive = false } = {}) =>
  federation.githubOrgSyncConfigStore.insert(
    GithubOrgSyncConfig.create({
      orgId: ORG_ID,
      githubOrgName: "acme",
      isActive,
      encryptedGithubOrgAccessToken: await federation.encryptFor(ORG_ID, "ghp_acme")
    })
  );

const decryptToken = async (federation: ReturnType<typeof setup>, blob: Buffer | null | undefined) => {
  const { decryptor } = await federation.kmsCore.kmsDataKeyService.createCipherPairWithDataKey({
    type: KmsDataKey.Organization,
    orgId: ORG_ID
  });
  return blob ? decryptor({ cipherTextBlob: blob }).toString() : null;
};

const configMissing = `Organization ${ORG_ID} GitHub organization sync config missing.`;

describe("GithubOrgSyncService.getConfig", () => {
  test("returns the org's config", async () => {
    // Setup
    const federation = setup();
    const config = await seedConfig(federation);
    federation.setAbility(ability([OrgPermissionActions.Read]));

    // Action
    const result = await federation.githubOrgSyncService.getConfig(actor);

    // Assert
    expect(result).toMatchObject({ id: config.id, orgId: ORG_ID, githubOrgName: "acme" });
  });

  test("answers not found when the org has no config", async () => {
    // Setup
    const federation = setup();

    // Action
    const result = federation.githubOrgSyncService.getConfig(actor);

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: configMissing }));
  });

  test("refuses an actor who cannot read the config", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation);
    federation.setAbility(ability([]));

    // Action
    const result = federation.githubOrgSyncService.getConfig(actor);

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });
});

describe("GithubOrgSyncService.createConfig", () => {
  test("stores the config with the token encrypted once the token can read the organization", async () => {
    // Setup
    const federation = setup();

    // Action
    const created = await federation.githubOrgSyncService.createConfig({
      actor,
      githubOrgName: "acme",
      githubOrgAccessToken: "ghp_acme",
      isActive: true
    });

    // Assert
    expect(created).toMatchObject({ orgId: ORG_ID, githubOrgName: "acme", isActive: true });
    expect(await decryptToken(federation, created.encryptedGithubOrgAccessToken)).toBe("ghp_acme");
    expect(federation.github.checks).toEqual([{ accessToken: "ghp_acme", organizationName: "acme" }]);
  });

  test("stores a config without a token for an organization anyone can read", async () => {
    // Setup
    const federation = setup();
    federation.github.readable.set("public-org", null);

    // Action
    const created = await federation.githubOrgSyncService.createConfig({
      actor,
      githubOrgName: "public-org",
      isActive: false
    });

    // Assert
    expect(created.encryptedGithubOrgAccessToken).toBeNull();
  });

  test("stores nothing when the token cannot read the organization", async () => {
    // Setup
    const federation = setup();

    // Action
    const result = federation.githubOrgSyncService.createConfig({
      actor,
      githubOrgName: "acme",
      githubOrgAccessToken: "ghp_wrong",
      isActive: true
    });

    // Assert
    await expect(result).rejects.toThrow(RuleViolationError);
    expect(await federation.githubOrgSyncConfigStore.findByOrgId(ORG_ID)).toBeNull();
  });

  test("refuses a second config without asking GitHub", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation);

    // Action
    const result = federation.githubOrgSyncService.createConfig({
      actor,
      githubOrgName: "acme",
      githubOrgAccessToken: "ghp_acme",
      isActive: true
    });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: `Organization ${ORG_ID} already has GitHub Organization sync config.` })
    );
    expect(federation.github.checks).toEqual([]);
  });

  test("refuses an org whose plan has no GitHub organization sync", async () => {
    // Setup
    const federation = setup({ plan: { githubOrgSync: false } });

    // Action
    const result = federation.githubOrgSyncService.createConfig({ actor, githubOrgName: "acme", isActive: false });

    // Assert
    await expect(result).rejects.toThrow(
      "Failed to create github organization team sync due to plan restriction. Upgrade plan to create github organization sync."
    );
  });

  test("refuses an actor who cannot create the config", async () => {
    // Setup
    const federation = setup();
    federation.setAbility(ability([OrgPermissionActions.Read]));

    // Action
    const result = federation.githubOrgSyncService.createConfig({ actor, githubOrgName: "acme", isActive: false });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });
});

describe("GithubOrgSyncService.updateConfig", () => {
  test("toggles the sync without asking GitHub", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation);

    // Action
    const updated = await federation.githubOrgSyncService.updateConfig({ actor, isActive: true });

    // Assert
    expect(updated).toMatchObject({ githubOrgName: "acme", isActive: true });
    expect(await decryptToken(federation, updated.encryptedGithubOrgAccessToken)).toBe("ghp_acme");
    expect(federation.github.checks).toEqual([]);
  });

  test("checks a new organization name with the stored token", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation);
    federation.github.readable.set("acme-labs", "ghp_acme");

    // Action
    const updated = await federation.githubOrgSyncService.updateConfig({ actor, githubOrgName: "acme-labs" });

    // Assert
    expect(updated.githubOrgName).toBe("acme-labs");
    expect(federation.github.checks).toEqual([{ accessToken: "ghp_acme", organizationName: "acme-labs" }]);
  });

  test("checks and stores a new token against the stored organization", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation);
    federation.github.readable.set("acme", "ghp_rotated");

    // Action
    const updated = await federation.githubOrgSyncService.updateConfig({ actor, githubOrgAccessToken: "ghp_rotated" });

    // Assert
    expect(await decryptToken(federation, updated.encryptedGithubOrgAccessToken)).toBe("ghp_rotated");
    expect(federation.github.checks).toEqual([{ accessToken: "ghp_rotated", organizationName: "acme" }]);
  });

  test("keeps the stored config when GitHub refuses the new token", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation);

    // Action
    const result = federation.githubOrgSyncService.updateConfig({ actor, githubOrgAccessToken: "ghp_wrong" });

    // Assert
    await expect(result).rejects.toThrow(RuleViolationError);
    const stored = await federation.githubOrgSyncConfigStore.findByOrgId(ORG_ID);
    expect(await decryptToken(federation, stored?.encryptedAccessToken)).toBe("ghp_acme");
  });

  test("refuses an org without a config", async () => {
    // Setup
    const federation = setup();

    // Action
    const result = federation.githubOrgSyncService.updateConfig({ actor, isActive: true });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: configMissing }));
  });

  test("refuses an org whose plan has no GitHub organization sync", async () => {
    // Setup
    const federation = setup({ plan: { githubOrgSync: false } });
    await seedConfig(federation);

    // Action
    const result = federation.githubOrgSyncService.updateConfig({ actor, isActive: true });

    // Assert
    await expect(result).rejects.toThrow(
      "Failed to update github organization team sync due to plan restriction. Upgrade plan to update github organization sync."
    );
  });

  test("refuses an actor who cannot edit the config", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation);
    federation.setAbility(ability([OrgPermissionActions.Read]));

    // Action
    const result = federation.githubOrgSyncService.updateConfig({ actor, isActive: true });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });
});

describe("GithubOrgSyncService.deleteConfig", () => {
  test("deletes the org's config", async () => {
    // Setup
    const federation = setup();
    const config = await seedConfig(federation);

    // Action
    const deleted = await federation.githubOrgSyncService.deleteConfig(actor);

    // Assert
    expect(deleted).toMatchObject({ id: config.id, githubOrgName: "acme" });
    expect(await federation.githubOrgSyncConfigStore.findByOrgId(ORG_ID)).toBeNull();
  });

  test("refuses an org without a config", async () => {
    // Setup
    const federation = setup();

    // Action
    const result = federation.githubOrgSyncService.deleteConfig(actor);

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: configMissing }));
  });

  test("refuses an org whose plan has no GitHub organization sync", async () => {
    // Setup
    const federation = setup({ plan: { githubOrgSync: false } });
    await seedConfig(federation);

    // Action
    const result = federation.githubOrgSyncService.deleteConfig(actor);

    // Assert
    await expect(result).rejects.toThrow(
      "Failed to delete github organization team sync due to plan restriction. Upgrade plan to delete github organization sync."
    );
  });

  test("refuses an actor who cannot delete the config", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation);
    federation.setAbility(ability([OrgPermissionActions.Edit]));

    // Action
    const result = federation.githubOrgSyncService.deleteConfig(actor);

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
    expect(await federation.githubOrgSyncConfigStore.findByOrgId(ORG_ID)).not.toBeNull();
  });
});
