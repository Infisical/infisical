import { ProjectUpgradeStatus, ProjectVersion, TableName } from "@app/db/schemas";
import { seedData1 } from "@app/db/seed-data";
import { InstanceConfigCoreModule } from "@app/domains/platform/instance-config-core/ce/module";
import { initEnvConfig } from "@app/lib/config/env";
import { initLogger, logger } from "@app/lib/logger";
import {
  LegacyProjectKeySource,
  LegacyProjectVerificationReason,
  LegacyProjectVerificationTable
} from "@app/services/legacy-project-migration/legacy-project-migration-types";

import { legacyProjectMigrationJob } from "./fakes/legacy-project-migration-queue";
import { createIsolatedOrgAndProject } from "./testUtils/fixtures";
import { createLegacyProject, TLegacyKeyHolder } from "./testUtils/legacy-projects";
import { createSecretV2, getSecretsV2 } from "./testUtils/secrets";
import { deleteUsers } from "./testUtils/users";

const migration = () => legacyProjectMigrationJob;

describe("Legacy project migration", () => {
  let org: Awaited<ReturnType<typeof createIsolatedOrgAndProject>>;
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    // The fixtures encrypt in this file's module graph, which the server's initialization doesn't reach.
    initLogger();
    await initEnvConfig(() => InstanceConfigCoreModule.readFipsSetting(testDb), logger);
    org = await createIsolatedOrgAndProject("legacy-migration");
  });

  afterAll(async () => {
    await org.cleanup();
    await deleteUsers(createdUserIds);
  });

  const newLegacyProject = async (keyHolder: TLegacyKeyHolder, version?: ProjectVersion.V1 | ProjectVersion.V2) => {
    const project = await createLegacyProject({ orgId: org.orgId, readerUserId: seedData1.id, keyHolder, version });
    createdUserIds.push(...project.createdUserIds);
    return project;
  };

  const readSecrets = async (projectId: string) => {
    const { secrets } = await getSecretsV2({
      workspaceId: projectId,
      environmentSlug: "dev",
      secretPath: "/",
      authToken: org.authToken
    });
    return Object.fromEntries(secrets.map((s) => [s.secretKey, s]));
  };

  // The version, row counts and tag links are what the migration promises and no API shows them all, so the spec
  // reads them from the database.
  const readProject = async (projectId: string, folderId: string) => {
    const project = await testDb(TableName.Project).where({ id: projectId }).first();
    const [{ count: secrets }] = await testDb(TableName.SecretV2).where({ folderId }).count("*", { as: "count" });
    const [{ count: versions }] = await testDb(TableName.SecretVersionV2)
      .where({ folderId })
      .count("*", { as: "count" });
    return { version: project?.version, secrets: Number(secrets), versions: Number(versions) };
  };

  test("upgrades a V1 project through its active bot, keeping every secret, its history and tags", async () => {
    const legacy = await newLegacyProject("bot");
    const tagId = await legacy.addTag("backend");
    await legacy.addSecret({ key: "DB_PASSWORD", values: ["first", "second"], comment: "rotated", tagIds: [tagId] });
    // eslint-disable-next-line no-template-curly-in-string -- an Infisical secret reference, not a JS template
    await legacy.addSecret({ key: "DB_URL", values: ["postgres://${DB_PASSWORD}@db"] });
    await legacy.addVersionOfDeletedSecret({ key: "OLD_TOKEN", value: "gone" });

    const result = await migration().migrateProject({ projectId: legacy.projectId, dryRun: false });

    expect(result).toMatchObject({
      keySource: LegacyProjectKeySource.ProjectBot,
      fromVersion: ProjectVersion.V1,
      secrets: 2,
      secretVersions: 4,
      droppedSecretVersions: 0
    });
    expect(await readProject(legacy.projectId, legacy.folderId)).toEqual({
      version: ProjectVersion.V3,
      secrets: 2,
      versions: 4
    });

    const secrets = await readSecrets(legacy.projectId);
    expect(secrets.DB_PASSWORD).toMatchObject({ secretValue: "second", secretComment: "rotated", version: 2 });
    expect(secrets.DB_URL.secretValue).toBe("postgres://second@db");

    const tagLinks = await testDb(TableName.SecretV2JnTag).where({ secret_tagsId: tagId });
    expect(tagLinks).toHaveLength(1);

    expect(await migration().verifyMigratedProject(legacy.projectId)).toMatchObject({
      secrets: 2,
      secretVersions: 4,
      problems: []
    });
  });

  test("upgrades a project spread over environments and folders, so references, overrides and metadata still work", async () => {
    const legacy = await newLegacyProject("bot");
    const staging = await legacy.addEnvironment("staging");
    const backend = await legacy.addFolder("backend");
    await legacy.addSecret({ key: "API_URL", values: ["https://staging.example.com"], folderId: staging });
    await legacy.addSecret({ key: "HOST", values: ["db.internal"], folderId: backend });
    const password = await legacy.addSecret({ key: "DB_PASSWORD", values: ["first", "second"] });
    await legacy.addSecret({ key: "DB_PASSWORD", values: ["mine"], userId: seedData1.id });
    // eslint-disable-next-line no-template-curly-in-string -- Infisical secret references, not JS templates
    await legacy.addSecret({ key: "REFS", values: ["${DB_PASSWORD}|${staging.API_URL}|${dev.backend.HOST}"] });
    await legacy.addSecret({ key: "EMPTY", values: [""] });
    await testDb(TableName.Secret)
      .where({ id: password })
      .update({ metadata: JSON.stringify([{ key: "owner", value: "team-a" }]), secretReminderNote: "rotate it" });

    const result = await migration().migrateProject({ projectId: legacy.projectId, dryRun: false });

    expect(result).toMatchObject({ secrets: 6, addedCurrentVersions: 0 });
    const { secrets } = await getSecretsV2({
      workspaceId: legacy.projectId,
      environmentSlug: "dev",
      secretPath: "/",
      authToken: org.authToken
    });
    const byKeyAndType = Object.fromEntries(secrets.map((s) => [`${s.secretKey}:${s.type}`, s.secretValue]));
    expect(byKeyAndType).toMatchObject({
      "DB_PASSWORD:shared": "second",
      "DB_PASSWORD:personal": "mine",
      "REFS:shared": "second|https://staging.example.com|db.internal",
      "EMPTY:shared": ""
    });
    const upgraded = await testDb(TableName.SecretV2).where({ id: password }).first();
    expect(upgraded).toMatchObject({ metadata: [{ key: "owner", value: "team-a" }], reminderNote: "rotate it" });
    expect((await migration().verifyMigratedProject(legacy.projectId)).problems).toEqual([]);
  });

  test("gives a secret with no history a version row for its current value", async () => {
    const legacy = await newLegacyProject("bot");
    const pulled = await legacy.addSecret({ key: "FROM_INTEGRATION", values: ["pulled"], withoutVersions: true });

    const result = await migration().migrateProject({ projectId: legacy.projectId, dryRun: false });

    expect(result).toMatchObject({ secrets: 1, secretVersions: 1, addedCurrentVersions: 1 });
    const versions = await testDb(TableName.SecretVersionV2).where({ secretId: pulled });
    expect(versions).toHaveLength(1);
    expect(versions[0].version).toBe(1);
    expect((await migration().verifyMigratedProject(legacy.projectId)).problems).toEqual([]);
  });

  test("refuses a project with two shared secrets of the same name in one folder, naming them", async () => {
    const legacy = await newLegacyProject("bot");
    await legacy.addSecret({ key: "TWICE", values: ["one"] });
    await legacy.addSecret({ key: "TWICE", values: ["two"] });

    await expect(migration().migrateProject({ projectId: legacy.projectId, dryRun: false })).rejects.toThrow(
      /'TWICE' \(2 secrets in folder/
    );
    expect((await readProject(legacy.projectId, legacy.folderId)).version).toBe(ProjectVersion.V1);
  });

  test("refuses a project with more secrets, versions and folders than one upgrade handles, until the limit is raised", async () => {
    const legacy = await newLegacyProject("bot");
    await legacy.addFolder("backend");
    await legacy.addSecret({ key: "API_KEY", values: ["v1", "v2"] });
    await legacy.addSecret({ key: "DB_URL", values: ["v1", "v2"] });

    await expect(
      migration().migrateProject({ projectId: legacy.projectId, dryRun: false, maxProjectRows: 7 })
    ).rejects.toThrow(/has 2 secrets, 4 secret versions and 2 folders, more than the 7 an upgrade handles at once/);
    expect((await readProject(legacy.projectId, legacy.folderId)).version).toBe(ProjectVersion.V1);

    const result = await migration().migrateProject({ projectId: legacy.projectId, dryRun: false, maxProjectRows: 8 });

    expect(result).toMatchObject({ secrets: 2, secretVersions: 4 });
  });

  test("refuses a project with more encrypted data than one upgrade loads, until the limit is raised", async () => {
    const legacy = await newLegacyProject("bot");
    await legacy.addSecret({ key: "CERTIFICATE", values: ["x".repeat(2000)] });

    await expect(
      migration().migrateProject({ projectId: legacy.projectId, dryRun: false, maxProjectBytes: 1000 })
    ).rejects.toThrow(
      /holds \d+ bytes of encrypted secrets and secret history, more than the 1000 bytes an upgrade loads at once/
    );
    expect((await readProject(legacy.projectId, legacy.folderId)).version).toBe(ProjectVersion.V1);

    const result = await migration().migrateProject({ projectId: legacy.projectId, dryRun: false });

    expect(result).toMatchObject({ secrets: 1, secretVersions: 1 });
    expect((await readSecrets(legacy.projectId)).CERTIFICATE.secretValue).toBe("x".repeat(2000));
  });

  test("upgrades a V2 project through a member's key the server stored", async () => {
    const legacy = await newLegacyProject("server-held-member", ProjectVersion.V2);
    await legacy.addSecret({ key: "API_KEY", values: ["abc"] });

    const result = await migration().migrateProject({ projectId: legacy.projectId, dryRun: false });

    expect(result.keySource).toBe(LegacyProjectKeySource.ServerHeldMemberKey);
    expect((await readSecrets(legacy.projectId)).API_KEY.secretValue).toBe("abc");
  });

  test("a dry run checks the whole move and leaves the project as it was, without a KMS key or history", async () => {
    const legacy = await newLegacyProject("bot");
    await legacy.addSecret({ key: "API_KEY", values: ["v1", "v2", "v3"] });
    const readKmsKey = async () => {
      const project = await testDb(TableName.Project).where({ id: legacy.projectId }).first();
      return [project?.kmsSecretManagerKeyId ?? null, project?.kmsSecretManagerEncryptedDataKey ?? null];
    };
    expect(await readKmsKey()).toEqual([null, null]);

    const result = await migration().migrateProject({ projectId: legacy.projectId, dryRun: true });

    expect(result).toMatchObject({ dryRun: true, secrets: 1, secretVersions: 3 });
    expect(await readProject(legacy.projectId, legacy.folderId)).toEqual({
      version: ProjectVersion.V1,
      secrets: 0,
      versions: 0
    });
    expect(await readKmsKey()).toEqual([null, null]);
    expect(await testDb(TableName.FolderCommit).where({ folderId: legacy.folderId })).toHaveLength(0);
  });

  test("a dry run of a project that already has its KMS key uses it without writing anything", async () => {
    // A secret written through the API gives the org's V3 project its key, which the legacy project then shares.
    await createSecretV2({
      workspaceId: org.projectId,
      environmentSlug: "dev",
      secretPath: "/",
      key: "SEED",
      value: "seed",
      authToken: org.authToken
    });
    const v3Project = await testDb(TableName.Project).where({ id: org.projectId }).first();
    if (!v3Project?.kmsSecretManagerKeyId) throw new Error("The V3 project has no KMS key");
    const legacy = await newLegacyProject("bot");
    await legacy.addSecret({ key: "API_KEY", values: ["v1", "v2"] });
    await testDb(TableName.Project).where({ id: legacy.projectId }).update({
      kmsSecretManagerKeyId: v3Project.kmsSecretManagerKeyId,
      kmsSecretManagerEncryptedDataKey: v3Project.kmsSecretManagerEncryptedDataKey
    });
    const countKeys = async () => Number((await testDb(TableName.KmsKey).count("*", { as: "count" }))[0].count);
    const keysBefore = await countKeys();

    const result = await migration().migrateProject({ projectId: legacy.projectId, dryRun: true });

    expect(result).toMatchObject({ dryRun: true, secrets: 1, secretVersions: 2 });
    expect(await countKeys()).toBe(keysBefore);
    const after = await testDb(TableName.Project).where({ id: legacy.projectId }).first();
    expect(after?.kmsSecretManagerKeyId).toBe(v3Project.kmsSecretManagerKeyId);
    expect(after?.version).toBe(ProjectVersion.V1);
  });

  test("records the upgrade in point-in-time history, so a checkpoint from before it doesn't hide the secrets", async () => {
    const legacy = await newLegacyProject("bot");
    await legacy.addSecret({ key: "API_KEY", values: ["v1", "v2"] });
    await legacy.addSecret({ key: "DB_URL", values: ["postgres://db"] });
    await legacy.addVersionOfDeletedSecret({ key: "OLD_TOKEN", value: "gone" });
    // A folder change before the upgrade leaves a checkpoint that lists none of the legacy secrets.
    const folder = await testDb(TableName.SecretFolder).where({ id: legacy.folderId }).first();
    if (!folder) throw new Error("The legacy project's folder is missing");
    const [earlierCommit] = await testDb(TableName.FolderCommit)
      .insert({
        folderId: legacy.folderId,
        envId: folder.envId,
        actorType: "platform",
        actorMetadata: {},
        message: "Folder created"
      })
      .returning("*");
    await testDb(TableName.FolderCheckpoint).insert({ folderCommitId: earlierCommit.id });

    await migration().migrateProject({ projectId: legacy.projectId, dryRun: false });

    const latestCheckpoint = await testDb(TableName.FolderCheckpoint)
      .join(TableName.FolderCommit, `${TableName.FolderCheckpoint}.folderCommitId`, `${TableName.FolderCommit}.id`)
      .where(`${TableName.FolderCommit}.folderId`, legacy.folderId)
      .orderBy(`${TableName.FolderCheckpoint}.createdAt`, "desc")
      .select(`${TableName.FolderCheckpoint}.id`, `${TableName.FolderCommit}.message`)
      .first();
    if (!latestCheckpoint) throw new Error("The folder has no checkpoint");
    expect(latestCheckpoint.message).toBe("Upgraded from a legacy end-to-end encrypted project");
    const listedVersions = await testDb(TableName.FolderCheckpointResources)
      .join(
        TableName.SecretVersionV2,
        `${TableName.FolderCheckpointResources}.secretVersionId`,
        `${TableName.SecretVersionV2}.id`
      )
      .where(`${TableName.FolderCheckpointResources}.folderCheckpointId`, latestCheckpoint.id)
      .select(`${TableName.SecretVersionV2}.key`, `${TableName.SecretVersionV2}.version`)
      .orderBy(`${TableName.SecretVersionV2}.key`);
    expect(listedVersions).toEqual([
      { key: "API_KEY", version: 2 },
      { key: "DB_URL", version: 1 }
    ]);
  });

  test("commits an environment's root folder last and gives the environment its first tree checkpoint there", async () => {
    const legacy = await newLegacyProject("bot");
    const subfolderId = await legacy.addFolder("backend");
    await legacy.addSecret({ key: "IN_ROOT", values: ["a"] });
    await legacy.addSecret({ key: "IN_SUBFOLDER", values: ["b"], folderId: subfolderId });
    const root = await testDb(TableName.SecretFolder).where({ id: legacy.folderId }).first();
    if (!root) throw new Error("The legacy project's root folder is missing");

    await migration().migrateProject({ projectId: legacy.projectId, dryRun: false });

    const commits = await testDb(TableName.FolderCommit).where({ envId: root.envId }).orderBy("commitId", "asc");
    expect(commits.map(({ folderId }) => folderId)).toEqual([subfolderId, legacy.folderId]);
    const treeCheckpoints = await testDb(TableName.FolderTreeCheckpoint).whereIn(
      "folderCommitId",
      commits.map(({ id }) => id)
    );
    expect(treeCheckpoints.map(({ folderCommitId }) => folderCommitId)).toEqual([commits[1].id]);
  });

  test("upgrades the secrets of an environment pending deletion, so a restore brings them back", async () => {
    const legacy = await newLegacyProject("bot");
    const removedFolderId = await legacy.addEnvironment("old");
    await legacy.addSecret({ key: "IN_REMOVED_ENV", values: ["kept"], folderId: removedFolderId });
    await legacy.addSecret({ key: "API_KEY", values: ["abc"] });
    const removedFolder = await testDb(TableName.SecretFolder).where({ id: removedFolderId }).first();
    if (!removedFolder) throw new Error("The environment's folder is missing");
    await testDb(TableName.Environment)
      .where({ id: removedFolder.envId })
      .update({ deleteAfter: new Date(Date.now() + 7 * 24 * 3600 * 1000) });

    const result = await migration().migrateProject({ projectId: legacy.projectId, dryRun: false });

    expect(result).toMatchObject({ secrets: 2 });
    expect((await readProject(legacy.projectId, removedFolderId)).secrets).toBe(1);
  });

  test("builds the indexes the upgrade reads through when they are missing", async () => {
    const names = [
      "idx_secret_versions_folder_id",
      "idx_secret_tag_junction_secrets_id",
      "idx_secret_version_tag_junction_secret_versions_id"
    ];
    await Promise.all(names.map((name) => testDb.raw(`DROP INDEX IF EXISTS "${name}"`)));
    expect(await migration().findMissingReadIndexes()).toEqual(names);

    await migration().buildReadIndexes(names);

    expect(await migration().findMissingReadIndexes()).toEqual([]);
  });

  test("a project only a member's password opens is refused", async () => {
    const legacy = await newLegacyProject("password-member");
    await legacy.addSecret({ key: "API_KEY", values: ["abc"] });

    await expect(migration().migrateProject({ projectId: legacy.projectId, dryRun: false })).rejects.toThrow(
      /can't be unlocked by the server/
    );
    expect((await readProject(legacy.projectId, legacy.folderId)).version).toBe(ProjectVersion.V1);
  });

  test("a project with no secrets moves without a key and drops the history of deleted secrets", async () => {
    const legacy = await newLegacyProject("none");
    await legacy.addVersionOfDeletedSecret({ key: "OLD_TOKEN", value: "gone" });

    const result = await migration().migrateProject({ projectId: legacy.projectId, dryRun: false });

    expect(result).toMatchObject({ keySource: LegacyProjectKeySource.None, secrets: 0, droppedSecretVersions: 1 });
    expect(await readProject(legacy.projectId, legacy.folderId)).toEqual({
      version: ProjectVersion.V3,
      secrets: 0,
      versions: 0
    });
  });

  test("the check names upgraded rows that don't decrypt or are gone", async () => {
    const legacy = await newLegacyProject("bot");
    const corruptedId = await legacy.addSecret({ key: "A", values: ["a"] });
    await legacy.addSecret({ key: "B", values: ["b1", "b2"] });
    await migration().migrateProject({ projectId: legacy.projectId, dryRun: false });

    await testDb(TableName.SecretV2)
      .where({ id: corruptedId })
      .update({ encryptedValue: Buffer.from("not a ciphertext") });
    const [removedVersion] = await testDb(TableName.SecretVersionV2)
      .where({ folderId: legacy.folderId, version: 2 })
      .delete()
      .returning("id");

    const { problems } = await migration().verifyMigratedProject(legacy.projectId);

    expect(problems).toEqual([
      {
        table: LegacyProjectVerificationTable.Secrets,
        id: corruptedId,
        reason: LegacyProjectVerificationReason.Undecryptable
      },
      {
        table: LegacyProjectVerificationTable.SecretVersions,
        id: (removedVersion as { id: string }).id,
        reason: LegacyProjectVerificationReason.Missing
      }
    ]);
  });

  test("unlocks a project through an inactive bot that kept its key, or a key held only through a group", async () => {
    const throughInactiveBot = await newLegacyProject("none");
    await throughInactiveBot.addBot({ isActive: false });
    await throughInactiveBot.addSecret({ key: "A", values: ["a"] });
    const throughGroup = await newLegacyProject("none");
    const holder = await throughGroup.addMember({ serverHeld: true });
    await throughGroup.addSecret({ key: "A", values: ["a"] });
    await testDb(TableName.Membership).where({ actorUserId: holder, scopeProjectId: throughGroup.projectId }).delete();

    const candidates = (
      await legacyProjectMigrationJob.findAutoMigrationCandidates({ hasSecrets: true, limit: 10_000 })
    ).map(({ id }) => id);
    expect(candidates).toEqual(expect.arrayContaining([throughInactiveBot.projectId, throughGroup.projectId]));

    const viaBot = await migration().migrateProject({ projectId: throughInactiveBot.projectId, dryRun: false });
    const viaGroup = await migration().migrateProject({ projectId: throughGroup.projectId, dryRun: false });

    expect(viaBot.keySource).toBe(LegacyProjectKeySource.ProjectBot);
    expect(viaGroup.keySource).toBe(LegacyProjectKeySource.ServerHeldMemberKey);
  });

  test("picks up a project an old upgrade left in progress", async () => {
    const legacy = await newLegacyProject("bot");
    await legacy.addSecret({ key: "A", values: ["a"] });
    await testDb(TableName.Project)
      .where({ id: legacy.projectId })
      .update({ upgradeStatus: ProjectUpgradeStatus.InProgress });

    const candidates = await legacyProjectMigrationJob.findAutoMigrationCandidates({ hasSecrets: true, limit: 10_000 });
    expect(candidates.map(({ id }) => id)).toContain(legacy.projectId);

    await migration().migrateProject({ projectId: legacy.projectId, dryRun: false });

    const project = await testDb(TableName.Project).where({ id: legacy.projectId }).first();
    expect(project).toMatchObject({ version: ProjectVersion.V3, upgradeStatus: null });
  });

  test("carries over a secret-less project's integration credentials when the server holds its key", async () => {
    const withKey = await newLegacyProject("bot");
    const authId = await withKey.addIntegrationAuth({ access: "gho_token", refresh: "gho_refresh" });
    const withoutKey = await newLegacyProject("none");
    await withoutKey.addIntegrationAuth({ access: "unreadable" });

    const carried = await migration().migrateProject({ projectId: withKey.projectId, dryRun: false });
    const skipped = await migration().migrateProject({ projectId: withoutKey.projectId, dryRun: false });

    expect(carried).toMatchObject({
      keySource: LegacyProjectKeySource.ProjectBot,
      integrationAuths: 1,
      skippedIntegrationAuths: 0
    });
    const auth = await testDb(TableName.IntegrationAuth).where({ id: authId }).first();
    expect(auth?.encryptedAccess).toBeTruthy();
    expect(auth?.encryptedRefresh).toBeTruthy();
    expect(await migration().verifyMigratedProject(withKey.projectId)).toMatchObject({
      integrationAuths: 1,
      problems: []
    });
    expect(skipped).toMatchObject({
      keySource: LegacyProjectKeySource.None,
      integrationAuths: 0,
      skippedIntegrationAuths: 1
    });
  });

  test("a project that was already upgraded is refused", async () => {
    const legacy = await newLegacyProject("bot");
    await legacy.addSecret({ key: "API_KEY", values: ["abc"] });
    await migration().migrateProject({ projectId: legacy.projectId, dryRun: false });

    await expect(migration().migrateProject({ projectId: legacy.projectId, dryRun: false })).rejects.toThrow(
      /already been upgraded/
    );
  });

  test("the sweep picks the projects the server can move and skips the ones that need a member", async () => {
    const withBot = await newLegacyProject("bot");
    await withBot.addSecret({ key: "A", values: ["a"] });
    const withServerKey = await newLegacyProject("server-held-member");
    await withServerKey.addSecret({ key: "A", values: ["a"] });
    const passwordOnly = await newLegacyProject("password-member");
    await passwordOnly.addSecret({ key: "A", values: ["a"] });
    const empty = await newLegacyProject("none");

    const ids = async (hasSecrets: boolean) =>
      (await legacyProjectMigrationJob.findAutoMigrationCandidates({ hasSecrets, limit: 10_000 })).map(({ id }) => id);

    const withSecrets = await ids(true);
    expect(withSecrets).toEqual(expect.arrayContaining([withBot.projectId, withServerKey.projectId]));
    expect(withSecrets).not.toContain(passwordOnly.projectId);
    expect(withSecrets).not.toContain(empty.projectId);

    const withoutSecrets = await ids(false);
    expect(withoutSecrets).toContain(empty.projectId);
    expect(withoutSecrets).not.toContain(withBot.projectId);
  });
});
