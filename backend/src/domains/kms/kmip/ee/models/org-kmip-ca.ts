import { randomUUID } from "node:crypto";

import * as x509 from "@peculiar/x509";

import { TKmipOrgConfigs } from "@app/db/schemas";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import { KmipIssuingCa } from "./kmip-issuing-ca";

export type TOrgKmipCaRecord = TKmipOrgConfigs;

export type TGeneratedKmipCa = {
  serialNumber: string;
  issuedAt: Date;
  expiration: Date;
  certificate: x509.X509Certificate;
  // pkcs8 DER.
  privateKey: Buffer;
};

type TEncrypt = (plainText: Buffer) => Buffer;
type TDecrypt = (cipherText: Buffer) => Buffer;

// An org's KMIP CA set: a root CA and the server and client intermediates it signs, every key and certificate
// encrypted with the org's KMS data key. Created once per org, never changed.
export class OrgKmipCa {
  private constructor(
    private readonly idValue: string,
    private readonly orgIdValue: string,
    private readonly caKeyAlgorithmValue: string,
    private readonly rootCaIssuedAtValue: Date,
    private readonly rootCaExpirationValue: Date,
    private readonly rootCaSerialNumberValue: string,
    private readonly encryptedRootCaCertificateValue: Buffer,
    private readonly encryptedRootCaPrivateKeyValue: Buffer,
    private readonly serverIntermediateCaIssuedAtValue: Date,
    private readonly serverIntermediateCaExpirationValue: Date,
    private readonly serverIntermediateCaSerialNumberValue: string | null,
    private readonly encryptedServerIntermediateCaCertificateValue: Buffer,
    private readonly encryptedServerIntermediateCaChainValue: Buffer,
    private readonly encryptedServerIntermediateCaPrivateKeyValue: Buffer,
    private readonly clientIntermediateCaIssuedAtValue: Date,
    private readonly clientIntermediateCaExpirationValue: Date,
    private readonly clientIntermediateCaSerialNumberValue: string,
    private readonly encryptedClientIntermediateCaCertificateValue: Buffer,
    private readonly encryptedClientIntermediateCaChainValue: Buffer,
    private readonly encryptedClientIntermediateCaPrivateKeyValue: Buffer,
    private readonly createdAtValue: Date,
    private readonly updatedAtValue: Date
  ) {}

  // Certificates and keys are stored as DER, chains as PEM.
  static create(
    {
      orgId,
      keyAlgorithm,
      root,
      server,
      client
    }: {
      orgId: string;
      keyAlgorithm: CertKeyAlgorithm;
      root: TGeneratedKmipCa;
      server: TGeneratedKmipCa;
      client: TGeneratedKmipCa;
    },
    encrypt: TEncrypt,
    now: Date = new Date()
  ): OrgKmipCa {
    const encryptCertificate = (certificate: x509.X509Certificate) => encrypt(Buffer.from(certificate.rawData));
    const encryptRootChain = () => encrypt(Buffer.from(root.certificate.toString("pem")));
    return OrgKmipCa.restore({
      id: randomUUID(),
      orgId,
      caKeyAlgorithm: keyAlgorithm,
      rootCaIssuedAt: root.issuedAt,
      rootCaExpiration: root.expiration,
      rootCaSerialNumber: root.serialNumber,
      encryptedRootCaCertificate: encryptCertificate(root.certificate),
      encryptedRootCaPrivateKey: encrypt(root.privateKey),
      serverIntermediateCaIssuedAt: server.issuedAt,
      serverIntermediateCaExpiration: server.expiration,
      serverIntermediateCaSerialNumber: server.serialNumber,
      encryptedServerIntermediateCaCertificate: encryptCertificate(server.certificate),
      encryptedServerIntermediateCaChain: encryptRootChain(),
      encryptedServerIntermediateCaPrivateKey: encrypt(server.privateKey),
      clientIntermediateCaIssuedAt: client.issuedAt,
      clientIntermediateCaExpiration: client.expiration,
      clientIntermediateCaSerialNumber: client.serialNumber,
      encryptedClientIntermediateCaCertificate: encryptCertificate(client.certificate),
      encryptedClientIntermediateCaChain: encryptRootChain(),
      encryptedClientIntermediateCaPrivateKey: encrypt(client.privateKey),
      createdAt: now,
      updatedAt: now
    });
  }

  static restore({
    id,
    orgId,
    caKeyAlgorithm,
    rootCaIssuedAt,
    rootCaExpiration,
    rootCaSerialNumber,
    encryptedRootCaCertificate,
    encryptedRootCaPrivateKey,
    serverIntermediateCaIssuedAt,
    serverIntermediateCaExpiration,
    serverIntermediateCaSerialNumber,
    encryptedServerIntermediateCaCertificate,
    encryptedServerIntermediateCaChain,
    encryptedServerIntermediateCaPrivateKey,
    clientIntermediateCaIssuedAt,
    clientIntermediateCaExpiration,
    clientIntermediateCaSerialNumber,
    encryptedClientIntermediateCaCertificate,
    encryptedClientIntermediateCaChain,
    encryptedClientIntermediateCaPrivateKey,
    createdAt,
    updatedAt
  }: TOrgKmipCaRecord): OrgKmipCa {
    return new OrgKmipCa(
      id,
      orgId,
      caKeyAlgorithm,
      rootCaIssuedAt,
      rootCaExpiration,
      rootCaSerialNumber,
      encryptedRootCaCertificate,
      encryptedRootCaPrivateKey,
      serverIntermediateCaIssuedAt,
      serverIntermediateCaExpiration,
      serverIntermediateCaSerialNumber ?? null,
      encryptedServerIntermediateCaCertificate,
      encryptedServerIntermediateCaChain,
      encryptedServerIntermediateCaPrivateKey,
      clientIntermediateCaIssuedAt,
      clientIntermediateCaExpiration,
      clientIntermediateCaSerialNumber,
      encryptedClientIntermediateCaCertificate,
      encryptedClientIntermediateCaChain,
      encryptedClientIntermediateCaPrivateKey,
      createdAt,
      updatedAt
    );
  }

  get orgId(): string {
    return this.orgIdValue;
  }

  // Signs the certificates KMIP servers present.
  serverCa(decrypt: TDecrypt): KmipIssuingCa {
    return KmipIssuingCa.create({
      keyAlgorithm: this.caKeyAlgorithmValue as CertKeyAlgorithm,
      certificate: decrypt(this.encryptedServerIntermediateCaCertificateValue),
      privateKey: decrypt(this.encryptedServerIntermediateCaPrivateKeyValue),
      rootCertificate: decrypt(this.encryptedRootCaCertificateValue),
      chain: decrypt(this.encryptedServerIntermediateCaChainValue).toString("utf-8")
    });
  }

  // Signs the certificates KMIP clients present.
  clientCa(decrypt: TDecrypt): KmipIssuingCa {
    return KmipIssuingCa.create({
      keyAlgorithm: this.caKeyAlgorithmValue as CertKeyAlgorithm,
      certificate: decrypt(this.encryptedClientIntermediateCaCertificateValue),
      privateKey: decrypt(this.encryptedClientIntermediateCaPrivateKeyValue),
      rootCertificate: decrypt(this.encryptedRootCaCertificateValue),
      chain: decrypt(this.encryptedClientIntermediateCaChainValue).toString("utf-8")
    });
  }

  toJSON(): TOrgKmipCaRecord {
    return {
      id: this.idValue,
      orgId: this.orgIdValue,
      caKeyAlgorithm: this.caKeyAlgorithmValue,
      rootCaIssuedAt: this.rootCaIssuedAtValue,
      rootCaExpiration: this.rootCaExpirationValue,
      rootCaSerialNumber: this.rootCaSerialNumberValue,
      encryptedRootCaCertificate: this.encryptedRootCaCertificateValue,
      encryptedRootCaPrivateKey: this.encryptedRootCaPrivateKeyValue,
      serverIntermediateCaIssuedAt: this.serverIntermediateCaIssuedAtValue,
      serverIntermediateCaExpiration: this.serverIntermediateCaExpirationValue,
      serverIntermediateCaSerialNumber: this.serverIntermediateCaSerialNumberValue,
      encryptedServerIntermediateCaCertificate: this.encryptedServerIntermediateCaCertificateValue,
      encryptedServerIntermediateCaChain: this.encryptedServerIntermediateCaChainValue,
      encryptedServerIntermediateCaPrivateKey: this.encryptedServerIntermediateCaPrivateKeyValue,
      clientIntermediateCaIssuedAt: this.clientIntermediateCaIssuedAtValue,
      clientIntermediateCaExpiration: this.clientIntermediateCaExpirationValue,
      clientIntermediateCaSerialNumber: this.clientIntermediateCaSerialNumberValue,
      encryptedClientIntermediateCaCertificate: this.encryptedClientIntermediateCaCertificateValue,
      encryptedClientIntermediateCaChain: this.encryptedClientIntermediateCaChainValue,
      encryptedClientIntermediateCaPrivateKey: this.encryptedClientIntermediateCaPrivateKeyValue,
      createdAt: this.createdAtValue,
      updatedAt: this.updatedAtValue
    };
  }
}
