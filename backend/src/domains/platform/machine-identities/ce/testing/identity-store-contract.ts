import { randomUUID } from "node:crypto";

import { IdentityAuthMethod } from "@app/db/schemas";
import { extractIPDetails } from "@app/lib/ip";

import { TTrustedIp } from "../models/access-token-policy";
import { Identity } from "../models/identity";
import { TIdentityStore } from "../services/dependencies";
import { InMemoryIdentityStore } from "./in-memory-identity-store";

export type TIdentityStoreFixture = {
  identityStore: TIdentityStore;
  // An identity row needs an org to point at.
  newOrgId: () => Promise<string>;
  // Gives the identity a GCP Auth row with these trusted IPs: a method whose own store does not read them yet.
  attachGcpAuth: (identityId: string, trustedIps: TTrustedIp[]) => Promise<void>;
};

export const inMemoryIdentityStoreFixture = async (): Promise<TIdentityStoreFixture> => {
  const identityStore = new InMemoryIdentityStore();
  return {
    identityStore,
    newOrgId: async () => randomUUID(),
    attachGcpAuth: async (identityId, trustedIps) =>
      identityStore.attachAuthMethod(identityId, IdentityAuthMethod.GCP_AUTH, trustedIps)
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

    test("should write the name and delete protection and move updatedAt", async () => {
      // Setup
      const { identityStore, newOrgId } = await setup();
      const identity = Identity.create({ name: "before", orgId: await newOrgId() }, at("2026-01-01T00:00:00Z"));
      await identityStore.insert(identity);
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

    test("should read the trusted IPs of the method's row and null for a method the identity lacks", async () => {
      // Setup
      const { identityStore, newOrgId, attachGcpAuth } = await setup();
      const identity = Identity.create({ name: "ips", orgId: await newOrgId() });
      await identityStore.insert(identity);
      const trustedIps = [extractIPDetails("10.0.0.0/8"), extractIPDetails("192.168.1.1")];
      await attachGcpAuth(identity.id, trustedIps);

      // Action
      const found = await Promise.all([
        identityStore.findTrustedIpsByAuthMethod(identity.id, IdentityAuthMethod.GCP_AUTH),
        identityStore.findTrustedIpsByAuthMethod(identity.id, IdentityAuthMethod.KUBERNETES_AUTH)
      ]);

      // Assert
      expect(found).toEqual([trustedIps, null]);
    });
  });
};
