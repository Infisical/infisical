/* eslint-disable max-classes-per-file */

import { randomUUID } from "node:crypto";

import { TInstanceRelayConfig, TOrgRelayConfig } from "@app/db/schemas";

export type TInstanceRelayCaRecord = TInstanceRelayConfig;
export type TOrgRelayCaRecord = TOrgRelayConfig;

export type TInstanceRelayCaKeys = Omit<TInstanceRelayCaRecord, "id" | "createdAt" | "updatedAt">;
export type TOrgRelayCaKeys = Omit<TOrgRelayCaRecord, "id" | "orgId" | "createdAt" | "updatedAt">;

// Frozen: the instance holds one row under this id, and pods of the previous release read it by this id.
export const INSTANCE_RELAY_CA_ID = "00000000-0000-0000-0000-000000000000";

// The instance's relay PKI and SSH CAs, encrypted with the root KMS key. Org relay CAs chain to its org relay CA.
export class InstanceRelayCa {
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
    return InstanceRelayCa.restore({ ...keys, id: INSTANCE_RELAY_CA_ID, createdAt: now, updatedAt: now });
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
