import { randomUUID } from "node:crypto";

import { ProjectType } from "@app/db/schemas";
import { OrderByDirection } from "@app/lib/types";

import { KmipClient, KmipPermission } from "../models/kmip-client";
import { KmipClientOrderBy, TKmipClientStore } from "../services/dependencies";
import { InMemoryKmipClientStore } from "./in-memory-kmip-client-store";

// Foreign keys make each backend create its own orgs and projects.
export type TKmipClientStoreFixture = {
  kmipClientStore: TKmipClientStore;
  newOrg: () => Promise<string>;
  newProject: (orgId: string, options?: { type?: ProjectType; deleteAfter?: Date }) => Promise<string>;
};

export const inMemoryKmipClientStoreFixture = async (): Promise<TKmipClientStoreFixture> => {
  const kmipClientStore = new InMemoryKmipClientStore();
  return {
    kmipClientStore,
    newOrg: async () => randomUUID(),
    newProject: async (orgId, options) => {
      const id = randomUUID();
      kmipClientStore.seedProject(id, { orgId, ...options });
      return id;
    }
  };
};

const firstPage = {
  offset: 0,
  limit: 100,
  orderBy: KmipClientOrderBy.Name,
  orderDirection: OrderByDirection.ASC
};

export const describeKmipClientStoreContract = (name: string, setup: () => Promise<TKmipClientStoreFixture>) => {
  describe(`KmipClientStore contract: ${name}`, () => {
    const setupProject = async () => {
      const fixture = await setup();
      const orgId = await fixture.newOrg();
      const projectId = await fixture.newProject(orgId);
      return { ...fixture, orgId, projectId };
    };

    const insertNamed = async (kmipClientStore: TKmipClientStore, projectId: string, names: string[]) => {
      const kmipClients = names.map((clientName) =>
        KmipClient.create({ projectId, name: clientName, permissions: [KmipPermission.Get] })
      );
      await Promise.all(kmipClients.map((kmipClient) => kmipClientStore.insert(kmipClient)));
      return kmipClients;
    };

    describe("KmipClientStore.insert", () => {
      test("should store a client and find it by id, in its project and with its org", async () => {
        // Setup
        const { kmipClientStore, orgId, projectId } = await setupProject();
        const kmipClient = KmipClient.create({
          projectId,
          name: "vcenter",
          description: "Datastore encryption",
          permissions: [KmipPermission.Create, KmipPermission.GetAttributes]
        });

        // Action
        await kmipClientStore.insert(kmipClient);

        // Assert
        const { id } = kmipClient;
        expect((await kmipClientStore.findById(id))?.toJSON()).toEqual(kmipClient.toJSON());
        expect((await kmipClientStore.findInProject({ id, projectId }))?.toJSON()).toEqual(kmipClient.toJSON());
        const withOrg = await kmipClientStore.findInProjectWithOrg({ id, projectId });
        expect({ ...withOrg, kmipClient: withOrg?.kmipClient.toJSON() }).toEqual({
          kmipClient: kmipClient.toJSON(),
          orgId
        });
      });
    });

    describe("KmipClientStore.findInProject", () => {
      test("should not find an unknown client or a client of another project", async () => {
        // Setup
        const { kmipClientStore, newProject, orgId, projectId } = await setupProject();
        const [kmipClient] = await insertNamed(kmipClientStore, projectId, ["vcenter"]);
        const otherProjectId = await newProject(orgId);

        // Action
        const found = await Promise.all([
          kmipClientStore.findById(randomUUID()),
          kmipClientStore.findInProject({ id: kmipClient.id, projectId: otherProjectId }),
          kmipClientStore.findInProjectWithOrg({ id: kmipClient.id, projectId: otherProjectId }),
          kmipClientStore.findInProjectWithOrg({ id: randomUUID(), projectId })
        ]);

        // Assert
        expect(found).toEqual([null, null, null, null]);
      });

      test("should not find a client of a project pending deletion", async () => {
        // Setup
        const { kmipClientStore, newProject, orgId } = await setupProject();
        const projectId = await newProject(orgId, { deleteAfter: new Date(Date.now() + 60_000) });
        const [{ id }] = await insertNamed(kmipClientStore, projectId, ["vcenter"]);

        // Action
        const found = await Promise.all([
          kmipClientStore.findInProject({ id, projectId }),
          kmipClientStore.findInProjectWithOrg({ id, projectId })
        ]);

        // Assert
        expect(found).toEqual([null, null]);
      });
    });

    describe("KmipClientStore.listByProject", () => {
      const names = (page: { kmipClients: KmipClient[] }) => page.kmipClients.map((kmipClient) => kmipClient.name);

      test("should order the project's clients by name in the asked direction", async () => {
        // Setup
        const { kmipClientStore, newProject, orgId, projectId } = await setupProject();
        await insertNamed(kmipClientStore, projectId, ["bravo", "charlie", "alpha"]);
        await insertNamed(kmipClientStore, await newProject(orgId), ["other"]);

        // Action
        const ascending = await kmipClientStore.listByProject({ ...firstPage, projectId });
        const descending = await kmipClientStore.listByProject({
          ...firstPage,
          projectId,
          orderDirection: OrderByDirection.DESC
        });

        // Assert
        expect(names(ascending)).toEqual(["alpha", "bravo", "charlie"]);
        expect(names(descending)).toEqual(["charlie", "bravo", "alpha"]);
      });

      test.each([
        ["a page inside the list", 1, ["bravo"]],
        ["the last page", 2, ["charlie"]],
        ["a page past the last client", 3, []]
      ])("should return %s with the full total", async (_, offset, expected) => {
        // Setup
        const { kmipClientStore, projectId } = await setupProject();
        await insertNamed(kmipClientStore, projectId, ["alpha", "bravo", "charlie"]);

        // Action
        const page = await kmipClientStore.listByProject({ ...firstPage, projectId, offset, limit: 1 });

        // Assert
        expect(names(page)).toEqual(expected);
        expect(page.totalCount).toBe(3);
      });

      test("should return an empty page and a zero total for a project without clients", async () => {
        // Setup
        const { kmipClientStore, projectId } = await setupProject();

        // Action
        const page = await kmipClientStore.listByProject({ ...firstPage, projectId });

        // Assert
        expect(page).toEqual({ kmipClients: [], totalCount: 0 });
      });

      test.each([
        ["any case", "LOAD", ["100%-load", "100-load"]],
        ["a literal %", "0%", ["100%-load"]],
        ["a literal _", "a_b", ["a_b"]],
        ["a literal backslash", "\\", ["back\\slash"]]
      ])("should search names by %s", async (_, search, expected) => {
        // Setup
        const { kmipClientStore, projectId } = await setupProject();
        await insertNamed(kmipClientStore, projectId, ["100%-load", "100-load", "a_b", "axb", "back\\slash"]);

        // Action
        const page = await kmipClientStore.listByProject({ ...firstPage, projectId, search });

        // Assert
        expect(names(page).sort()).toEqual([...expected].sort());
        expect(page.totalCount).toBe(expected.length);
      });

      test("should count only the matching clients on a page past the last match", async () => {
        // Setup
        const { kmipClientStore, projectId } = await setupProject();
        await insertNamed(kmipClientStore, projectId, ["alpha-1", "alpha-2", "bravo"]);

        // Action
        const page = await kmipClientStore.listByProject({ ...firstPage, projectId, search: "alpha", offset: 5 });

        // Assert
        expect(page).toEqual({ kmipClients: [], totalCount: 2 });
      });
    });

    describe("KmipClientStore.countInOrg", () => {
      test("should count clients of the org's KMS projects that are not being deleted", async () => {
        // Setup
        const { kmipClientStore, newOrg, newProject, orgId, projectId } = await setupProject();
        await insertNamed(kmipClientStore, projectId, ["one", "two"]);
        await insertNamed(kmipClientStore, await newProject(orgId), ["three"]);
        await insertNamed(kmipClientStore, await newProject(orgId, { deleteAfter: new Date() }), ["deleted"]);
        await insertNamed(kmipClientStore, await newProject(orgId, { type: ProjectType.SecretManager }), ["not kms"]);
        await insertNamed(kmipClientStore, await newProject(await newOrg()), ["other org"]);

        // Action
        const count = await kmipClientStore.countInOrg(orgId);

        // Assert
        expect(count).toBe(3);
        expect(await kmipClientStore.countInOrg(randomUUID())).toBe(0);
      });
    });

    describe("KmipClientStore.update", () => {
      test("should write the given fields and keep the ones left undefined", async () => {
        // Setup
        const { kmipClientStore, projectId } = await setupProject();
        const kmipClient = KmipClient.create({
          projectId,
          name: "before",
          description: "kept",
          permissions: [KmipPermission.Get]
        });
        await kmipClientStore.insert(kmipClient);

        // Action
        const updated = await kmipClientStore.update(kmipClient.id, {
          name: "after",
          permissions: [KmipPermission.Create, KmipPermission.Locate]
        });

        // Assert
        const expected = { ...kmipClient.toJSON(), name: "after", permissions: ["create", "locate"] };
        expect(updated?.toJSON()).toEqual(expected);
        expect((await kmipClientStore.findById(kmipClient.id))?.toJSON()).toEqual(expected);
      });

      test("should empty the description and the permissions", async () => {
        // Setup
        const { kmipClientStore, projectId } = await setupProject();
        const kmipClient = KmipClient.create({
          projectId,
          name: "vcenter",
          description: "old",
          permissions: [KmipPermission.Get]
        });
        await kmipClientStore.insert(kmipClient);

        // Action
        const updated = await kmipClientStore.update(kmipClient.id, { description: "", permissions: [] });

        // Assert
        expect(updated?.toJSON()).toEqual({ ...kmipClient.toJSON(), description: "", permissions: [] });
      });

      test("should return null for a client that is gone", async () => {
        // Setup
        const { kmipClientStore } = await setupProject();

        // Action
        const updated = await kmipClientStore.update(randomUUID(), { name: "after" });

        // Assert
        expect(updated).toBeNull();
      });
    });

    describe("KmipClientStore.delete", () => {
      test("should remove the client and return it once", async () => {
        // Setup
        const { kmipClientStore, projectId } = await setupProject();
        const [kmipClient, kept] = await insertNamed(kmipClientStore, projectId, ["gone", "kept"]);

        // Action
        const deleted = await kmipClientStore.delete(kmipClient.id);

        // Assert
        expect(deleted?.toJSON()).toEqual(kmipClient.toJSON());
        expect(await kmipClientStore.findById(kmipClient.id)).toBeNull();
        expect(await kmipClientStore.delete(kmipClient.id)).toBeNull();
        expect((await kmipClientStore.findById(kept.id))?.id).toBe(kept.id);
      });
    });
  });
};
