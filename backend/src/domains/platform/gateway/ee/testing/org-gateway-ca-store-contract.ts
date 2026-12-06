import { randomUUID } from "node:crypto";

import { OrgGatewayCa } from "../models/org-gateway-ca";
import { TOrgGatewayCaStore } from "../services/dependencies";
import { InMemoryOrgGatewayCaStore } from "./in-memory-org-gateway-ca-store";

export type TOrgGatewayCaStoreFixture = {
  orgGatewayCaStore: TOrgGatewayCaStore;
  newOrg: () => Promise<string>;
};

export const inMemoryOrgGatewayCaStoreFixture = async (): Promise<TOrgGatewayCaStoreFixture> => ({
  orgGatewayCaStore: new InMemoryOrgGatewayCaStore(),
  newOrg: async () => randomUUID()
});

const newCa = (orgId: string) =>
  OrgGatewayCa.create({
    orgId,
    encryptedRootGatewayCaPrivateKey: Buffer.from("root-key"),
    encryptedRootGatewayCaCertificate: Buffer.from("root-cert"),
    encryptedGatewayServerCaPrivateKey: Buffer.from("server-key"),
    encryptedGatewayServerCaCertificate: Buffer.from("server-cert"),
    encryptedGatewayServerCaCertificateChain: Buffer.from("server-chain"),
    encryptedGatewayClientCaPrivateKey: Buffer.from("client-key"),
    encryptedGatewayClientCaCertificate: Buffer.from("client-cert"),
    encryptedGatewayClientCaCertificateChain: Buffer.from("client-chain")
  });

export const describeOrgGatewayCaStoreContract = (name: string, setup: () => Promise<TOrgGatewayCaStoreFixture>) => {
  describe(`OrgGatewayCaStore contract: ${name}`, () => {
    describe("OrgGatewayCaStore.insert", () => {
      test("should store the org's CA and find it by org", async () => {
        // Setup
        const { orgGatewayCaStore, newOrg } = await setup();
        const ca = newCa(await newOrg());

        // Action
        await orgGatewayCaStore.insert(ca);

        // Assert
        expect((await orgGatewayCaStore.findByOrg(ca.orgId))?.toJSON()).toEqual(ca.toJSON());
      });

      test("should refuse a second CA for the same org", async () => {
        // Setup
        const { orgGatewayCaStore, newOrg } = await setup();
        const orgId = await newOrg();
        const ca = newCa(orgId);
        await orgGatewayCaStore.insert(ca);

        // Action
        const second = orgGatewayCaStore.insert(newCa(orgId));

        // Assert
        await expect(second).rejects.toThrow();
        expect((await orgGatewayCaStore.findByOrg(orgId))?.id).toBe(ca.id);
      });
    });

    describe("OrgGatewayCaStore.findByOrg", () => {
      test("should return null for an org without a CA or a malformed id", async () => {
        // Setup
        const { orgGatewayCaStore, newOrg } = await setup();
        await orgGatewayCaStore.insert(newCa(await newOrg()));

        // Action
        const found = await Promise.all([
          orgGatewayCaStore.findByOrg(await newOrg()),
          orgGatewayCaStore.findByOrg("x")
        ]);

        // Assert
        expect(found).toEqual([null, null]);
      });
    });
  });
};
