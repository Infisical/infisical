import crypto from "node:crypto";

import * as x509 from "@peculiar/x509";
import * as asn1js from "asn1js";
import { Certificate } from "pkijs";

export type TScepTestIdentity = { certificate: Certificate; privateKey: crypto.KeyObject; publicKey: crypto.KeyObject };

export const createScepTestIdentity = async (commonName: string): Promise<TScepTestIdentity> => {
  const keys = await globalThis.crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  );
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: crypto.randomBytes(8).toString("hex"),
    name: `CN=${commonName}`,
    notBefore: new Date(),
    notAfter: new Date(Date.now() + 24 * 60 * 60 * 1000),
    signingAlgorithm: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    keys
  });
  const privateKeyDer = Buffer.from(await globalThis.crypto.subtle.exportKey("pkcs8", keys.privateKey));

  return {
    certificate: new Certificate({ schema: asn1js.fromBER(cert.rawData).result }),
    privateKey: crypto.createPrivateKey({ key: privateKeyDer, format: "der", type: "pkcs8" }),
    publicKey: crypto.createPublicKey({ key: Buffer.from(cert.publicKey.rawData), format: "der", type: "spki" })
  };
};
