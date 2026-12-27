import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";

import { KmipServer } from "../models/kmip-server";
import { TKmipServerStore } from "../services/dependencies";
import { InMemoryKmipServerStore } from "./in-memory-kmip-server-store";

export type TKmipServerStoreFixture = {
  kmipServerStore: TKmipServerStore;
  newOrg: () => Promise<string>;
};

export const inMemoryKmipServerStoreFixture = async (): Promise<TKmipServerStoreFixture> => ({
  kmipServerStore: new InMemoryKmipServerStore(),
  newOrg: async () => randomUUID()
});

export const describeKmipServerStoreContract = (name: string, setup: () => Promise<TKmipServerStoreFixture>) => {
  describe(`KmipServerStore contract: ${name}`, () => {
    const setupServer = async () => {
      const fixture = await setup();
      const kmipServer = KmipServer.create({
        orgId: await fixture.newOrg(),
        name: "primary",
        hostnamesOrIps: "kmip.example.com, 10.0.0.1",
        ttl: "30d",
        keyAlgorithm: "RSA_2048"
      });
      await fixture.kmipServerStore.insert(kmipServer);
      return { ...fixture, kmipServer };
    };

    describe("KmipServerStore.insert", () => {
      test("should store a server and find it by id, in its org and in the org's list", async () => {
        // Setup
        const { kmipServerStore, kmipServer } = await setupServer();
        const { id, orgId } = kmipServer;

        // Action
        const found = [
          await kmipServerStore.findById(id),
          await kmipServerStore.findInOrg({ id, orgId }),
          ...(await kmipServerStore.listByOrg(orgId))
        ];

        // Assert
        expect(found.map((row) => row?.toJSON())).toEqual(Array(3).fill(kmipServer.toJSON()));
      });

      test("should refuse a second server with the same name in the org, and allow it in another org", async () => {
        // Setup
        const { kmipServerStore, kmipServer, newOrg } = await setupServer();
        const sameName = (orgId: string) =>
          KmipServer.create({ orgId, name: kmipServer.name, hostnamesOrIps: "localhost" });
        const elsewhere = sameName(await newOrg());

        // Action
        const duplicate = await kmipServerStore.insert(sameName(kmipServer.orgId)).catch((error: unknown) => error);
        await kmipServerStore.insert(elsewhere);

        // Assert
        expect(duplicate).toBeInstanceOf(RuleViolationError);
        expect((duplicate as Error).message).toBe('A KMIP server named "primary" already exists');
        expect(await kmipServerStore.listByOrg(kmipServer.orgId)).toHaveLength(1);
        expect(await kmipServerStore.listByOrg(elsewhere.orgId)).toHaveLength(1);
      });
    });

    describe("KmipServerStore.findInOrg", () => {
      test("should not find an unknown server or a server of another org", async () => {
        // Setup
        const { kmipServerStore, kmipServer, newOrg } = await setupServer();

        // Action
        const found = await Promise.all([
          kmipServerStore.findById(randomUUID()),
          kmipServerStore.findInOrg({ id: kmipServer.id, orgId: await newOrg() })
        ]);

        // Assert
        expect(found).toEqual([null, null]);
      });
    });

    describe("KmipServerStore.updateCertificateConfig", () => {
      test("should write the given fields and keep the ones left undefined", async () => {
        // Setup
        const { kmipServerStore, kmipServer } = await setupServer();

        // Action
        const updated = await kmipServerStore.updateCertificateConfig(kmipServer.id, { hostnamesOrIps: "localhost" });

        // Assert
        const expected = { ...kmipServer.toJSON(), hostnamesOrIps: "localhost", updatedAt: expect.any(Date) as Date };
        expect(updated?.toJSON()).toEqual(expected);
        expect((await kmipServerStore.findById(kmipServer.id))?.toJSON()).toEqual(expected);
      });

      test("should clear the TTL when it is null", async () => {
        // Setup
        const { kmipServerStore, kmipServer } = await setupServer();

        // Action
        const updated = await kmipServerStore.updateCertificateConfig(kmipServer.id, { ttl: null });

        // Assert
        expect(updated?.toJSON()).toMatchObject({ ttl: null, hostnamesOrIps: "kmip.example.com, 10.0.0.1" });
      });

      test("should return null for a server that is gone", async () => {
        // Setup
        const { kmipServerStore } = await setupServer();

        // Action
        const updated = await kmipServerStore.updateCertificateConfig(randomUUID(), { ttl: "1d" });

        // Assert
        expect(updated).toBeNull();
      });
    });

    describe("KmipServerStore.bumpTokenVersion", () => {
      test("should count every one of several concurrent bumps", async () => {
        // Setup
        const { kmipServerStore, kmipServer } = await setupServer();

        // Action
        const bumped = await Promise.all(
          Array.from({ length: 5 }, () => kmipServerStore.bumpTokenVersion(kmipServer.id))
        );

        // Assert
        expect(bumped.map((row) => row?.tokenVersion).sort()).toEqual([1, 2, 3, 4, 5]);
        expect((await kmipServerStore.findById(kmipServer.id))?.toJSON()).toEqual({
          ...kmipServer.toJSON(),
          tokenVersion: 5,
          updatedAt: expect.any(Date) as Date
        });
      });

      test("should return null for a server that is gone", async () => {
        // Setup
        const { kmipServerStore } = await setupServer();

        // Action
        const bumped = await kmipServerStore.bumpTokenVersion(randomUUID());

        // Assert
        expect(bumped).toBeNull();
      });
    });

    describe("KmipServerStore.delete", () => {
      test("should remove the server and return it once", async () => {
        // Setup
        const { kmipServerStore, kmipServer } = await setupServer();

        // Action
        const deleted = await kmipServerStore.delete(kmipServer.id);

        // Assert
        expect(deleted?.toJSON()).toEqual(kmipServer.toJSON());
        expect(await kmipServerStore.findById(kmipServer.id)).toBeNull();
        expect(await kmipServerStore.delete(kmipServer.id)).toBeNull();
      });
    });
  });
};
