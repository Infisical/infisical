import { webcrypto } from "node:crypto";

import * as x509 from "@peculiar/x509";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { crypto as appCrypto } from "@app/lib/crypto/cryptography";

import { createSerialNumber } from "./x509-fns";

const EC_SIGNING_ALGORITHM = { name: "ECDSA", hash: "SHA-256" } as Algorithm;
const EC_KEY_PARAMS = { name: "ECDSA", namedCurve: "P-256" };

const generateCaKeys = () =>
  webcrypto.subtle.generateKey(EC_KEY_PARAMS, true, ["sign", "verify"]) as Promise<CryptoKeyPair>;

describe("createSerialNumber", () => {
  beforeAll(() => {
    x509.cryptoProvider.set(webcrypto as unknown as Crypto);
  });

  it.each([0x00, 0x80])(
    "should match the serial encoded in the certificate when the first random byte is %i",
    async (firstByte) => {
      const random = Buffer.alloc(20, 0x3a);
      random[0] = firstByte;
      const randomBytesSpy = vi.spyOn(appCrypto, "randomBytes").mockReturnValueOnce(random as never);

      const serialNumber = createSerialNumber();
      const keys = await generateCaKeys();
      const cert = await x509.X509CertificateGenerator.createSelfSigned({
        serialNumber,
        name: "CN=serial",
        notBefore: new Date(),
        notAfter: new Date(Date.now() + 60_000),
        signingAlgorithm: EC_SIGNING_ALGORITHM,
        keys
      });

      expect(serialNumber).toHaveLength(40);
      expect(cert.serialNumber).toBe(serialNumber);
      randomBytesSpy.mockRestore();
    }
  );
});
