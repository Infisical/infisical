import { randomBytes, randomUUID } from "node:crypto";

import { KmipCertificateSerial } from "../models/kmip-certificate-serial";
import { KmipServerCertificate } from "../models/kmip-server-certificate";
import { TKmipServerCertificateStore } from "../services/dependencies";
import { InMemoryKmipServerCertificateStore } from "./in-memory-kmip-server-certificate-store";

export type TKmipServerCertificateStoreFixture = {
  kmipServerCertificateStore: TKmipServerCertificateStore;
  newOrg: () => Promise<string>;
};

export const inMemoryKmipServerCertificateStoreFixture = async (): Promise<TKmipServerCertificateStoreFixture> => ({
  kmipServerCertificateStore: new InMemoryKmipServerCertificateStore(),
  newOrg: async () => randomUUID()
});

export const describeKmipServerCertificateStoreContract = (
  name: string,
  setup: () => Promise<TKmipServerCertificateStoreFixture>
) => {
  describe(`KmipServerCertificateStore contract: ${name}`, () => {
    const setupCertificate = async () => {
      const fixture = await setup();
      const serialNumber = `00${randomBytes(19).toString("hex")}`;
      const certificate = KmipServerCertificate.restore({
        id: randomUUID(),
        orgId: await fixture.newOrg(),
        commonName: "kmip-server",
        altNames: "kmip.example.com, 10.0.0.1",
        serialNumber,
        keyAlgorithm: "RSA_2048",
        issuedAt: new Date("2026-01-01T00:00:00Z"),
        expiration: new Date("2027-01-01T00:00:00Z"),
        encryptedCertificate: randomBytes(16),
        encryptedChain: randomBytes(16)
      });
      await fixture.kmipServerCertificateStore.insert(certificate);
      return { ...fixture, certificate, orgId: certificate.toJSON().orgId, serialNumber };
    };

    test("should store a certificate and find it in its org by its serial in either form", async () => {
      // Setup
      const { kmipServerCertificateStore, certificate, orgId, serialNumber } = await setupCertificate();
      const presented = [serialNumber.slice(2), BigInt(`0x${serialNumber}`).toString(10)];

      // Action
      const found = await Promise.all(
        presented.map((serial) =>
          kmipServerCertificateStore.findInOrgBySerial({ orgId, serial: KmipCertificateSerial.fromPresented(serial) })
        )
      );

      // Assert
      expect(found.map((row) => row?.toJSON())).toEqual([certificate.toJSON(), certificate.toJSON()]);
    });

    test("should not find another org's certificate, an unknown serial or one that is not a number", async () => {
      // Setup
      const { kmipServerCertificateStore, newOrg, orgId, serialNumber } = await setupCertificate();
      const find = (inOrg: string, serial: string) =>
        kmipServerCertificateStore.findInOrgBySerial({
          orgId: inOrg,
          serial: KmipCertificateSerial.fromPresented(serial)
        });

      // Action
      const found = await Promise.all([
        find(await newOrg(), serialNumber),
        find(orgId, randomBytes(20).toString("hex")),
        find(orgId, "not-a-serial")
      ]);

      // Assert
      expect(found).toEqual([null, null, null]);
    });
  });
};
