import { randomUUID } from "node:crypto";

import { ProjectType, TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { ActorType } from "@app/lib/auth/actor-types";

import { Project } from "../models/project";
import { describeProjectStoreContract } from "../testing/project-store-contract";
import { buildProjectsModule } from "../testing/projects-module";
import { ProjectStore } from "./project-store";

describe("ProjectsService workspaces for License", () => {
  const h = setupIntegration();

  describeProjectStoreContract("postgres", async () => ({
    store: new ProjectStore(poolStoreConnection(h.db, () => h.db)),
    newOrg: async () => (await h.factories.organization()).id
  }));

  const build = () => ({ projects: buildProjectsModule(h.db).projectsService });

  const orgTree = async () => {
    const root = await h.factories.organization();
    const sub = await h.factories.organization({ rootOrgId: root.id, parentOrgId: root.id });
    return { root, sub };
  };

  test("should count live workspaces across the org tree, leaving out products that take no workspace slot", async () => {
    // Setup
    const { root, sub } = await orgTree();
    await h.factories.project({ orgId: root.id, type: ProjectType.SecretManager });
    await h.factories.project({ orgId: sub.id, type: ProjectType.KMS });
    await h.factories.project({ orgId: root.id, type: ProjectType.SecretManager, deleteAfter: new Date() });
    await Promise.all(
      [ProjectType.CertificateManager, ProjectType.SecretScanning, ProjectType.PAM, ProjectType.AgentVault].map(
        (type) => h.factories.project({ orgId: root.id, type })
      )
    );
    const { projects } = build();

    // Action
    const used = await projects.countWorkspaces(root.id);

    // Assert
    expect(used).toBe(2);
  });
});

describe("ProjectStore.findById", () => {
  const h = setupIntegration();

  const store = () => new ProjectStore(poolStoreConnection(h.db));

  test("should read the project facts a permission check needs", async () => {
    // Setup
    const org = await h.factories.organization();
    const { project } = await h.factories.project({
      orgId: org.id,
      type: ProjectType.KMS,
      enforceEncryptedSecretManagerSecretMetadata: true,
      auditLogsRetentionDays: 7
    });

    // Action
    const found = await store().findById(project.id);

    // Assert
    expect(found?.toJSON()).toMatchObject({
      id: project.id,
      name: project.name,
      slug: project.slug,
      orgId: org.id,
      type: ProjectType.KMS,
      enforceEncryptedSecretManagerSecretMetadata: true,
      auditLogsRetentionDays: 7
    });
  });

  test("should find nothing for a project that does not exist", async () => {
    // Action
    const found = await store().findById(randomUUID());

    // Assert
    expect(found).toBeNull();
  });
});

describe("ProjectStore.findVersion", () => {
  const h = setupIntegration();

  const store = () => new ProjectStore(poolStoreConnection(h.db));

  test("should change when the project is updated or scheduled for deletion, and read missing once it is gone", async () => {
    // Setup
    const org = await h.factories.organization();
    const { project } = await h.factories.project({ orgId: org.id });
    const initial = await store().findVersion(project.id);

    // Action
    await h
      .db(TableName.Project)
      .where({ id: project.id })
      .update({ enforceEncryptedSecretManagerSecretMetadata: true });
    const afterUpdate = await store().findVersion(project.id);
    await h
      .db(TableName.Project)
      .where({ id: project.id })
      .update({ deleteAfter: new Date(Date.now() + 60_000) });
    const afterScheduling = await store().findVersion(project.id);
    await h.db(TableName.Project).where({ id: project.id }).delete();
    const afterDeletion = await store().findVersion(project.id);

    // Assert
    expect(new Set([initial, afterUpdate, afterScheduling]).size).toBe(3);
    expect(afterDeletion).toBe("missing");
  });
});

describe("ProjectStore lifecycle on Postgres", () => {
  const h = setupIntegration();
  const DAY = 24 * 60 * 60 * 1000;
  const store = () => new ProjectStore(poolStoreConnection(h.db, () => h.db));

  test("should soft delete a live project once, restore it in its grace period, then expire it", async () => {
    // Setup
    const org = await h.factories.organization();
    const user = await h.factories.user();
    const { project: row } = await h.factories.project({ orgId: org.id, slug: "payments" });
    const project = Project.restore(row);
    project.softDelete({
      hardDelete: false,
      gracePeriod: true,
      deletedBy: { type: "user", id: user.id }
    });

    // Action
    const deleted = await store().softDelete(project);
    const deletedAgain = await store().softDelete(project);
    const restored = await store().restore(project.id, new Date());
    const liveProject = Project.restore(row);
    liveProject.expire(new Date());
    const expiredLive = await store().expire(liveProject);

    // Assert
    expect(deleted?.toJSON()).toMatchObject({ slug: "payments", deletedByActorId: user.id });
    expect(deletedAgain).toBeNull();
    expect(restored?.toJSON()).toMatchObject({ deleteAfter: null, softDeletedAt: null, deletedByActorId: null });
    expect(expiredLive).toBeNull();
  });

  test("should not restore a project whose grace period has ended", async () => {
    // Setup
    const org = await h.factories.organization();
    const { project } = await h.factories.project({
      orgId: org.id,
      softDeletedAt: new Date(Date.now() - 2 * DAY),
      deleteAfter: new Date(Date.now() - DAY)
    });

    // Action
    const restored = await store().restore(project.id, new Date());

    // Assert
    expect(restored).toBeNull();
    expect((await store().findIncludingDeleted(project.id))?.deleteAfter).not.toBeNull();
  });

  test("should list the org's projects in their grace period with who deleted them, soonest first", async () => {
    // Setup
    const org = await h.factories.organization();
    const user = await h.factories.user({ email: "ada@example.com", username: "ada@example.com", firstName: "Ada" });
    const deletedAt = new Date();
    const { project: later } = await h.factories.project({
      orgId: org.id,
      softDeletedAt: deletedAt,
      deleteAfter: new Date(Date.now() + 2 * DAY),
      deletedByActorType: "user",
      deletedByActorId: user.id
    });
    const { project: sooner } = await h.factories.project({
      orgId: org.id,
      type: ProjectType.KMS,
      softDeletedAt: deletedAt,
      deleteAfter: new Date(Date.now() + DAY)
    });
    await h.factories.project({ orgId: org.id, softDeletedAt: deletedAt, deleteAfter: new Date(Date.now() - 1000) });
    await h.factories.project({ orgId: org.id });

    // Action
    const all = await store().listDeleted(org.id);
    const secretsOnly = await store().listDeleted(org.id, ProjectType.SecretManager);

    // Assert
    expect(all.map((project) => project.id)).toEqual([sooner.id, later.id]);
    expect(all[0].deletedBy).toBeNull();
    expect(all[1].deletedBy).toEqual({
      type: "user",
      id: user.id,
      email: "ada@example.com",
      username: "ada@example.com",
      firstName: "Ada",
      lastName: user.lastName ?? null
    });
    expect(secretsOnly.map((project) => project.id)).toEqual([later.id]);
  });
});

describe("ProjectStore listings", () => {
  const h = setupIntegration();
  const store = () => new ProjectStore(poolStoreConnection(h.db));

  const projectsNamed = async (orgId: string, names: string[]) => {
    const created = [];
    // Sequential so createdAt follows the order given.
    // eslint-disable-next-line no-restricted-syntax
    for (const name of names) {
      // eslint-disable-next-line no-await-in-loop
      created.push((await h.factories.project({ orgId, name, environments: [] })).project);
    }
    return created;
  };

  test("should page the given ids by name, ignoring case, and count every match", async () => {
    // Setup
    const org = await h.factories.organization();
    const other = await h.factories.organization();
    const [bravo, alpha, charlie] = await projectsNamed(org.id, ["bravo", "Alpha", "charlie"]);
    const deleting = (await h.factories.project({ orgId: org.id, name: "aaa", deleteAfter: new Date() })).project;
    const elsewhere = (await h.factories.project({ orgId: other.id, name: "abc" })).project;
    const ids = [bravo.id, alpha.id, charlie.id, deleting.id, elsewhere.id];

    // Action
    const all = await store().listByIds({ projectIds: ids, orgIds: [org.id] });
    const page = await store().listByIds({ projectIds: ids, orgIds: [org.id], limit: 1, offset: 1 });
    const past = await store().listByIds({ projectIds: ids, orgIds: [org.id], limit: 1, offset: 5 });

    // Assert
    expect(all.projects.map((p) => p.name)).toEqual(["Alpha", "bravo", "charlie"]);
    expect(all.totalCount).toBe(3);
    expect(page.projects.map((p) => p.name)).toEqual(["bravo"]);
    expect(page.totalCount).toBe(3);
    expect(past).toEqual({ projects: [], totalCount: 3 });
  });

  test("should filter by type", async () => {
    // Setup
    const org = await h.factories.organization();
    const secrets = (await h.factories.project({ orgId: org.id, type: ProjectType.SecretManager })).project;
    const kms = (await h.factories.project({ orgId: org.id, type: ProjectType.KMS })).project;

    // Action
    const { projects } = await store().listByIds({
      projectIds: [secrets.id, kms.id],
      orgIds: [org.id],
      type: ProjectType.KMS
    });

    // Assert
    expect(projects.map((p) => p.id)).toEqual([kms.id]);
  });

  test("should find a live project by id or by org and slug, and never one being deleted", async () => {
    // Setup
    const org = await h.factories.organization();
    const live = (await h.factories.project({ orgId: org.id, description: "kept" })).project;
    const deleting = (await h.factories.project({ orgId: org.id, deleteAfter: new Date() })).project;

    // Action
    const byId = await store().findById(live.id);
    const bySlug = await store().findBySlug(org.id, live.slug);
    const gone = await store().findById(deleting.id);

    // Assert
    expect(byId?.toJSON()).toMatchObject({ id: live.id, description: "kept" });
    expect(bySlug?.id).toBe(live.id);
    expect(gone).toBeNull();
  });

  test("should search the org's live projects by name and sort by the column asked, then name", async () => {
    // Setup
    const org = await h.factories.organization();
    const [one, two] = await projectsNamed(org.id, ["web one", "web two"]);
    await projectsNamed(org.id, ["api"]);
    await h.factories.project({ orgId: org.id, name: "web gone", deleteAfter: new Date() });

    // Action
    const member = { type: ActorType.USER as const, id: randomUUID() };
    const byNewest = await store().search({
      orgId: org.id,
      member,
      name: "web",
      sortBy: "createdAt",
      sortDir: "desc",
      limit: 10,
      offset: 0
    });
    const firstOnly = await store().search({
      orgId: org.id,
      member,
      sortBy: "name",
      sortDir: "asc",
      limit: 1,
      offset: 0,
      projectIds: [one.id, two.id]
    });

    // Assert
    expect(byNewest.projects.map((p) => p.project.id)).toEqual([two.id, one.id]);
    expect(byNewest.totalCount).toBe(2);
    expect(firstOnly.projects.map((p) => p.project.id)).toEqual([one.id]);
    expect(firstOnly.totalCount).toBe(2);
  });
});

describe("ProjectsService.findProjectNames", () => {
  const h = setupIntegration();

  test("should name the projects asked for, skipping ones scheduled for deletion and ids that don't exist", async () => {
    // Setup
    const org = await h.factories.organization();
    const { project: live } = await h.factories.project({ orgId: org.id });
    const { project: deleted } = await h.factories.project({ orgId: org.id, deleteAfter: new Date() });
    await h.factories.project({ orgId: org.id });
    const { projectsService } = buildProjectsModule(h.db);

    // Action
    const names = await projectsService.findProjectNames([live.id, deleted.id, randomUUID()]);

    // Assert
    expect(names).toEqual([{ id: live.id, name: live.name, orgId: org.id }]);
  });

  test("should name nothing without asking the database when no ids are given", async () => {
    // Setup
    const { projectsService } = buildProjectsModule(h.db);

    // Action
    const names = await projectsService.findProjectNames([]);

    // Assert
    expect(names).toEqual([]);
  });
});
