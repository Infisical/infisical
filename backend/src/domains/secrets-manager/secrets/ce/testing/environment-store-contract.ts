import { TDeletedEnvironment, TEnvironmentStore } from "../services/dependencies";

export type TEnvironmentStoreFixture = {
  store: TEnvironmentStore;
  newProject: () => Promise<string>;
  addLive: (input: { projectId: string; slug: string; name: string; position: number }) => Promise<string>;
  addDeleted: (input: {
    projectId: string;
    slug: string;
    name: string;
    position: number;
    deleteAfter: Date;
    softDeletedAt: Date;
    deletedBy: TDeletedEnvironment["deletedBy"];
  }) => Promise<string>;
};

export const describeEnvironmentStoreContract = (name: string, setup: () => Promise<TEnvironmentStoreFixture>) => {
  describe(`EnvironmentStore contract (${name})`, () => {
    test("should list live environments for the requested projects only, in position order", async () => {
      // Setup
      const { store, newProject, addLive } = await setup();
      const projectId = await newProject();
      const otherProjectId = await newProject();
      const prodId = await addLive({ projectId, slug: "prod", name: "Production", position: 2 });
      const devId = await addLive({ projectId, slug: "dev", name: "Development", position: 1 });
      await addLive({ projectId: otherProjectId, slug: "dev", name: "Development", position: 1 });

      // Action
      const live = await store.findLive([projectId]);

      // Assert
      expect(live).toEqual([
        { projectId, id: devId, slug: "dev", name: "Development" },
        { projectId, id: prodId, slug: "prod", name: "Production" }
      ]);
    });

    test("should return empty for an empty project id list", async () => {
      // Setup
      const { store } = await setup();

      // Action
      const live = await store.findLive([]);

      // Assert
      expect(live).toEqual([]);
    });

    test("should list deleted environments with softDeletedAt in position order", async () => {
      // Setup
      const { store, newProject, addDeleted } = await setup();
      const projectId = await newProject();
      const now = new Date();
      const deleteAfter = new Date(now.getTime() + 86_400_000);
      const deletedId = await addDeleted({
        projectId,
        slug: "staging",
        name: "Staging",
        position: 1,
        deleteAfter,
        softDeletedAt: now,
        deletedBy: null
      });

      // Action
      const deleted = await store.findDeleted(projectId);

      // Assert
      expect(deleted).toHaveLength(1);
      expect(deleted[0]).toMatchObject({ id: deletedId, slug: "staging", name: "Staging", deletedBy: null });
    });
  });
};
