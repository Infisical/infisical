import { ScanConfig } from "../models/scan-config";
import { TSecretScanningStoresFixture } from "./secret-scanning-stores-fixture";

export const describeScanConfigStoreContract = (name: string, setup: () => Promise<TSecretScanningStoresFixture>) => {
  describe(`ScanConfigStore contract: ${name}`, () => {
    describe("ScanConfigStore.save", () => {
      test("should insert a project's config", async () => {
        // Setup
        const { stores, newProject } = await setup();
        const { projectId } = await newProject();

        // Action
        const saved = await stores.scanConfigStore.save(ScanConfig.create({ projectId, content: "[extend]" }));

        // Assert
        expect(await stores.scanConfigStore.findByProjectId(projectId)).toEqual(saved);
        expect(saved.content).toBe("[extend]");
      });

      test("should replace only the content when the project has a config", async () => {
        // Setup
        const { stores, newProject } = await setup();
        const { projectId } = await newProject();
        const first = await stores.scanConfigStore.save(ScanConfig.create({ projectId, content: "[extend]" }));

        // Action
        const second = await stores.scanConfigStore.save(ScanConfig.create({ projectId, content: null }));

        // Assert
        expect(second).toMatchObject({ id: first.id, createdAt: first.createdAt, content: null });
      });
    });

    describe("ScanConfigStore.findByProjectId", () => {
      test("should return null when the project has no config", async () => {
        // Setup
        const { stores, newProject } = await setup();
        const { projectId } = await newProject();

        // Action
        const found = await stores.scanConfigStore.findByProjectId(projectId);

        // Assert
        expect(found).toBeNull();
      });
    });
  });
};
