import { randomUUID } from "node:crypto";

import * as x509 from "@peculiar/x509";

import { TKmipOrgServerCertificates } from "@app/db/schemas";

export type TKmipServerCertificateRecord = TKmipOrgServerCertificates;

// A TLS certificate issued to one of an org's KMIP servers, kept encrypted with the org's KMS data key. It names no
// server, because a server registered through a machine identity has no row.
export class KmipServerCertificate {
  static readonly DEFAULT_COMMON_NAME = "kmip-server";

  private constructor(
    private readonly idValue: string,
    private readonly orgIdValue: string,
    private readonly commonNameValue: string,
    private readonly altNamesValue: string | null,
    private readonly serialNumberValue: string,
    private readonly keyAlgorithmValue: string,
    private readonly issuedAtValue: Date,
    private readonly expirationValue: Date,
    private readonly encryptedCertificateValue: Buffer,
    private readonly encryptedChainValue: Buffer
  ) {}

  static create(
    {
      certificate,
      certificateChain,
      ...fields
    }: Omit<TKmipServerCertificateRecord, "id" | "altNames" | "encryptedCertificate" | "encryptedChain"> & {
      altNames: string;
      certificate: x509.X509Certificate;
      certificateChain: string;
    },
    encrypt: (plainText: Buffer) => Buffer
  ): KmipServerCertificate {
    return KmipServerCertificate.restore({
      ...fields,
      id: randomUUID(),
      encryptedCertificate: encrypt(Buffer.from(certificate.rawData)),
      encryptedChain: encrypt(Buffer.from(certificateChain))
    });
  }

  static restore({
    id,
    orgId,
    commonName,
    altNames,
    serialNumber,
    keyAlgorithm,
    issuedAt,
    expiration,
    encryptedCertificate,
    encryptedChain
  }: TKmipServerCertificateRecord): KmipServerCertificate {
    return new KmipServerCertificate(
      id,
      orgId,
      commonName,
      altNames ?? null,
      serialNumber,
      keyAlgorithm,
      issuedAt,
      expiration,
      encryptedCertificate,
      encryptedChain
    );
  }

  isExpired(now: Date = new Date()): boolean {
    return this.expirationValue.getTime() < now.getTime();
  }

  toJSON(): TKmipServerCertificateRecord {
    return {
      id: this.idValue,
      orgId: this.orgIdValue,
      commonName: this.commonNameValue,
      altNames: this.altNamesValue,
      serialNumber: this.serialNumberValue,
      keyAlgorithm: this.keyAlgorithmValue,
      issuedAt: this.issuedAtValue,
      expiration: this.expirationValue,
      encryptedCertificate: this.encryptedCertificateValue,
      encryptedChain: this.encryptedChainValue
    };
  }
}
