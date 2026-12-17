import { randomUUID } from "node:crypto";

import { EntityNotFoundError, StateConflictError } from "@app/domains/lib/errors";

import { Identity } from "../models/identity";
import { TIdentityStore } from "../services/dependencies";
import { InMemoryIdentityStore } from "./in-memory-identity-store";

export type TIdentityStoreFixture = {
  identityStore: TIdentityStore;
  // An identity row needs an org to point at.
  newOrgId: () => Promise<string>;
};

export const inMemoryIdentityStoreFixture = async (): Promise<TIdentityStoreFixture> => {
  const identityStore = new InMemoryIdentityStore();
  return {
    identityStore,
    newOrgId: async () => randomUUID()
  };
};

const at = (iso: string) => new Date(iso);

export const describeIdentityStoreContract = (name: string, setup: () => Promise<TIdentityStoreFixture>) => {
  describe(`IdentityStore contract: ${name}`, () => {
    test("should insert an identity and find it by id", async () => {
      // Setup
      const { identityStore, newOrgId } = await setup();
      const identity = Identity.create({ name: "deployer", orgId: await newOrgId(), hasDeleteProtection: true });

      // Action
      await identityStore.insert(identity);
      const found = await identityStore.findById(identity.id);

      // Assert
      expect(found?.toJSON()).toEqual({
        ...identity.toJSON(),
        version: expect.any(String) as string,
        createdAt: expect.any(Date) as Date,
        updatedAt: expect.any(Date) as Date
      });
    });

    test("should find nothing for an unknown or malformed id", async () => {
      // Setup
      const { identityStore } = await setup();

      // Action
      const found = await Promise.all([identityStore.findById(randomUUID()), identityStore.findById("not-a-uuid")]);

      // Assert
      expect(found).toEqual([null, null]);
    });

    test("should find the identities of the ids that exist, once each", async () => {
      // Setup
      const { identityStore, newOrgId } = await setup();
      const orgId = await newOrgId();
      const first = Identity.create({ name: "first", orgId });
      const second = Identity.create({ name: "second", orgId, projectId: null });
      await identityStore.insert(first);
      await identityStore.insert(second);

      // Action
      const found = await identityStore.findByIds([first.id, second.id, first.id, randomUUID(), "not-a-uuid"]);

      // Assert
      expect(found.map((identity) => identity.toJSON().name).sort()).toEqual(["first", "second"]);
      expect(found.find((identity) => identity.id === first.id)?.toJSON()).toEqual({
        ...first.toJSON(),
        version: expect.any(String) as string,
        createdAt: expect.any(Date) as Date,
        updatedAt: expect.any(Date) as Date
      });
    });

    test("should find nothing for no ids", async () => {
      // Setup
      const { identityStore } = await setup();

      // Action
      const found = await identityStore.findByIds([]);

      // Assert
      expect(found).toEqual([]);
    });

    test("should search names case-insensitively across orgs, ordered by name and paged", async () => {
      // Setup
      const { identityStore, newOrgId } = await setup();
      const term = `search-${randomUUID().slice(0, 8)}`;
      await identityStore.insert(Identity.create({ name: `${term}-b`, orgId: await newOrgId() }));
      await identityStore.insert(Identity.create({ name: `${term}-a`, orgId: await newOrgId() }));
      await identityStore.insert(Identity.create({ name: `${term}-c`, orgId: await newOrgId() }));
      await identityStore.insert(Identity.create({ name: "unrelated", orgId: await newOrgId() }));

      // Action
      const firstPage = await identityStore.searchByName({ searchTerm: term.toUpperCase(), limit: 2, offset: 0 });
      const secondPage = await identityStore.searchByName({ searchTerm: term, limit: 2, offset: 2 });

      // Assert
      expect(firstPage.identities.map((identity) => identity.name)).toEqual([`${term}-a`, `${term}-b`]);
      expect(firstPage.total).toBe(3);
      expect(secondPage.identities.map((identity) => identity.name)).toEqual([`${term}-c`]);
      expect(secondPage.total).toBe(3);
    });

    test("should match a LIKE wildcard in the search term literally", async () => {
      // Setup
      const { identityStore, newOrgId } = await setup();
      const term = `wildcard-${randomUUID().slice(0, 8)}`;
      await identityStore.insert(Identity.create({ name: `${term}-x`, orgId: await newOrgId() }));

      // Action
      const found = await identityStore.searchByName({ searchTerm: `${term}%x`, limit: 10, offset: 0 });

      // Assert
      expect(found).toEqual({ identities: [], total: 0 });
    });

    test("should write the name and delete protection and move updatedAt", async () => {
      // Setup
      const { identityStore, newOrgId } = await setup();
      const created = Identity.create({ name: "before", orgId: await newOrgId() }, at("2026-01-01T00:00:00Z"));
      await identityStore.insert(created);
      const identity = (await identityStore.findById(created.id)) as Identity;
      identity.rename("after", at("2026-02-01T00:00:00Z"));
      identity.enableDeleteProtection(at("2026-02-01T00:00:00Z"));

      // Action
      await identityStore.update(identity);

      // Assert
      const found = await identityStore.findById(identity.id);
      expect(found?.name).toBe("after");
      expect(found?.hasDeleteProtection).toBe(true);
      expect(found?.updatedAt.getTime()).toBeGreaterThan(at("2026-01-01T00:00:00Z").getTime());
    });

    test("should save the disabled flag and answer it for the token check", async () => {
      // Setup
      const { identityStore, newOrgId } = await setup();
      const created = Identity.create({ name: "pausable", orgId: await newOrgId() });
      await identityStore.insert(created);
      const before = await identityStore.isDisabled(created.id);
      const identity = (await identityStore.findById(created.id)) as Identity;
      identity.disable();

      // Action
      await identityStore.update(identity);

      // Assert
      const found = await identityStore.findById(created.id);
      expect(found?.isDisabled).toBe(true);
      expect([before, await identityStore.isDisabled(created.id)]).toEqual([false, true]);
    });

    test("should answer an unknown identity as not disabled", async () => {
      // Setup
      const { identityStore } = await setup();

      // Action
      const results = await Promise.all([
        identityStore.isDisabled(randomUUID()),
        identityStore.isDisabled("not-a-uuid")
      ]);

      // Assert
      expect(results).toEqual([false, false]);
    });

    test("should refuse a save over a version another save moved past, and keep that save", async () => {
      // Setup
      const { identityStore, newOrgId } = await setup();
      const identity = Identity.create({ name: "before", orgId: await newOrgId() });
      await identityStore.insert(identity);
      const first = (await identityStore.findById(identity.id)) as Identity;
      const second = (await identityStore.findById(identity.id)) as Identity;
      first.rename("first");
      await identityStore.update(first);
      second.enableDeleteProtection();

      // Action
      const result = identityStore.update(second);

      // Assert
      await expect(result).rejects.toBeInstanceOf(StateConflictError);
      const found = await identityStore.findById(identity.id);
      expect(found?.name).toBe("first");
      expect(found?.hasDeleteProtection).toBe(false);
    });

    test("should refuse a save over an identity another request deleted", async () => {
      // Setup
      const { identityStore, newOrgId } = await setup();
      const created = Identity.create({ name: "gone", orgId: await newOrgId() });
      await identityStore.insert(created);
      const identity = (await identityStore.findById(created.id)) as Identity;
      await identityStore.deleteById(created.id);
      identity.rename("renamed");

      // Action
      const result = identityStore.update(identity);

      // Assert
      await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
      expect(await identityStore.findById(identity.id)).toBeNull();
    });

    test("should delete an identity once", async () => {
      // Setup
      const { identityStore, newOrgId } = await setup();
      const identity = Identity.create({ name: "doomed", orgId: await newOrgId() });
      await identityStore.insert(identity);

      // Action
      const first = await identityStore.deleteById(identity.id);
      const second = await identityStore.deleteById(identity.id);

      // Assert
      expect([first, second]).toEqual([true, false]);
      expect(await identityStore.findById(identity.id)).toBeNull();
    });
  });
};
