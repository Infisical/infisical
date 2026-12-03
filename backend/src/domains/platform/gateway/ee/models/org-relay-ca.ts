import { randomUUID } from "node:crypto";

import { TOrgRelayConfig } from "@app/db/schemas";

export type TOrgRelayCaRecord = TOrgRelayConfig;

export type TOrgRelayCaKeys = Omit<TOrgRelayCaRecord, "id" | "orgId" | "createdAt" | "updatedAt">;

// One org's relay client and server CAs (PKI and SSH), encrypted with the org's KMS data key.
export class OrgRelayCa {
  private constructor(
    private readonly idValue: string,
    private readonly orgIdValue: string,
    private readonly encryptedRelayPkiClientCaPrivateKeyValue: Buffer,
    private readonly encryptedRelayPkiClientCaCertificateValue: Buffer,
    private readonly encryptedRelayPkiClientCaCertificateChainValue: Buffer,
    private readonly encryptedRelayPkiServerCaPrivateKeyValue: Buffer,
    private readonly encryptedRelayPkiServerCaCertificateValue: Buffer,
    private readonly encryptedRelayPkiServerCaCertificateChainValue: Buffer,
    private readonly encryptedRelaySshClientCaPrivateKeyValue: Buffer,
    private readonly encryptedRelaySshClientCaPublicKeyValue: Buffer,
    private readonly encryptedRelaySshServerCaPrivateKeyValue: Buffer,
    private readonly encryptedRelaySshServerCaPublicKeyValue: Buffer,
    private readonly createdAtValue: Date,
    private readonly updatedAtValue: Date
  ) {}

  static create({ orgId, ...keys }: TOrgRelayCaKeys & { orgId: string }, now: Date = new Date()): OrgRelayCa {
    return OrgRelayCa.restore({ ...keys, id: randomUUID(), orgId, createdAt: now, updatedAt: now });
  }

  static restore(record: TOrgRelayCaRecord): OrgRelayCa {
    return new OrgRelayCa(
      record.id,
      record.orgId,
      record.encryptedRelayPkiClientCaPrivateKey,
      record.encryptedRelayPkiClientCaCertificate,
      record.encryptedRelayPkiClientCaCertificateChain,
      record.encryptedRelayPkiServerCaPrivateKey,
      record.encryptedRelayPkiServerCaCertificate,
      record.encryptedRelayPkiServerCaCertificateChain,
      record.encryptedRelaySshClientCaPrivateKey,
      record.encryptedRelaySshClientCaPublicKey,
      record.encryptedRelaySshServerCaPrivateKey,
      record.encryptedRelaySshServerCaPublicKey,
      record.createdAt,
      record.updatedAt
    );
  }

  get id(): string {
    return this.idValue;
  }

  get orgId(): string {
    return this.orgIdValue;
  }

  get encryptedRelayPkiClientCaPrivateKey(): Buffer {
    return this.encryptedRelayPkiClientCaPrivateKeyValue;
  }

  get encryptedRelayPkiClientCaCertificate(): Buffer {
    return this.encryptedRelayPkiClientCaCertificateValue;
  }

  get encryptedRelayPkiClientCaCertificateChain(): Buffer {
    return this.encryptedRelayPkiClientCaCertificateChainValue;
  }

  get encryptedRelayPkiServerCaPrivateKey(): Buffer {
    return this.encryptedRelayPkiServerCaPrivateKeyValue;
  }

  get encryptedRelayPkiServerCaCertificate(): Buffer {
    return this.encryptedRelayPkiServerCaCertificateValue;
  }

  get encryptedRelayPkiServerCaCertificateChain(): Buffer {
    return this.encryptedRelayPkiServerCaCertificateChainValue;
  }

  get encryptedRelaySshClientCaPrivateKey(): Buffer {
    return this.encryptedRelaySshClientCaPrivateKeyValue;
  }

  get encryptedRelaySshClientCaPublicKey(): Buffer {
    return this.encryptedRelaySshClientCaPublicKeyValue;
  }

  get encryptedRelaySshServerCaPrivateKey(): Buffer {
    return this.encryptedRelaySshServerCaPrivateKeyValue;
  }

  get encryptedRelaySshServerCaPublicKey(): Buffer {
    return this.encryptedRelaySshServerCaPublicKeyValue;
  }

  get createdAt(): Date {
    return this.createdAtValue;
  }

  get updatedAt(): Date {
    return this.updatedAtValue;
  }

  toJSON(): TOrgRelayCaRecord {
    return {
      id: this.idValue,
      orgId: this.orgIdValue,
      encryptedRelayPkiClientCaPrivateKey: this.encryptedRelayPkiClientCaPrivateKeyValue,
      encryptedRelayPkiClientCaCertificate: this.encryptedRelayPkiClientCaCertificateValue,
      encryptedRelayPkiClientCaCertificateChain: this.encryptedRelayPkiClientCaCertificateChainValue,
      encryptedRelayPkiServerCaPrivateKey: this.encryptedRelayPkiServerCaPrivateKeyValue,
      encryptedRelayPkiServerCaCertificate: this.encryptedRelayPkiServerCaCertificateValue,
      encryptedRelayPkiServerCaCertificateChain: this.encryptedRelayPkiServerCaCertificateChainValue,
      encryptedRelaySshClientCaPrivateKey: this.encryptedRelaySshClientCaPrivateKeyValue,
      encryptedRelaySshClientCaPublicKey: this.encryptedRelaySshClientCaPublicKeyValue,
      encryptedRelaySshServerCaPrivateKey: this.encryptedRelaySshServerCaPrivateKeyValue,
      encryptedRelaySshServerCaPublicKey: this.encryptedRelaySshServerCaPublicKeyValue,
      createdAt: this.createdAtValue,
      updatedAt: this.updatedAtValue
    };
  }
}
