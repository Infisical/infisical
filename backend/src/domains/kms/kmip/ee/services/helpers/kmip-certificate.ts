import * as x509 from "@peculiar/x509";

import { RuleViolationError } from "@app/domains/lib/errors";
import { createDistinguishedName, extractDnParts } from "@app/lib/certificates/distinguished-name";
import { createSerialNumber, keyAlgorithmToAlgCfg } from "@app/lib/certificates/x509-fns";
import { crypto } from "@app/lib/crypto";
import { ms } from "@app/lib/ms";
import { CertExtendedKeyUsage, CertKeyAlgorithm, CertKeyUsage } from "@app/services/certificate/certificate-types";

import { KmipIssuingCa, TKmipCertificateValidity } from "../../models/kmip-issuing-ca";
import { KmipKeyAlgorithm } from "../../models/kmip-key-algorithm";
import { KmipServerAltNames } from "../../models/kmip-server-alt-names";
import { KmipServerCertificate } from "../../models/kmip-server-certificate";
import { KmipServerCertificateTtl } from "../../models/kmip-server-certificate-ttl";

type TIssuedCertificate = {
  serialNumber: string;
  keyAlgorithm: CertKeyAlgorithm;
  issuedAt: Date;
  expiration: Date;
  certificate: x509.X509Certificate;
  // PEM.
  certificateChain: string;
};

// privateKey (PEM) is set only when Infisical generated the key pair.
export type TIssuedKmipClientCertificate = TIssuedCertificate & { privateKey?: string };

export type TIssuedKmipServerCertificate = TIssuedCertificate & {
  commonName: string;
  privateKey: string;
  // PEM. What the server verifies its clients against.
  clientCertificateChain: string;
};

type TLeaf = {
  subject: string | x509.Name;
  publicKey: x509.PublicKeyType;
  signingAlgorithm: ReturnType<typeof keyAlgorithmToAlgCfg>;
};

const SERVER_KEY_USAGES =
  // eslint-disable-next-line no-bitwise
  x509.KeyUsageFlags[CertKeyUsage.DIGITAL_SIGNATURE] | x509.KeyUsageFlags[CertKeyUsage.KEY_ENCIPHERMENT];

// eslint-disable-next-line no-bitwise
const CLIENT_KEY_USAGES = SERVER_KEY_USAGES | x509.KeyUsageFlags[CertKeyUsage.KEY_AGREEMENT];

const generateLeafKeys = async (keyAlgorithm: CertKeyAlgorithm) => {
  const signingAlgorithm = keyAlgorithmToAlgCfg(keyAlgorithm);
  const keys = await crypto.nativeCrypto.subtle.generateKey(signingAlgorithm, true, ["sign", "verify"]);
  return {
    publicKey: keys.publicKey,
    privateKey: crypto.nativeCrypto.KeyObject.from(keys.privateKey).export({ format: "pem", type: "pkcs8" }) as string,
    signingAlgorithm
  };
};

const signLeaf = async ({
  ca,
  leaf,
  validity,
  keyUsages,
  extendedKeyUsage,
  extraExtensions = []
}: {
  ca: KmipIssuingCa;
  leaf: TLeaf;
  validity: TKmipCertificateValidity;
  keyUsages: x509.KeyUsageFlags;
  extendedKeyUsage: CertExtendedKeyUsage.CLIENT_AUTH | CertExtendedKeyUsage.SERVER_AUTH;
  extraExtensions?: x509.Extension[];
}) => {
  const serialNumber = createSerialNumber();
  const certificate = await x509.X509CertificateGenerator.create({
    serialNumber,
    subject: leaf.subject,
    issuer: ca.certificate.subject,
    notBefore: validity.notBefore,
    notAfter: validity.notAfter,
    signingKey: await ca.importSigningKey(),
    publicKey: leaf.publicKey,
    signingAlgorithm: leaf.signingAlgorithm,
    extensions: [
      new x509.BasicConstraintsExtension(false),
      await x509.AuthorityKeyIdentifierExtension.create(ca.certificate, false),
      await x509.SubjectKeyIdentifierExtension.create(leaf.publicKey),
      new x509.CertificatePolicyExtension(["2.5.29.32.0"]), // anyPolicy
      new x509.KeyUsagesExtension(keyUsages, true),
      new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage[extendedKeyUsage]], true),
      ...extraExtensions
    ]
  });
  return { serialNumber, issuedAt: validity.notBefore, expiration: validity.notAfter, certificate };
};

type TClientIdentity = { clientId: string; projectId: string };

const clientLeafFromCsr = async (
  csr: string,
  { clientId, projectId }: TClientIdentity,
  ca: KmipIssuingCa
): Promise<TLeaf & { keyAlgorithm: CertKeyAlgorithm }> => {
  const request = new x509.Pkcs10CertificateRequest(csr);
  const keyAlgorithm = KmipKeyAlgorithm.fromCsr(csr).value;
  if (!(await request.verify())) throw new RuleViolationError({ message: "Invalid CSR signature" });

  const { organization, locality, province, country } = extractDnParts(request.subjectName);
  return {
    keyAlgorithm,
    subject: createDistinguishedName({
      commonName: clientId,
      ou: projectId,
      organization,
      locality,
      province,
      country
    }),
    publicKey: request.publicKey,
    signingAlgorithm: ca.signingAlgorithm
  };
};

const generateClientLeaf = async (
  keyAlgorithm: CertKeyAlgorithm | undefined,
  { clientId, projectId }: TClientIdentity
): Promise<TLeaf & { keyAlgorithm: CertKeyAlgorithm; privateKey: string }> => {
  if (!keyAlgorithm) throw new RuleViolationError({ message: "keyAlgorithm is required when not providing a CSR" });
  return {
    keyAlgorithm,
    subject: createDistinguishedName({ commonName: clientId, ou: projectId }),
    ...(await generateLeafKeys(keyAlgorithm))
  };
};

// The chain returned is the server CA's: a client verifies its KMIP server with it.
export const issueKmipClientCertificate = async ({
  clientCa,
  serverCa,
  clientId,
  projectId,
  ttl,
  keyAlgorithm,
  csr
}: TClientIdentity & {
  clientCa: KmipIssuingCa;
  serverCa: KmipIssuingCa;
  ttl: string;
  // Ignored when a CSR is given.
  keyAlgorithm?: CertKeyAlgorithm;
  csr?: string;
}): Promise<TIssuedKmipClientCertificate> => {
  const validity = clientCa.validityFor(ms(ttl));
  const identity = { clientId, projectId };
  const leaf: TLeaf & { keyAlgorithm: CertKeyAlgorithm; privateKey?: string } = csr
    ? await clientLeafFromCsr(csr, identity, clientCa)
    : await generateClientLeaf(keyAlgorithm, identity);

  const issued = await signLeaf({
    ca: clientCa,
    leaf,
    validity,
    keyUsages: CLIENT_KEY_USAGES,
    extendedKeyUsage: CertExtendedKeyUsage.CLIENT_AUTH
  });
  return {
    ...issued,
    keyAlgorithm: leaf.keyAlgorithm,
    certificateChain: serverCa.trustChain(),
    ...(leaf.privateKey && { privateKey: leaf.privateKey })
  };
};

export const issueKmipServerCertificate = async ({
  serverCa,
  clientCa,
  hostnamesOrIps,
  ttl,
  commonName = KmipServerCertificate.DEFAULT_COMMON_NAME,
  keyAlgorithm = serverCa.keyAlgorithm
}: {
  serverCa: KmipIssuingCa;
  clientCa: KmipIssuingCa;
  hostnamesOrIps: string;
  ttl: KmipServerCertificateTtl;
  commonName?: string;
  keyAlgorithm?: CertKeyAlgorithm;
}): Promise<TIssuedKmipServerCertificate> => {
  const validity = serverCa.validityFor(ttl.milliseconds);
  const altNames = KmipServerAltNames.fromList(hostnamesOrIps).forCertificate();
  const { publicKey, privateKey, signingAlgorithm } = await generateLeafKeys(keyAlgorithm);

  const issued = await signLeaf({
    ca: serverCa,
    leaf: { subject: createDistinguishedName({ commonName }), publicKey, signingAlgorithm },
    validity,
    keyUsages: SERVER_KEY_USAGES,
    extendedKeyUsage: CertExtendedKeyUsage.SERVER_AUTH,
    extraExtensions: [new x509.SubjectAlternativeNameExtension(altNames, false)]
  });
  return {
    ...issued,
    keyAlgorithm,
    commonName,
    privateKey,
    certificateChain: serverCa.issuedCertificateChain(),
    clientCertificateChain: clientCa.trustChain()
  };
};
