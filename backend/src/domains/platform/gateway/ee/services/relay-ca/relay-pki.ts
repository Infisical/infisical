import { isIP } from "node:net";

import * as x509 from "@peculiar/x509";

import {
  createSerialNumber,
  getNotAfterWithClockSkew,
  getNotBeforeWithClockSkew,
  keyAlgorithmToAlgCfg
} from "@app/lib/certificates/x509-fns";
import { crypto } from "@app/lib/crypto";
import { createSshCert, createSshKeyPair, SshCertKeyAlgorithm, SshCertType } from "@app/lib/ssh";
import { CertExtendedKeyUsage, CertKeyAlgorithm, CertKeyUsage } from "@app/services/certificate/certificate-types";

import { TInstanceRelayCaKeys } from "../../models/instance-relay-ca";
import { TOrgRelayCaKeys } from "../../models/org-relay-ca";
import { constructPemChain } from "../helpers/pem-chain";

// Frozen: relays read the connecting gateway's name from this extension.
const RELAY_CONNECTING_GATEWAY_INFO_OID = "1.3.6.1.4.1.12345.100.3";

const ANY_POLICY_OID = "2.5.29.32.0";

const CA_EXPIRY_YEAR = 2045;

const DEFAULT_CLIENT_CERT_TTL_MS = 5 * 60 * 1000;

type TPlain = Buffer<ArrayBuffer>;

// One relay trust domain (the instance's or an org's): the PKI and SSH CAs relay server and client credentials are
// issued from.
export type TRelayCaSet = {
  pkiClientCaPrivateKey: TPlain;
  pkiClientCaCertificate: TPlain;
  pkiClientCaCertificateChain: TPlain;
  pkiServerCaPrivateKey: TPlain;
  pkiServerCaCertificate: TPlain;
  pkiServerCaCertificateChain: TPlain;
  sshClientCaPublicKey: TPlain;
  sshClientCaPrivateKey: TPlain;
  sshServerCaPublicKey: TPlain;
  sshServerCaPrivateKey: TPlain;
};

// The instance CA set, plus the CA every org relay CA is signed by.
export type TInstanceRelayCaSet = TRelayCaSet & {
  rootRelayPkiCaCertificate: TPlain;
  orgRelayPkiCaPrivateKey: TPlain;
  orgRelayPkiCaCertificate: TPlain;
};

export type TRelayServerCredentials = {
  pki: { serverCertificate: string; serverPrivateKey: string; clientCertificateChain: string };
  ssh: { serverCertificate: string; serverPrivateKey: string; clientCAPublicKey: string };
};

export type TRelayClientCredentials = {
  clientCertificate: string;
  clientPrivateKey: string;
  serverCertificateChain: string;
};

export type TRelayGatewaySshCredentials = {
  clientSshCert: string;
  clientSshPrivateKey: string;
  serverCAPublicKey: string;
};

const plain = (buffer: Buffer): TPlain => Buffer.from(buffer);

const prependCertToPemChain = (cert: x509.X509Certificate, chain: string) => `${cert.toString("pem")}\n${chain}`;

const rsaAlgorithm = () => keyAlgorithmToAlgCfg(CertKeyAlgorithm.RSA_2048);

const exportPkcs8 = (key: CryptoKey) =>
  plain(crypto.nativeCrypto.KeyObject.from(key).export({ type: "pkcs8", format: "der" }));

const importSigningKey = async (pkcs8Der: Buffer) => {
  const keyObject = crypto.nativeCrypto.createPrivateKey({ key: pkcs8Der, format: "der", type: "pkcs8" });
  return crypto.nativeCrypto.subtle.importKey(
    "pkcs8",
    keyObject.export({ format: "der", type: "pkcs8" }),
    rsaAlgorithm(),
    true,
    ["sign"]
  );
};

const caExpiry = () => new Date(new Date().setFullYear(CA_EXPIRY_YEAR));

const createIntermediateCa = async ({
  subject,
  issuer,
  issuerKey,
  pathLength
}: {
  subject: string;
  issuer: x509.X509Certificate;
  issuerKey: CryptoKey;
  pathLength: number;
}) => {
  const alg = rsaAlgorithm();
  const keys = await crypto.nativeCrypto.subtle.generateKey(alg, true, ["sign", "verify"]);
  const certificate = await x509.X509CertificateGenerator.create({
    serialNumber: createSerialNumber(),
    subject,
    issuer: issuer.subject,
    notBefore: getNotBeforeWithClockSkew(new Date()),
    notAfter: getNotAfterWithClockSkew(caExpiry()),
    signingKey: issuerKey,
    publicKey: keys.publicKey,
    signingAlgorithm: alg,
    extensions: [
      new x509.KeyUsagesExtension(
        // eslint-disable-next-line no-bitwise
        x509.KeyUsageFlags.keyCertSign |
          x509.KeyUsageFlags.cRLSign |
          x509.KeyUsageFlags.digitalSignature |
          x509.KeyUsageFlags.keyEncipherment,
        true
      ),
      new x509.BasicConstraintsExtension(true, pathLength, true),
      await x509.AuthorityKeyIdentifierExtension.create(issuer, false),
      await x509.SubjectKeyIdentifierExtension.create(keys.publicKey)
    ]
  });
  return { certificate, keys };
};

const sshKeyPair = () => createSshKeyPair(SshCertKeyAlgorithm.RSA_2048);

// Generates the instance's relay CAs and encrypts each column with the root key. Slow (RSA key generation and
// ssh-keygen), so call it outside a transaction.
export const generateInstanceRelayCaKeys = async (
  encrypt: (plainText: Buffer) => Buffer
): Promise<TInstanceRelayCaKeys> => {
  const alg = rsaAlgorithm();
  const rootKeys = await crypto.nativeCrypto.subtle.generateKey(alg, true, ["sign", "verify"]);
  const rootCertificate = await x509.X509CertificateGenerator.createSelfSigned({
    name: "O=Infisical,CN=Infisical Instance Root Relay CA",
    serialNumber: createSerialNumber(),
    notBefore: getNotBeforeWithClockSkew(new Date()),
    notAfter: getNotAfterWithClockSkew(caExpiry()),
    signingAlgorithm: alg,
    keys: rootKeys,
    extensions: [
      // eslint-disable-next-line no-bitwise
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true),
      await x509.SubjectKeyIdentifierExtension.create(rootKeys.publicKey)
    ]
  });

  const orgRelayCa = await createIntermediateCa({
    subject: "O=Infisical,CN=Infisical Organization Relay CA",
    issuer: rootCertificate,
    issuerKey: rootKeys.privateKey,
    pathLength: 2
  });
  const instanceRelayCa = await createIntermediateCa({
    subject: "O=Infisical,CN=Infisical Instance Relay CA",
    issuer: rootCertificate,
    issuerKey: rootKeys.privateKey,
    pathLength: 1
  });
  const clientCa = await createIntermediateCa({
    subject: "O=Infisical,CN=Infisical Instance Relay Client CA",
    issuer: instanceRelayCa.certificate,
    issuerKey: instanceRelayCa.keys.privateKey,
    pathLength: 0
  });
  const serverCa = await createIntermediateCa({
    subject: "O=Infisical,CN=Infisical Instance Relay Server CA",
    issuer: instanceRelayCa.certificate,
    issuerKey: instanceRelayCa.keys.privateKey,
    pathLength: 0
  });
  const sshServerCa = await sshKeyPair();
  const sshClientCa = await sshKeyPair();

  const rootChain = constructPemChain([rootCertificate]);
  const instanceChain = constructPemChain([instanceRelayCa.certificate, rootCertificate]);

  return {
    encryptedRootRelayPkiCaPrivateKey: encrypt(exportPkcs8(rootKeys.privateKey)),
    encryptedRootRelayPkiCaCertificate: encrypt(plain(Buffer.from(rootCertificate.rawData))),
    encryptedOrgRelayPkiCaPrivateKey: encrypt(exportPkcs8(orgRelayCa.keys.privateKey)),
    encryptedOrgRelayPkiCaCertificate: encrypt(plain(Buffer.from(orgRelayCa.certificate.rawData))),
    encryptedOrgRelayPkiCaCertificateChain: encrypt(Buffer.from(rootChain)),
    encryptedInstanceRelayPkiCaPrivateKey: encrypt(exportPkcs8(instanceRelayCa.keys.privateKey)),
    encryptedInstanceRelayPkiCaCertificate: encrypt(plain(Buffer.from(instanceRelayCa.certificate.rawData))),
    encryptedInstanceRelayPkiCaCertificateChain: encrypt(Buffer.from(rootChain)),
    encryptedInstanceRelayPkiClientCaPrivateKey: encrypt(exportPkcs8(clientCa.keys.privateKey)),
    encryptedInstanceRelayPkiClientCaCertificate: encrypt(plain(Buffer.from(clientCa.certificate.rawData))),
    encryptedInstanceRelayPkiClientCaCertificateChain: encrypt(Buffer.from(instanceChain)),
    encryptedInstanceRelayPkiServerCaPrivateKey: encrypt(exportPkcs8(serverCa.keys.privateKey)),
    encryptedInstanceRelayPkiServerCaCertificate: encrypt(plain(Buffer.from(serverCa.certificate.rawData))),
    encryptedInstanceRelayPkiServerCaCertificateChain: encrypt(Buffer.from(instanceChain)),
    encryptedInstanceRelaySshClientCaPublicKey: encrypt(Buffer.from(sshClientCa.publicKey)),
    encryptedInstanceRelaySshClientCaPrivateKey: encrypt(Buffer.from(sshClientCa.privateKey)),
    encryptedInstanceRelaySshServerCaPublicKey: encrypt(Buffer.from(sshServerCa.publicKey)),
    encryptedInstanceRelaySshServerCaPrivateKey: encrypt(Buffer.from(sshServerCa.privateKey))
  };
};

// Generates one org's relay CAs, signed by the instance's org relay CA, and encrypts each column with the org's data
// key. Slow, so call it outside a transaction.
export const generateOrgRelayCaKeys = async (
  orgId: string,
  instance: TInstanceRelayCaSet,
  encrypt: (plainText: Buffer) => Buffer
): Promise<TOrgRelayCaKeys> => {
  const orgRelayCaCertificate = new x509.X509Certificate(instance.orgRelayPkiCaCertificate);
  const rootCertificate = new x509.X509Certificate(instance.rootRelayPkiCaCertificate);
  const orgRelayCaKey = await importSigningKey(instance.orgRelayPkiCaPrivateKey);

  const clientCa = await createIntermediateCa({
    subject: `O=${orgId},CN=Infisical Org Relay Client CA`,
    issuer: orgRelayCaCertificate,
    issuerKey: orgRelayCaKey,
    pathLength: 0
  });
  const sshServerCa = await sshKeyPair();
  const sshClientCa = await sshKeyPair();
  const serverCa = await createIntermediateCa({
    subject: `O=${orgId},CN=Infisical Org Relay Server CA`,
    issuer: orgRelayCaCertificate,
    issuerKey: orgRelayCaKey,
    pathLength: 0
  });
  const chain = constructPemChain([orgRelayCaCertificate, rootCertificate]);

  return {
    encryptedRelayPkiClientCaPrivateKey: encrypt(exportPkcs8(clientCa.keys.privateKey)),
    encryptedRelayPkiClientCaCertificate: encrypt(plain(Buffer.from(clientCa.certificate.rawData))),
    encryptedRelayPkiClientCaCertificateChain: encrypt(Buffer.from(chain)),
    encryptedRelayPkiServerCaPrivateKey: encrypt(exportPkcs8(serverCa.keys.privateKey)),
    encryptedRelayPkiServerCaCertificate: encrypt(plain(Buffer.from(serverCa.certificate.rawData))),
    encryptedRelayPkiServerCaCertificateChain: encrypt(Buffer.from(chain)),
    encryptedRelaySshClientCaPublicKey: encrypt(Buffer.from(sshClientCa.publicKey)),
    encryptedRelaySshClientCaPrivateKey: encrypt(Buffer.from(sshClientCa.privateKey)),
    encryptedRelaySshServerCaPublicKey: encrypt(Buffer.from(sshServerCa.publicKey)),
    encryptedRelaySshServerCaPrivateKey: encrypt(Buffer.from(sshServerCa.privateKey))
  };
};

// A one-day server certificate for the relay's TLS listener and a 30-day SSH host certificate.
export const issueRelayServerCredentials = async ({
  host,
  orgId,
  cas
}: {
  host: string;
  orgId: string | null;
  cas: TRelayCaSet;
}): Promise<TRelayServerCredentials> => {
  const alg = rsaAlgorithm();
  const serverCaCertificate = new x509.X509Certificate(cas.pkiServerCaCertificate);
  const clientCaCertificate = new x509.X509Certificate(cas.pkiClientCaCertificate);
  const serverCaKey = await importSigningKey(cas.pkiServerCaPrivateKey);

  const serverKeys = await crypto.nativeCrypto.subtle.generateKey(alg, true, ["sign", "verify"]);
  const issuedAt = new Date();
  const expiresAt = new Date(new Date().setDate(new Date().getDate() + 1));
  const serverCertificate = await x509.X509CertificateGenerator.create({
    serialNumber: createSerialNumber(),
    subject: `CN=${host},O=${orgId ?? "Infisical"},OU=Relay`,
    issuer: serverCaCertificate.subject,
    notBefore: getNotBeforeWithClockSkew(issuedAt),
    notAfter: getNotAfterWithClockSkew(expiresAt),
    signingKey: serverCaKey,
    publicKey: serverKeys.publicKey,
    signingAlgorithm: alg,
    extensions: [
      new x509.BasicConstraintsExtension(false),
      await x509.AuthorityKeyIdentifierExtension.create(serverCaCertificate, false),
      await x509.SubjectKeyIdentifierExtension.create(serverKeys.publicKey),
      new x509.CertificatePolicyExtension([ANY_POLICY_OID]),
      new x509.KeyUsagesExtension(
        // eslint-disable-next-line no-bitwise
        x509.KeyUsageFlags[CertKeyUsage.DIGITAL_SIGNATURE] | x509.KeyUsageFlags[CertKeyUsage.KEY_ENCIPHERMENT],
        true
      ),
      new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage[CertExtendedKeyUsage.SERVER_AUTH]], true),
      new x509.SubjectAlternativeNameExtension([{ type: isIP(host) ? "ip" : "dns", value: host }], false)
    ]
  });

  const { publicKey: sshPublicKey, privateKey: sshPrivateKey } = await sshKeyPair();
  const sshCertificate = await createSshCert({
    caPrivateKey: cas.sshServerCaPrivateKey.toString("utf8"),
    clientPublicKey: sshPublicKey,
    keyId: "relay-server",
    principals: [`${host}:2222`],
    certType: SshCertType.HOST,
    requestedTtl: "30d"
  });

  return {
    pki: {
      serverCertificate: serverCertificate.toString("pem"),
      serverPrivateKey: crypto.nativeCrypto.KeyObject.from(serverKeys.privateKey)
        .export({ format: "pem", type: "pkcs8" })
        .toString(),
      clientCertificateChain: prependCertToPemChain(
        clientCaCertificate,
        cas.pkiClientCaCertificateChain.toString("utf8")
      )
    },
    ssh: {
      serverCertificate: sshCertificate.signedPublicKey,
      serverPrivateKey: sshPrivateKey,
      clientCAPublicKey: cas.sshClientCaPublicKey.toString("utf8")
    }
  };
};

// A short-lived client certificate a gateway or the platform presents to the relay. It names the connecting gateway
// in RELAY_CONNECTING_GATEWAY_INFO_OID.
export const issueRelayClientCredentials = async ({
  gatewayId,
  gatewayName,
  orgId,
  orgName,
  cas,
  duration
}: {
  gatewayId: string;
  gatewayName: string;
  orgId: string;
  orgName: string;
  cas: TRelayCaSet;
  duration?: number;
}): Promise<TRelayClientCredentials> => {
  const alg = rsaAlgorithm();
  const clientCaCertificate = new x509.X509Certificate(cas.pkiClientCaCertificate);
  const serverCaCertificate = new x509.X509Certificate(cas.pkiServerCaCertificate);
  const clientCaKey = await importSigningKey(cas.pkiClientCaPrivateKey);

  const issuedAt = new Date();
  const expiresAt = new Date(new Date().getTime() + (duration ?? DEFAULT_CLIENT_CERT_TTL_MS));
  const clientKeys = await crypto.nativeCrypto.subtle.generateKey(alg, true, ["sign", "verify"]);

  const clientCertificate = await x509.X509CertificateGenerator.create({
    serialNumber: createSerialNumber(),
    subject: `O=${orgName}-${orgId},OU=relay-client,CN=${gatewayId}`,
    issuer: clientCaCertificate.subject,
    notAfter: getNotAfterWithClockSkew(expiresAt),
    notBefore: getNotBeforeWithClockSkew(issuedAt),
    signingKey: clientCaKey,
    publicKey: clientKeys.publicKey,
    signingAlgorithm: alg,
    extensions: [
      new x509.BasicConstraintsExtension(false),
      await x509.AuthorityKeyIdentifierExtension.create(clientCaCertificate, false),
      await x509.SubjectKeyIdentifierExtension.create(clientKeys.publicKey),
      new x509.CertificatePolicyExtension([ANY_POLICY_OID]),
      new x509.KeyUsagesExtension(
        // eslint-disable-next-line no-bitwise
        x509.KeyUsageFlags[CertKeyUsage.DIGITAL_SIGNATURE] |
          x509.KeyUsageFlags[CertKeyUsage.KEY_ENCIPHERMENT] |
          x509.KeyUsageFlags[CertKeyUsage.KEY_AGREEMENT],
        true
      ),
      new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage[CertExtendedKeyUsage.CLIENT_AUTH]], true),
      new x509.Extension(RELAY_CONNECTING_GATEWAY_INFO_OID, false, Buffer.from(JSON.stringify({ name: gatewayName })))
    ]
  });

  return {
    clientCertificate: clientCertificate.toString("pem"),
    clientPrivateKey: crypto.nativeCrypto.KeyObject.from(clientKeys.privateKey)
      .export({ format: "pem", type: "pkcs8" })
      .toString(),
    serverCertificateChain: prependCertToPemChain(serverCaCertificate, cas.pkiServerCaCertificateChain.toString("utf8"))
  };
};

// A one-day SSH user certificate a gateway presents to the relay's SSH server.
export const issueRelayGatewaySshCredentials = async ({
  relayName,
  principals,
  cas
}: {
  relayName: string;
  principals: string[];
  cas: TRelayCaSet;
}): Promise<TRelayGatewaySshCredentials> => {
  const { publicKey, privateKey } = await sshKeyPair();
  const certificate = await createSshCert({
    caPrivateKey: cas.sshClientCaPrivateKey.toString("utf8"),
    clientPublicKey: publicKey,
    keyId: `client-${relayName}`,
    principals,
    certType: SshCertType.USER,
    requestedTtl: "1d"
  });
  return {
    clientSshCert: certificate.signedPublicKey,
    clientSshPrivateKey: privateKey,
    serverCAPublicKey: cas.sshServerCaPublicKey.toString("utf8")
  };
};

export const decryptInstanceRelayCaSet = async (
  ca: {
    encryptedRootRelayPkiCaCertificate: Buffer;
    encryptedOrgRelayPkiCaPrivateKey: Buffer;
    encryptedOrgRelayPkiCaCertificate: Buffer;
    encryptedInstanceRelayPkiClientCaPrivateKey: Buffer;
    encryptedInstanceRelayPkiClientCaCertificate: Buffer;
    encryptedInstanceRelayPkiClientCaCertificateChain: Buffer;
    encryptedInstanceRelayPkiServerCaPrivateKey: Buffer;
    encryptedInstanceRelayPkiServerCaCertificate: Buffer;
    encryptedInstanceRelayPkiServerCaCertificateChain: Buffer;
    encryptedInstanceRelaySshClientCaPublicKey: Buffer;
    encryptedInstanceRelaySshClientCaPrivateKey: Buffer;
    encryptedInstanceRelaySshServerCaPublicKey: Buffer;
    encryptedInstanceRelaySshServerCaPrivateKey: Buffer;
  },
  decrypt: (cipherText: Buffer) => Promise<Buffer>
): Promise<TInstanceRelayCaSet> => ({
  rootRelayPkiCaCertificate: plain(await decrypt(ca.encryptedRootRelayPkiCaCertificate)),
  orgRelayPkiCaPrivateKey: plain(await decrypt(ca.encryptedOrgRelayPkiCaPrivateKey)),
  orgRelayPkiCaCertificate: plain(await decrypt(ca.encryptedOrgRelayPkiCaCertificate)),
  pkiClientCaPrivateKey: plain(await decrypt(ca.encryptedInstanceRelayPkiClientCaPrivateKey)),
  pkiClientCaCertificate: plain(await decrypt(ca.encryptedInstanceRelayPkiClientCaCertificate)),
  pkiClientCaCertificateChain: plain(await decrypt(ca.encryptedInstanceRelayPkiClientCaCertificateChain)),
  pkiServerCaPrivateKey: plain(await decrypt(ca.encryptedInstanceRelayPkiServerCaPrivateKey)),
  pkiServerCaCertificate: plain(await decrypt(ca.encryptedInstanceRelayPkiServerCaCertificate)),
  pkiServerCaCertificateChain: plain(await decrypt(ca.encryptedInstanceRelayPkiServerCaCertificateChain)),
  sshClientCaPublicKey: plain(await decrypt(ca.encryptedInstanceRelaySshClientCaPublicKey)),
  sshClientCaPrivateKey: plain(await decrypt(ca.encryptedInstanceRelaySshClientCaPrivateKey)),
  sshServerCaPublicKey: plain(await decrypt(ca.encryptedInstanceRelaySshServerCaPublicKey)),
  sshServerCaPrivateKey: plain(await decrypt(ca.encryptedInstanceRelaySshServerCaPrivateKey))
});

export const decryptOrgRelayCaSet = (
  ca: {
    encryptedRelayPkiClientCaPrivateKey: Buffer;
    encryptedRelayPkiClientCaCertificate: Buffer;
    encryptedRelayPkiClientCaCertificateChain: Buffer;
    encryptedRelayPkiServerCaPrivateKey: Buffer;
    encryptedRelayPkiServerCaCertificate: Buffer;
    encryptedRelayPkiServerCaCertificateChain: Buffer;
    encryptedRelaySshClientCaPublicKey: Buffer;
    encryptedRelaySshClientCaPrivateKey: Buffer;
    encryptedRelaySshServerCaPublicKey: Buffer;
    encryptedRelaySshServerCaPrivateKey: Buffer;
  },
  decrypt: (cipherText: Buffer) => Buffer
): TRelayCaSet => ({
  pkiClientCaPrivateKey: plain(decrypt(ca.encryptedRelayPkiClientCaPrivateKey)),
  pkiClientCaCertificate: plain(decrypt(ca.encryptedRelayPkiClientCaCertificate)),
  pkiClientCaCertificateChain: plain(decrypt(ca.encryptedRelayPkiClientCaCertificateChain)),
  pkiServerCaPrivateKey: plain(decrypt(ca.encryptedRelayPkiServerCaPrivateKey)),
  pkiServerCaCertificate: plain(decrypt(ca.encryptedRelayPkiServerCaCertificate)),
  pkiServerCaCertificateChain: plain(decrypt(ca.encryptedRelayPkiServerCaCertificateChain)),
  sshClientCaPublicKey: plain(decrypt(ca.encryptedRelaySshClientCaPublicKey)),
  sshClientCaPrivateKey: plain(decrypt(ca.encryptedRelaySshClientCaPrivateKey)),
  sshServerCaPublicKey: plain(decrypt(ca.encryptedRelaySshServerCaPublicKey)),
  sshServerCaPrivateKey: plain(decrypt(ca.encryptedRelaySshServerCaPrivateKey))
});
