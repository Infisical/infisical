import { randomUUID } from "node:crypto";

import { TKmipClientCertificates } from "@app/db/schemas";

export type TKmipClientCertificateRecord = TKmipClientCertificates;

// A certificate issued to a KMIP client. The certificate itself is never stored, only what recognizes it later.
export class KmipClientCertificate {
  private constructor(
    private readonly idValue: string,
    private readonly kmipClientIdValue: string,
    private readonly serialNumberValue: string,
    private readonly keyAlgorithmValue: string,
    private readonly issuedAtValue: Date,
    private readonly expirationValue: Date
  ) {}

  static create(input: Omit<TKmipClientCertificateRecord, "id">): KmipClientCertificate {
    return KmipClientCertificate.restore({ ...input, id: randomUUID() });
  }

  static restore({
    id,
    kmipClientId,
    serialNumber,
    keyAlgorithm,
    issuedAt,
    expiration
  }: TKmipClientCertificateRecord): KmipClientCertificate {
    return new KmipClientCertificate(id, kmipClientId, serialNumber, keyAlgorithm, issuedAt, expiration);
  }

  belongsTo(kmipClientId: string): boolean {
    return this.kmipClientIdValue === kmipClientId;
  }

  isExpired(now: Date = new Date()): boolean {
    return this.expirationValue.getTime() < now.getTime();
  }

  toJSON(): TKmipClientCertificateRecord {
    return {
      id: this.idValue,
      kmipClientId: this.kmipClientIdValue,
      serialNumber: this.serialNumberValue,
      keyAlgorithm: this.keyAlgorithmValue,
      issuedAt: this.issuedAtValue,
      expiration: this.expirationValue
    };
  }
}
