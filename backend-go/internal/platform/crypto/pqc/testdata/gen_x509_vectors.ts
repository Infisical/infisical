// Regenerates x509-vectors.json: certificates and certificate requests built
// by the TypeScript backend (@peculiar/x509 over the PQC crypto provider),
// which the Go tests must verify and chain the same way. Needs the PQC
// OpenSSL binary (PQC_OPENSSL_BIN_PATH / PQC_OPENSSL_LIB_PATH).
//   cp gen_x509_vectors.ts ../../../../../../backend/src/gen_x509_vectors.tmp.ts
//   (cd ../../../../../../backend && npx tsx src/gen_x509_vectors.tmp.ts "$OLDPWD/x509-vectors.json"; rm src/gen_x509_vectors.tmp.ts)
// Every key is a throwaway test fixture and no private key is written out.
/* eslint-disable no-bitwise */
import { writeFileSync } from "node:fs";

import * as x509 from "@peculiar/x509";

import { getPqcCrypto, initializePqcSupport } from "@app/lib/crypto/pqc";

const b64 = (data: ArrayBuffer) => Buffer.from(data).toString("base64");
const caExtensions = (pathLength?: number) => [
  new x509.BasicConstraintsExtension(true, pathLength, true),
  new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true)
];
const notBefore = new Date("2026-01-01T00:00:00Z");
const notAfter = new Date("2046-01-01T00:00:00Z");

const main = async () => {
  await initializePqcSupport();
  const pqcCrypto = getPqcCrypto();
  const generate = async (algorithm: Algorithm & Record<string, unknown>) =>
    (await pqcCrypto.subtle.generateKey(algorithm, true, ["sign", "verify"])) as CryptoKeyPair;

  const rsa = {
    name: "RSASSA-PKCS1-v1_5",
    hash: "SHA-256",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1])
  };
  const ecdsa = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
  const requesters: Record<string, Algorithm & Record<string, unknown>> = {
    "ML-DSA-65": { name: "ML-DSA-65" },
    "SLH-DSA-SHA2-128f": { name: "SLH-DSA-SHA2-128f" },
    "MLDSA65-ECDSA-P256-SHA512": { name: "MLDSA65-ECDSA-P256-SHA512" },
    "RSA-2048": rsa,
    "ECDSA-P256": ecdsa
  };

  const chains = [];
  for (const rootAlgorithm of [{ name: "ML-DSA-87" }, { name: "MLDSA87-ECDSA-P384-SHA512" }, ecdsa]) {
    const rootKeys = await generate(rootAlgorithm);
    const root = await x509.X509CertificateGenerator.createSelfSigned({
      name: `CN=${rootAlgorithm.name} Root CA, O=Test`,
      serialNumber: "01",
      notBefore,
      notAfter,
      signingAlgorithm: rootAlgorithm,
      keys: rootKeys,
      extensions: [...caExtensions(), await x509.SubjectKeyIdentifierExtension.create(rootKeys.publicKey)]
    });

    const issued = [];
    for (const [requester, algorithm] of Object.entries(requesters)) {
      const keys = await generate(algorithm);
      const request = await x509.Pkcs10CertificateRequestGenerator.create({
        name: `CN=${requester} Intermediate CA`,
        keys,
        signingAlgorithm: algorithm,
        extensions: caExtensions(0)
      });
      const certificate = await x509.X509CertificateGenerator.create({
        serialNumber: "02",
        subject: request.subject,
        issuer: root.subject,
        notBefore,
        notAfter,
        signingKey: rootKeys.privateKey,
        publicKey: request.publicKey,
        signingAlgorithm: rootAlgorithm,
        extensions: [
          ...caExtensions(0),
          await x509.AuthorityKeyIdentifierExtension.create(root, false),
          await x509.SubjectKeyIdentifierExtension.create(request.publicKey)
        ]
      });
      const chain = await new x509.X509ChainBuilder({ certificates: [root] }).build(certificate);
      issued.push({
        requester,
        request: b64(request.rawData),
        requestVerifies: await request.verify(),
        certificate: b64(certificate.rawData),
        chainLength: chain.length
      });
    }
    chains.push({ rootAlgorithm: rootAlgorithm.name, root: b64(root.rawData), issued });
  }

  writeFileSync(process.argv[2], `${JSON.stringify({ chains }, null, 1)}\n`);
};

void main().then(() => process.exit(0));
