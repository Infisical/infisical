import { ProjectType } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { ProjectStore } from "./project-store";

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

  test("should find a live project's full row by id or by org and slug, and never one being deleted", async () => {
    // Setup
    const org = await h.factories.organization();
    const live = (await h.factories.project({ orgId: org.id, description: "kept" })).project;
    const deleting = (await h.factories.project({ orgId: org.id, deleteAfter: new Date() })).project;

    // Action
    const byId = await store().findRow({ projectId: live.id });
    const bySlug = await store().findRow({ orgId: org.id, slug: live.slug });
    const gone = await store().findRow({ projectId: deleting.id });

    // Assert
    expect(byId).toMatchObject({ id: live.id, description: "kept" });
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
    const byNewest = await store().search({
      orgId: org.id,
      name: "web",
      sortBy: "createdAt",
      sortDir: "desc",
      limit: 10,
      offset: 0
    });
    const firstOnly = await store().search({
      orgId: org.id,
      sortBy: "name",
      sortDir: "asc",
      limit: 1,
      offset: 0,
      projectIds: [one.id, two.id]
    });

    // Assert
    expect(byNewest.projects.map((p) => p.id)).toEqual([two.id, one.id]);
    expect(byNewest.totalCount).toBe(2);
    expect(firstOnly.projects.map((p) => p.id)).toEqual([one.id]);
    expect(firstOnly.totalCount).toBe(2);
  });
});
