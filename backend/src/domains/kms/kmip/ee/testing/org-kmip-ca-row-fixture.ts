import { randomBytes, randomUUID, webcrypto } from "node:crypto";

import * as x509 from "@peculiar/x509";

import { TOrgKmipCaRecord } from "../models/org-kmip-ca";

const RSA_2048 = {
  name: "RSASSA-PKCS1-v1_5",
  hash: "SHA-256",
  publicExponent: new Uint8Array([1, 0, 1]),
  modulusLength: 2048
};

const newSerial = () => `01${randomBytes(19).toString("hex")}`;

const yearsFromNow = (years: number) => new Date(new Date().setFullYear(new Date().getFullYear() + years));

const newKeys = () => webcrypto.subtle.generateKey(RSA_2048, true, ["sign", "verify"]) as Promise<CryptoKeyPair>;

const pkcs8 = async (key: CryptoKey) => Buffer.from(await webcrypto.subtle.exportKey("pkcs8", key));

// A kmip_org_configs row as every release has written it, built column by column without the model or the service, so
// a change to how they encode or decode it fails a test.
export const buildOrgKmipCaRow = async (
  orgId: string,
  encrypt: (plainText: Buffer) => Buffer
): Promise<TOrgKmipCaRecord> => {
  const rootKeys = await newKeys();
  const root = await x509.X509CertificateGenerator.createSelfSigned({
    name: `CN=KMIP Root CA,OU=${orgId}`,
    serialNumber: newSerial(),
    notBefore: new Date(),
    notAfter: yearsFromNow(20),
    signingAlgorithm: RSA_2048,
    keys: rootKeys,
    extensions: [
      // eslint-disable-next-line no-bitwise
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true),
      new x509.BasicConstraintsExtension(true, 1, true),
      await x509.SubjectKeyIdentifierExtension.create(rootKeys.publicKey)
    ]
  });

  const newIntermediate = async (name: string) => {
    const keys = await newKeys();
    const certificate = await x509.X509CertificateGenerator.create({
      serialNumber: newSerial(),
      subject: `CN=${name},OU=${orgId}`,
      issuer: root.subject,
      notBefore: new Date(),
      notAfter: yearsFromNow(10),
      signingKey: rootKeys.privateKey,
      publicKey: keys.publicKey,
      signingAlgorithm: RSA_2048,
      extensions: [
        new x509.KeyUsagesExtension(
          // eslint-disable-next-line no-bitwise
          x509.KeyUsageFlags.keyCertSign |
            x509.KeyUsageFlags.cRLSign |
            x509.KeyUsageFlags.digitalSignature |
            x509.KeyUsageFlags.keyEncipherment,
          true
        ),
        new x509.BasicConstraintsExtension(true, 0, true),
        await x509.AuthorityKeyIdentifierExtension.create(root, false),
        await x509.SubjectKeyIdentifierExtension.create(keys.publicKey)
      ]
    });
    return { certificate, keys };
  };
  const server = await newIntermediate("KMIP Server Intermediate CA");
  const client = await newIntermediate("KMIP Client Intermediate CA");
  const now = new Date();

  return {
    id: randomUUID(),
    orgId,
    caKeyAlgorithm: "RSA_2048",
    rootCaIssuedAt: root.notBefore,
    rootCaExpiration: root.notAfter,
    rootCaSerialNumber: root.serialNumber,
    encryptedRootCaCertificate: encrypt(Buffer.from(root.rawData)),
    encryptedRootCaPrivateKey: encrypt(await pkcs8(rootKeys.privateKey)),
    serverIntermediateCaIssuedAt: server.certificate.notBefore,
    serverIntermediateCaExpiration: server.certificate.notAfter,
    serverIntermediateCaSerialNumber: server.certificate.serialNumber,
    encryptedServerIntermediateCaCertificate: encrypt(Buffer.from(server.certificate.rawData)),
    encryptedServerIntermediateCaChain: encrypt(Buffer.from(root.toString("pem"))),
    encryptedServerIntermediateCaPrivateKey: encrypt(await pkcs8(server.keys.privateKey)),
    clientIntermediateCaIssuedAt: client.certificate.notBefore,
    clientIntermediateCaExpiration: client.certificate.notAfter,
    clientIntermediateCaSerialNumber: client.certificate.serialNumber,
    encryptedClientIntermediateCaCertificate: encrypt(Buffer.from(client.certificate.rawData)),
    encryptedClientIntermediateCaChain: encrypt(Buffer.from(root.toString("pem"))),
    encryptedClientIntermediateCaPrivateKey: encrypt(await pkcs8(client.keys.privateKey)),
    createdAt: now,
    updatedAt: now
  };
};
