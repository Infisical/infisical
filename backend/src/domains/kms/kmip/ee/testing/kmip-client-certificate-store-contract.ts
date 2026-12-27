import { randomBytes, randomUUID } from "node:crypto";

import { KmipCertificateSerial } from "../models/kmip-certificate-serial";
import { KmipClient } from "../models/kmip-client";
import { KmipClientCertificate } from "../models/kmip-client-certificate";
import { TKmipClientCertificateStore, TKmipClientStore } from "../services/dependencies";
import { InMemoryKmipClientCertificateStore } from "./in-memory-kmip-client-certificate-store";
import { InMemoryKmipClientStore } from "./in-memory-kmip-client-store";

export type TKmipClientCertificateStoreFixture = {
  kmipClientStore: TKmipClientStore;
  kmipClientCertificateStore: TKmipClientCertificateStore;
  newProject: () => Promise<string>;
};

export const inMemoryKmipClientCertificateStoreFixture = async (): Promise<TKmipClientCertificateStoreFixture> => {
  const kmipClientStore = new InMemoryKmipClientStore();
  return {
    kmipClientStore,
    kmipClientCertificateStore: new InMemoryKmipClientCertificateStore(kmipClientStore),
    newProject: async () => randomUUID()
  };
};

export const describeKmipClientCertificateStoreContract = (
  name: string,
  setup: () => Promise<TKmipClientCertificateStoreFixture>
) => {
  describe(`KmipClientCertificateStore contract: ${name}`, () => {
    const setupClient = async () => {
      const fixture = await setup();
      const kmipClient = KmipClient.create({
        projectId: await fixture.newProject(),
        name: "vcenter",
        permissions: []
      });
      await fixture.kmipClientStore.insert(kmipClient);
      return { ...fixture, kmipClient };
    };

    const newCertificate = (kmipClientId: string, serialNumber: string) =>
      KmipClientCertificate.create({
        kmipClientId,
        serialNumber,
        keyAlgorithm: "RSA_2048",
        issuedAt: new Date("2026-01-01T00:00:00Z"),
        expiration: new Date("2027-01-01T00:00:00Z")
      });

    test("should store a certificate and find it by its serial in either form a server presents", async () => {
      // Setup
      const { kmipClientCertificateStore, kmipClient } = await setupClient();
      const serialNumber = `00${randomBytes(19).toString("hex")}`;
      const certificate = newCertificate(kmipClient.id, serialNumber);

      // Action
      await kmipClientCertificateStore.insert(certificate);

      // Assert
      const presented = [serialNumber, BigInt(`0x${serialNumber}`).toString(10)];
      const found = await Promise.all(
        presented.map((serial) => kmipClientCertificateStore.findBySerial(KmipCertificateSerial.fromPresented(serial)))
      );
      expect(found.map((row) => row?.toJSON())).toEqual([certificate.toJSON(), certificate.toJSON()]);
    });

    test("should not find an unknown serial or one that is not a number", async () => {
      // Setup
      const { kmipClientCertificateStore, kmipClient } = await setupClient();
      await kmipClientCertificateStore.insert(newCertificate(kmipClient.id, randomBytes(20).toString("hex")));

      // Action
      const found = await Promise.all(
        [randomBytes(20).toString("hex"), "not-a-serial"].map((serial) =>
          kmipClientCertificateStore.findBySerial(KmipCertificateSerial.fromPresented(serial))
        )
      );

      // Assert
      expect(found).toEqual([null, null]);
    });

    test("should lose its certificates when the client is deleted, and keep another client's", async () => {
      // Setup
      const { kmipClientStore, kmipClientCertificateStore, kmipClient } = await setupClient();
      const other = KmipClient.create({ projectId: kmipClient.projectId, name: "other", permissions: [] });
      await kmipClientStore.insert(other);
      const [goneSerial, keptSerial] = [randomBytes(20).toString("hex"), randomBytes(20).toString("hex")];
      await kmipClientCertificateStore.insert(newCertificate(kmipClient.id, goneSerial));
      await kmipClientCertificateStore.insert(newCertificate(other.id, keptSerial));

      // Action
      await kmipClientStore.delete(kmipClient.id);

      // Assert
      const find = (serial: string) =>
        kmipClientCertificateStore.findBySerial(KmipCertificateSerial.fromPresented(serial));
      expect(await find(goneSerial)).toBeNull();
      expect((await find(keptSerial))?.belongsTo(other.id)).toBe(true);
    });

    test("should refuse a certificate for a client that does not exist", async () => {
      // Setup
      const { kmipClientCertificateStore } = await setupClient();

      // Action
      const result = kmipClientCertificateStore.insert(newCertificate(randomUUID(), "01"));

      // Assert
      await expect(result).rejects.toThrow();
    });
  });
};
