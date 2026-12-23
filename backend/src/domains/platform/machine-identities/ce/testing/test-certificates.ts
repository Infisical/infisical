import * as x509 from "@peculiar/x509";
import { GeneralName, GeneralSubtree, NameConstraints } from "pkijs";

const KEY_ALGORITHM: EcKeyGenParams = { name: "ECDSA", namedCurve: "P-256" };
const SIGNING_ALGORITHM: EcdsaParams = { name: "ECDSA", hash: "SHA-256" };

export const CLIENT_AUTH_EKU = "1.3.6.1.5.5.7.3.2";
export const SERVER_AUTH_EKU = "1.3.6.1.5.5.7.3.1";

// PEM markers around something that is not a certificate: the chain splitter accepts it and Node's OpenSSL-backed
// parser is what rejects it.
export const UNDECODABLE_PEM = "-----BEGIN CERTIFICATE-----\nZm9vYmFy\n-----END CERTIFICATE-----\n";

export type TTestCertificate = { cert: x509.X509Certificate; keys: CryptoKeyPair };

let serial = 0x1000;
const nextSerial = () => {
  serial += 1;
  return serial.toString(16);
};

const validity = () => ({
  notBefore: new Date(Date.now() - 60 * 60 * 1000),
  notAfter: new Date(Date.now() + 60 * 60 * 1000)
});

export const generateKeys = () => globalThis.crypto.subtle.generateKey(KEY_ALGORITHM, true, ["sign", "verify"]);

export const ekuExtension = (usages: string[]) => new x509.ExtendedKeyUsageExtension(usages, true);

const nameConstraint = (type: 2 | 6, permitted: string[]) =>
  new x509.Extension(
    "2.5.29.30",
    true,
    new NameConstraints({
      permittedSubtrees: permitted.map((value) => new GeneralSubtree({ base: new GeneralName({ type, value }) }))
    })
      .toSchema()
      .toBER(false)
  );

export const permittedDnsConstraint = (permitted: string[]) => nameConstraint(2, permitted);

export const permittedUriConstraint = (permitted: string[]) => nameConstraint(6, permitted);

export const makeRoot = async (name: string, extraExtensions: x509.Extension[] = []): Promise<TTestCertificate> => {
  const keys = await generateKeys();
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: nextSerial(),
    name: `CN=${name}`,
    ...validity(),
    keys,
    signingAlgorithm: SIGNING_ALGORITHM,
    extensions: [new x509.BasicConstraintsExtension(true, undefined, true), ...extraExtensions]
  });
  return { cert, keys };
};

export const makeIntermediate = async (
  name: string,
  issuer: TTestCertificate,
  opts?: { pathLength?: number; extraExtensions?: x509.Extension[]; keys?: CryptoKeyPair }
): Promise<TTestCertificate> => {
  const keys = opts?.keys ?? (await generateKeys());
  const cert = await x509.X509CertificateGenerator.create({
    serialNumber: nextSerial(),
    subject: `CN=${name}`,
    issuer: issuer.cert.subject,
    ...validity(),
    signingKey: issuer.keys.privateKey,
    publicKey: keys.publicKey,
    signingAlgorithm: SIGNING_ALGORITHM,
    extensions: [new x509.BasicConstraintsExtension(true, opts?.pathLength, true), ...(opts?.extraExtensions ?? [])]
  });
  return { cert, keys };
};

export const makeLeaf = async (
  name: string,
  issuer: TTestCertificate,
  opts?: { usages?: string[]; dnsName?: string; uri?: string }
): Promise<TTestCertificate> => {
  const keys = await generateKeys();
  const cert = await x509.X509CertificateGenerator.create({
    serialNumber: nextSerial(),
    subject: `CN=${name}`,
    issuer: issuer.cert.subject,
    ...validity(),
    signingKey: issuer.keys.privateKey,
    publicKey: keys.publicKey,
    signingAlgorithm: SIGNING_ALGORITHM,
    extensions: [
      new x509.BasicConstraintsExtension(false),
      ...(opts?.usages ? [ekuExtension(opts.usages)] : []),
      ...(opts?.dnsName ? [new x509.SubjectAlternativeNameExtension([{ type: "dns", value: opts.dnsName }])] : []),
      ...(opts?.uri ? [new x509.SubjectAlternativeNameExtension([{ type: "url", value: opts.uri }])] : [])
    ]
  });
  return { cert, keys };
};

export const toPem = (cert: x509.X509Certificate) => cert.toString("pem");

// The header a TLS-terminating proxy forwards: the URL-encoded PEM chain, leaf first.
export const clientCertificateHeader = (chain: x509.X509Certificate[]) => encodeURIComponent(chain.map(toPem).join(""));
