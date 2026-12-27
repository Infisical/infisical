import { randomBytes, randomUUID } from "node:crypto";

import { OrgKmipCa } from "../models/org-kmip-ca";
import { TOrgKmipCaStore } from "../services/dependencies";
import { InMemoryOrgKmipCaStore } from "./in-memory-org-kmip-ca-store";

export type TOrgKmipCaStoreFixture = {
  orgKmipCaStore: TOrgKmipCaStore;
  newOrg: () => Promise<string>;
};

export const inMemoryOrgKmipCaStoreFixture = async (): Promise<TOrgKmipCaStoreFixture> => ({
  orgKmipCaStore: new InMemoryOrgKmipCaStore(),
  newOrg: async () => randomUUID()
});

// A distinct value per column, so a store that swaps two columns fails the round trip.
const newCa = (orgId: string) =>
  OrgKmipCa.restore({
    id: randomUUID(),
    orgId,
    caKeyAlgorithm: "RSA_2048",
    rootCaIssuedAt: new Date("2026-01-01T00:00:00Z"),
    rootCaExpiration: new Date("2046-01-01T00:00:00Z"),
    rootCaSerialNumber: "01",
    encryptedRootCaCertificate: randomBytes(16),
    encryptedRootCaPrivateKey: randomBytes(16),
    serverIntermediateCaIssuedAt: new Date("2026-01-02T00:00:00Z"),
    serverIntermediateCaExpiration: new Date("2036-01-02T00:00:00Z"),
    serverIntermediateCaSerialNumber: "02",
    encryptedServerIntermediateCaCertificate: randomBytes(16),
    encryptedServerIntermediateCaChain: randomBytes(16),
    encryptedServerIntermediateCaPrivateKey: randomBytes(16),
    clientIntermediateCaIssuedAt: new Date("2026-01-03T00:00:00Z"),
    clientIntermediateCaExpiration: new Date("2036-01-03T00:00:00Z"),
    clientIntermediateCaSerialNumber: "03",
    encryptedClientIntermediateCaCertificate: randomBytes(16),
    encryptedClientIntermediateCaChain: randomBytes(16),
    encryptedClientIntermediateCaPrivateKey: randomBytes(16),
    createdAt: new Date("2026-01-04T00:00:00Z"),
    updatedAt: new Date("2026-01-05T00:00:00Z")
  });

export const describeOrgKmipCaStoreContract = (name: string, setup: () => Promise<TOrgKmipCaStoreFixture>) => {
  describe(`OrgKmipCaStore contract: ${name}`, () => {
    describe("OrgKmipCaStore.insert", () => {
      test("should store the org's CA set and find it by org", async () => {
        // Setup
        const { orgKmipCaStore, newOrg } = await setup();
        const ca = newCa(await newOrg());

        // Action
        await orgKmipCaStore.insert(ca);

        // Assert
        expect((await orgKmipCaStore.findByOrg(ca.orgId))?.toJSON()).toEqual(ca.toJSON());
      });

      test("should refuse a second CA set for the same org and keep the first", async () => {
        // Setup
        const { orgKmipCaStore, newOrg } = await setup();
        const first = newCa(await newOrg());
        await orgKmipCaStore.insert(first);

        // Action
        const second = orgKmipCaStore.insert(newCa(first.orgId));

        // Assert
        await expect(second).rejects.toThrow();
        expect((await orgKmipCaStore.findByOrg(first.orgId))?.toJSON()).toEqual(first.toJSON());
      });
    });

    describe("OrgKmipCaStore.findByOrg", () => {
      test("should return null for an org without a CA set", async () => {
        // Setup
        const { orgKmipCaStore, newOrg } = await setup();
        await orgKmipCaStore.insert(newCa(await newOrg()));

        // Action
        const found = await orgKmipCaStore.findByOrg(await newOrg());

        // Assert
        expect(found).toBeNull();
      });
    });
  });
};
