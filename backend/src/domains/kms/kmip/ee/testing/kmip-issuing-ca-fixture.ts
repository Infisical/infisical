import { webcrypto } from "node:crypto";

import * as x509 from "@peculiar/x509";

import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import { KmipIssuingCa } from "../models/kmip-issuing-ca";

const ECDSA_P256 = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };

const DAY_MS = 24 * 60 * 60 * 1000;

const newKeys = () => webcrypto.subtle.generateKey(ECDSA_P256, true, ["sign", "verify"]) as Promise<CryptoKeyPair>;

export type TKmipIssuingCaFixture = {
  ca: KmipIssuingCa;
  certificate: x509.X509Certificate;
  root: x509.X509Certificate;
};

// An ECDSA P-256 issuing CA under its own root, valid from yesterday for a year unless told otherwise.
export const buildKmipIssuingCa = async (
  name: string,
  {
    notBefore = new Date(Date.now() - DAY_MS),
    notAfter = new Date(Date.now() + 365 * DAY_MS)
  }: { notBefore?: Date; notAfter?: Date } = {}
): Promise<TKmipIssuingCaFixture> => {
  const rootKeys = await newKeys();
  const root = await x509.X509CertificateGenerator.createSelfSigned({
    name: `CN=${name} Root`,
    notBefore,
    notAfter,
    signingAlgorithm: ECDSA_P256,
    keys: rootKeys,
    extensions: [new x509.BasicConstraintsExtension(true, 1, true)]
  });
  const keys = await newKeys();
  const certificate = await x509.X509CertificateGenerator.create({
    subject: `CN=${name}`,
    issuer: root.subject,
    notBefore,
    notAfter,
    signingKey: rootKeys.privateKey,
    publicKey: keys.publicKey,
    signingAlgorithm: ECDSA_P256,
    extensions: [new x509.BasicConstraintsExtension(true, 0, true)]
  });
  const ca = KmipIssuingCa.create({
    keyAlgorithm: CertKeyAlgorithm.ECDSA_P256,
    certificate: Buffer.from(certificate.rawData),
    privateKey: Buffer.from(await webcrypto.subtle.exportKey("pkcs8", keys.privateKey)),
    rootCertificate: Buffer.from(root.rawData),
    chain: root.toString("pem")
  });
  return { ca, certificate, root };
};
