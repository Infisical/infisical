import { TInstanceRelayConfig } from "@app/db/schemas";

export type TInstanceRelayCaRecord = TInstanceRelayConfig;

export type TInstanceRelayCaKeys = Omit<TInstanceRelayCaRecord, "id" | "createdAt" | "updatedAt">;

// The instance's relay PKI and SSH CAs, encrypted with the root KMS key. Org relay CAs chain to its org relay CA.
export class InstanceRelayCa {
  // Frozen: the instance holds one row under this id, and pods of the previous release read it by this id.
  static readonly ID = "00000000-0000-0000-0000-000000000000";

  private constructor(
    private readonly idValue: string,
    private readonly encryptedRootRelayPkiCaPrivateKeyValue: Buffer,
    private readonly encryptedRootRelayPkiCaCertificateValue: Buffer,
    private readonly encryptedInstanceRelayPkiCaPrivateKeyValue: Buffer,
    private readonly encryptedInstanceRelayPkiCaCertificateValue: Buffer,
    private readonly encryptedInstanceRelayPkiCaCertificateChainValue: Buffer,
    private readonly encryptedInstanceRelayPkiClientCaPrivateKeyValue: Buffer,
    private readonly encryptedInstanceRelayPkiClientCaCertificateValue: Buffer,
    private readonly encryptedInstanceRelayPkiClientCaCertificateChainValue: Buffer,
    private readonly encryptedInstanceRelayPkiServerCaPrivateKeyValue: Buffer,
    private readonly encryptedInstanceRelayPkiServerCaCertificateValue: Buffer,
    private readonly encryptedInstanceRelayPkiServerCaCertificateChainValue: Buffer,
    private readonly encryptedOrgRelayPkiCaPrivateKeyValue: Buffer,
    private readonly encryptedOrgRelayPkiCaCertificateValue: Buffer,
    private readonly encryptedOrgRelayPkiCaCertificateChainValue: Buffer,
    private readonly encryptedInstanceRelaySshClientCaPrivateKeyValue: Buffer,
    private readonly encryptedInstanceRelaySshClientCaPublicKeyValue: Buffer,
    private readonly encryptedInstanceRelaySshServerCaPrivateKeyValue: Buffer,
    private readonly encryptedInstanceRelaySshServerCaPublicKeyValue: Buffer,
    private readonly createdAtValue: Date,
    private readonly updatedAtValue: Date
  ) {}

  static create(keys: TInstanceRelayCaKeys, now: Date = new Date()): InstanceRelayCa {
    return InstanceRelayCa.restore({ ...keys, id: InstanceRelayCa.ID, createdAt: now, updatedAt: now });
  }

  static restore(record: TInstanceRelayCaRecord): InstanceRelayCa {
    return new InstanceRelayCa(
      record.id,
      record.encryptedRootRelayPkiCaPrivateKey,
      record.encryptedRootRelayPkiCaCertificate,
      record.encryptedInstanceRelayPkiCaPrivateKey,
      record.encryptedInstanceRelayPkiCaCertificate,
      record.encryptedInstanceRelayPkiCaCertificateChain,
      record.encryptedInstanceRelayPkiClientCaPrivateKey,
      record.encryptedInstanceRelayPkiClientCaCertificate,
      record.encryptedInstanceRelayPkiClientCaCertificateChain,
      record.encryptedInstanceRelayPkiServerCaPrivateKey,
      record.encryptedInstanceRelayPkiServerCaCertificate,
      record.encryptedInstanceRelayPkiServerCaCertificateChain,
      record.encryptedOrgRelayPkiCaPrivateKey,
      record.encryptedOrgRelayPkiCaCertificate,
      record.encryptedOrgRelayPkiCaCertificateChain,
      record.encryptedInstanceRelaySshClientCaPrivateKey,
      record.encryptedInstanceRelaySshClientCaPublicKey,
      record.encryptedInstanceRelaySshServerCaPrivateKey,
      record.encryptedInstanceRelaySshServerCaPublicKey,
      record.createdAt,
      record.updatedAt
    );
  }

  get id(): string {
    return this.idValue;
  }

  get encryptedRootRelayPkiCaPrivateKey(): Buffer {
    return this.encryptedRootRelayPkiCaPrivateKeyValue;
  }

  get encryptedRootRelayPkiCaCertificate(): Buffer {
    return this.encryptedRootRelayPkiCaCertificateValue;
  }

  get encryptedInstanceRelayPkiCaPrivateKey(): Buffer {
    return this.encryptedInstanceRelayPkiCaPrivateKeyValue;
  }

  get encryptedInstanceRelayPkiCaCertificate(): Buffer {
    return this.encryptedInstanceRelayPkiCaCertificateValue;
  }

  get encryptedInstanceRelayPkiCaCertificateChain(): Buffer {
    return this.encryptedInstanceRelayPkiCaCertificateChainValue;
  }

  get encryptedInstanceRelayPkiClientCaPrivateKey(): Buffer {
    return this.encryptedInstanceRelayPkiClientCaPrivateKeyValue;
  }

  get encryptedInstanceRelayPkiClientCaCertificate(): Buffer {
    return this.encryptedInstanceRelayPkiClientCaCertificateValue;
  }

  get encryptedInstanceRelayPkiClientCaCertificateChain(): Buffer {
    return this.encryptedInstanceRelayPkiClientCaCertificateChainValue;
  }

  get encryptedInstanceRelayPkiServerCaPrivateKey(): Buffer {
    return this.encryptedInstanceRelayPkiServerCaPrivateKeyValue;
  }

  get encryptedInstanceRelayPkiServerCaCertificate(): Buffer {
    return this.encryptedInstanceRelayPkiServerCaCertificateValue;
  }

  get encryptedInstanceRelayPkiServerCaCertificateChain(): Buffer {
    return this.encryptedInstanceRelayPkiServerCaCertificateChainValue;
  }

  get encryptedOrgRelayPkiCaPrivateKey(): Buffer {
    return this.encryptedOrgRelayPkiCaPrivateKeyValue;
  }

  get encryptedOrgRelayPkiCaCertificate(): Buffer {
    return this.encryptedOrgRelayPkiCaCertificateValue;
  }

  get encryptedOrgRelayPkiCaCertificateChain(): Buffer {
    return this.encryptedOrgRelayPkiCaCertificateChainValue;
  }

  get encryptedInstanceRelaySshClientCaPrivateKey(): Buffer {
    return this.encryptedInstanceRelaySshClientCaPrivateKeyValue;
  }

  get encryptedInstanceRelaySshClientCaPublicKey(): Buffer {
    return this.encryptedInstanceRelaySshClientCaPublicKeyValue;
  }

  get encryptedInstanceRelaySshServerCaPrivateKey(): Buffer {
    return this.encryptedInstanceRelaySshServerCaPrivateKeyValue;
  }

  get encryptedInstanceRelaySshServerCaPublicKey(): Buffer {
    return this.encryptedInstanceRelaySshServerCaPublicKeyValue;
  }

  get createdAt(): Date {
    return this.createdAtValue;
  }

  get updatedAt(): Date {
    return this.updatedAtValue;
  }

  toJSON(): TInstanceRelayCaRecord {
    return {
      id: this.idValue,
      encryptedRootRelayPkiCaPrivateKey: this.encryptedRootRelayPkiCaPrivateKeyValue,
      encryptedRootRelayPkiCaCertificate: this.encryptedRootRelayPkiCaCertificateValue,
      encryptedInstanceRelayPkiCaPrivateKey: this.encryptedInstanceRelayPkiCaPrivateKeyValue,
      encryptedInstanceRelayPkiCaCertificate: this.encryptedInstanceRelayPkiCaCertificateValue,
      encryptedInstanceRelayPkiCaCertificateChain: this.encryptedInstanceRelayPkiCaCertificateChainValue,
      encryptedInstanceRelayPkiClientCaPrivateKey: this.encryptedInstanceRelayPkiClientCaPrivateKeyValue,
      encryptedInstanceRelayPkiClientCaCertificate: this.encryptedInstanceRelayPkiClientCaCertificateValue,
      encryptedInstanceRelayPkiClientCaCertificateChain: this.encryptedInstanceRelayPkiClientCaCertificateChainValue,
      encryptedInstanceRelayPkiServerCaPrivateKey: this.encryptedInstanceRelayPkiServerCaPrivateKeyValue,
      encryptedInstanceRelayPkiServerCaCertificate: this.encryptedInstanceRelayPkiServerCaCertificateValue,
      encryptedInstanceRelayPkiServerCaCertificateChain: this.encryptedInstanceRelayPkiServerCaCertificateChainValue,
      encryptedOrgRelayPkiCaPrivateKey: this.encryptedOrgRelayPkiCaPrivateKeyValue,
      encryptedOrgRelayPkiCaCertificate: this.encryptedOrgRelayPkiCaCertificateValue,
      encryptedOrgRelayPkiCaCertificateChain: this.encryptedOrgRelayPkiCaCertificateChainValue,
      encryptedInstanceRelaySshClientCaPrivateKey: this.encryptedInstanceRelaySshClientCaPrivateKeyValue,
      encryptedInstanceRelaySshClientCaPublicKey: this.encryptedInstanceRelaySshClientCaPublicKeyValue,
      encryptedInstanceRelaySshServerCaPrivateKey: this.encryptedInstanceRelaySshServerCaPrivateKeyValue,
      encryptedInstanceRelaySshServerCaPublicKey: this.encryptedInstanceRelaySshServerCaPublicKeyValue,
      createdAt: this.createdAtValue,
      updatedAt: this.updatedAtValue
    };
  }
}
