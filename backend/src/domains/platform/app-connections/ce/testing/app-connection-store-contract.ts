import { randomUUID } from "node:crypto";

import { AppConnection } from "../models/app-connection";
import { AppConnectionProvider } from "../models/app-connection-enums";
import { ConnectionScope } from "../models/connection-scope";
import { GatewayRoute } from "../models/gateway-route";
import { TAppConnectionStore } from "../services/dependencies";

export type TAppConnectionStoreHarness = {
  store: TAppConnectionStore;
  // Locks and delete need a store bound to one tx.
  transaction: <T>(work: (store: TAppConnectionStore) => Promise<T>) => Promise<T>;
  // Postgres needs real org and project rows behind these ids.
  newOrg: () => Promise<string>;
  newProject: (orgId: string) => Promise<string>;
};

const connectionIn = (
  scope: { orgId: string; projectId?: string | null },
  overrides: { name?: string; provider?: AppConnectionProvider; credentials?: string } = {}
) =>
  AppConnection.create({
    name: overrides.name ?? `connection-${randomUUID()}`,
    provider: overrides.provider ?? AppConnectionProvider.AWS,
    method: "access-key",
    scope: ConnectionScope.of(scope),
    route: GatewayRoute.of({}),
    encryptedCredentials: Buffer.from(overrides.credentials ?? "first"),
    encryptedConfiguration: null
  });

export const describeAppConnectionStoreContract = (name: string, setup: () => Promise<TAppConnectionStoreHarness>) => {
  describe(`${name} (contract)`, () => {
    test("reads back what it inserted, whatever the case of the ID", async () => {
      const { store, newOrg } = await setup();
      const orgId = await newOrg();

      const created = await store.insert(connectionIn({ orgId }, { name: "prod-aws" }));

      expect((await store.findById(created.id.toUpperCase()))?.toJSON()).toMatchObject({
        id: created.id,
        name: "prod-aws",
        app: AppConnectionProvider.AWS,
        orgId,
        projectId: null,
        version: 2,
        isAutoRotationEnabled: false
      });
      expect(await store.findById(randomUUID())).toBeNull();
    });

    test("finds a name among the organization's own connections, or inside one project", async () => {
      const { store, newOrg, newProject } = await setup();
      const orgId = await newOrg();
      const projectId = await newProject(orgId);
      const orgLevel = await store.insert(connectionIn({ orgId }, { name: "shared-name" }));
      const projectLevel = await store.insert(connectionIn({ orgId, projectId }, { name: "shared-name" }));

      expect((await store.findByName({ name: "shared-name", orgId }))?.id).toBe(orgLevel.id);
      expect((await store.findByName({ name: "shared-name", orgId, projectId }))?.id).toBe(projectLevel.id);
      expect(await store.findByName({ name: "shared-name", orgId: await newOrg() })).toBeNull();
    });

    test("refuses a second connection with a name its organization or project already uses", async () => {
      const { store, newOrg, newProject } = await setup();
      const orgId = await newOrg();
      const projectId = await newProject(orgId);
      await store.insert(connectionIn({ orgId }, { name: "taken" }));
      await store.insert(connectionIn({ orgId, projectId }, { name: "taken" }));

      await expect(store.insert(connectionIn({ orgId }, { name: "taken" }))).rejects.toThrow(
        'An App Connection with the name "taken" already exists'
      );
      await expect(store.insert(connectionIn({ orgId, projectId }, { name: "taken" }))).rejects.toThrow(
        'An App Connection with the name "taken" already exists'
      );
      expect((await store.listByProvider({ provider: AppConnectionProvider.AWS, orgId })).length).toBe(1);
    });

    test("refuses a rename to a name another connection in the scope uses", async () => {
      const { store, newOrg } = await setup();
      const orgId = await newOrg();
      await store.insert(connectionIn({ orgId }, { name: "taken" }));
      const other = await store.insert(connectionIn({ orgId }, { name: "free" }));

      other.describe({ name: "taken" });

      await expect(store.save(other)).rejects.toThrow('An App Connection with the name "taken" already exists');
      expect((await store.findById(other.id))?.name).toBe("free");
    });

    test("filters a lookup by ID to one organization and provider", async () => {
      const { store, newOrg } = await setup();
      const orgId = await newOrg();
      const aws = await store.insert(connectionIn({ orgId }));
      const gcp = await store.insert(connectionIn({ orgId }, { provider: AppConnectionProvider.GCP }));
      const elsewhere = await store.insert(connectionIn({ orgId: await newOrg() }));
      const ids = [aws.id, gcp.id, elsewhere.id];

      expect((await store.findByIds(ids)).map((c) => c.id).sort()).toEqual([...ids].sort());
      expect((await store.findByIds(ids, { orgId })).map((c) => c.id).sort()).toEqual([aws.id, gcp.id].sort());
      expect((await store.findByIds(ids, { provider: AppConnectionProvider.GCP })).map((c) => c.id)).toEqual([gcp.id]);
    });

    test("lists a project's connections apart from the organization's", async () => {
      const { store, newOrg, newProject } = await setup();
      const orgId = await newOrg();
      const projectId = await newProject(orgId);
      const orgLevel = await store.insert(connectionIn({ orgId }));
      const projectLevel = await store.insert(connectionIn({ orgId, projectId }));

      const inProject = await store.listWithDetails({ projectId });
      expect(inProject.map((c) => c.connection.id)).toEqual([projectLevel.id]);
      expect(inProject[0].project).toMatchObject({ id: projectId });
      expect(inProject[0].rotation).toBeNull();

      const inOrg = await store.listWithDetails({ orgId, provider: AppConnectionProvider.AWS });
      expect(inOrg.map((c) => c.connection.id).sort()).toEqual([orgLevel.id, projectLevel.id].sort());
      expect(await store.listWithDetails({ orgId, provider: AppConnectionProvider.GCP })).toEqual([]);
    });

    test("lists a provider's connections in one project, or only the organization's own", async () => {
      const { store, newOrg, newProject } = await setup();
      const orgId = await newOrg();
      const projectId = await newProject(orgId);
      const orgLevel = await store.insert(connectionIn({ orgId }));
      const projectLevel = await store.insert(connectionIn({ orgId, projectId }));
      await store.insert(connectionIn({ orgId }, { provider: AppConnectionProvider.GCP }));

      const inOrg = await store.listByProvider({ provider: AppConnectionProvider.AWS, orgId });
      expect(inOrg.map((c) => c.id)).toEqual([orgLevel.id]);
      const inProject = await store.listByProvider({ provider: AppConnectionProvider.AWS, projectId });
      expect(inProject.map((c) => c.id)).toEqual([projectLevel.id]);
    });

    test("saves only the fields the connection changed", async () => {
      const { store, newOrg } = await setup();
      const created = await store.insert(connectionIn({ orgId: await newOrg() }, { name: "before" }));
      const otherWriter = (await store.findById(created.id))!;
      otherWriter.replaceCredentials(Buffer.from("rotated meanwhile"));
      await store.save(otherWriter);

      created.describe({ name: "after", description: "renamed" });
      const saved = await store.save(created);

      expect(saved?.toJSON()).toMatchObject({ name: "after", description: "renamed" });
      expect(saved?.encryptedCredentials.toString()).toBe("rotated meanwhile");
    });

    test("answers null when the connection to save is gone", async () => {
      const { store, newOrg } = await setup();
      const neverStored = connectionIn({ orgId: await newOrg() });
      neverStored.describe({ name: "renamed" });

      expect(await store.save(neverStored)).toBeNull();
    });

    test("replaces credentials only while the ones the caller read are still stored", async () => {
      const { store, newOrg } = await setup();
      const created = await store.insert(connectionIn({ orgId: await newOrg() }, { credentials: "first" }));

      const first = (await store.findById(created.id))!;
      first.replaceCredentials(Buffer.from("second"));
      const second = (await store.findById(created.id))!;
      second.replaceCredentials(Buffer.from("third"));

      expect(await store.save(first, { ifCredentials: Buffer.from("first") })).not.toBeNull();
      expect(await store.save(second, { ifCredentials: Buffer.from("first") })).toBeNull();
      expect((await store.findById(created.id))?.encryptedCredentials.toString()).toBe("second");
    });

    test("turns automatic rotation on and off", async () => {
      const { store, newOrg } = await setup();
      const created = await store.insert(connectionIn({ orgId: await newOrg() }));

      created.enableAutoRotation();
      await store.save(created);
      expect((await store.findById(created.id))?.toJSON().isAutoRotationEnabled).toBe(true);

      created.disableAutoRotation();
      await store.save(created);
      expect((await store.findById(created.id))?.toJSON().isAutoRotationEnabled).toBe(false);
    });

    test("deletes under the row lock and answers null the second time", async () => {
      const { store, transaction, newOrg } = await setup();
      const created = await store.insert(connectionIn({ orgId: await newOrg() }));

      const deleted = await transaction(async (tx) => {
        await tx.lockForUpdate(created.id);
        return tx.delete(created);
      });

      expect(deleted?.id).toBe(created.id);
      expect(await store.findById(created.id)).toBeNull();
      expect(await transaction((tx) => tx.delete(created))).toBeNull();
    });

    test("locks only the connections that still exist", async () => {
      const { store, transaction, newOrg } = await setup();
      const created = await store.insert(connectionIn({ orgId: await newOrg() }));

      expect(await transaction((tx) => tx.lockExistingForKeyShare([created.id, randomUUID()]))).toEqual([created.id]);
    });
  });
};
