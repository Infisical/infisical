import { ProjectVersion, TableName } from "@app/db/schemas";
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
import { getSecretsV2 } from "./testUtils/secrets";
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

  test("upgrades a V2 project through a member's key the server stored", async () => {
    const legacy = await newLegacyProject("server-held-member", ProjectVersion.V2);
    await legacy.addSecret({ key: "API_KEY", values: ["abc"] });

    const result = await migration().migrateProject({ projectId: legacy.projectId, dryRun: false });

    expect(result.keySource).toBe(LegacyProjectKeySource.ServerHeldMemberKey);
    expect((await readSecrets(legacy.projectId)).API_KEY.secretValue).toBe("abc");
  });

  test("a dry run checks the whole move and leaves the project as it was", async () => {
    const legacy = await newLegacyProject("bot");
    await legacy.addSecret({ key: "API_KEY", values: ["v1", "v2", "v3"] });

    const result = await migration().migrateProject({ projectId: legacy.projectId, dryRun: true });

    expect(result).toMatchObject({ dryRun: true, secrets: 1, secretVersions: 3 });
    expect(await readProject(legacy.projectId, legacy.folderId)).toEqual({
      version: ProjectVersion.V1,
      secrets: 0,
      versions: 0
    });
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
