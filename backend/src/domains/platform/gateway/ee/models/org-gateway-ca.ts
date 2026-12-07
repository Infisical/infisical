import { randomUUID } from "node:crypto";

import { TOrgGatewayConfigV2 } from "@app/db/schemas";

export type TOrgGatewayCaRecord = TOrgGatewayConfigV2;

export type TOrgGatewayCaMaterial = Omit<TOrgGatewayCaRecord, "id" | "orgId" | "createdAt" | "updatedAt">;

// An org's gateway CA set: the root CA and the server and client CAs it signs, every field encrypted with the org's
// KMS data key. Services encrypt and decrypt; this only carries the ciphertext. Created once per org, never changed.
export class OrgGatewayCa {
  private constructor(
    private readonly idValue: string,
    private readonly orgIdValue: string,
    private readonly encryptedRootGatewayCaPrivateKeyValue: Buffer,
    private readonly encryptedRootGatewayCaCertificateValue: Buffer,
    private readonly encryptedGatewayServerCaPrivateKeyValue: Buffer,
    private readonly encryptedGatewayServerCaCertificateValue: Buffer,
    private readonly encryptedGatewayServerCaCertificateChainValue: Buffer,
    private readonly encryptedGatewayClientCaPrivateKeyValue: Buffer,
    private readonly encryptedGatewayClientCaCertificateValue: Buffer,
    private readonly encryptedGatewayClientCaCertificateChainValue: Buffer,
    private readonly createdAtValue: Date,
    private readonly updatedAtValue: Date
  ) {}

  static create(
    { orgId, ...material }: { orgId: string } & TOrgGatewayCaMaterial,
    now: Date = new Date()
  ): OrgGatewayCa {
    return OrgGatewayCa.restore({ id: randomUUID(), orgId, ...material, createdAt: now, updatedAt: now });
  }

  static restore({
    id,
    orgId,
    encryptedRootGatewayCaPrivateKey,
    encryptedRootGatewayCaCertificate,
    encryptedGatewayServerCaPrivateKey,
    encryptedGatewayServerCaCertificate,
    encryptedGatewayServerCaCertificateChain,
    encryptedGatewayClientCaPrivateKey,
    encryptedGatewayClientCaCertificate,
    encryptedGatewayClientCaCertificateChain,
    createdAt,
    updatedAt
  }: TOrgGatewayCaRecord): OrgGatewayCa {
    return new OrgGatewayCa(
      id,
      orgId,
      encryptedRootGatewayCaPrivateKey,
      encryptedRootGatewayCaCertificate,
      encryptedGatewayServerCaPrivateKey,
      encryptedGatewayServerCaCertificate,
      encryptedGatewayServerCaCertificateChain,
      encryptedGatewayClientCaPrivateKey,
      encryptedGatewayClientCaCertificate,
      encryptedGatewayClientCaCertificateChain,
      createdAt,
      updatedAt
    );
  }

  get id(): string {
    return this.idValue;
  }

  get orgId(): string {
    return this.orgIdValue;
  }

  get encryptedRootGatewayCaPrivateKey(): Buffer {
    return this.encryptedRootGatewayCaPrivateKeyValue;
  }

  get encryptedRootGatewayCaCertificate(): Buffer {
    return this.encryptedRootGatewayCaCertificateValue;
  }

  get encryptedGatewayServerCaPrivateKey(): Buffer {
    return this.encryptedGatewayServerCaPrivateKeyValue;
  }

  get encryptedGatewayServerCaCertificate(): Buffer {
    return this.encryptedGatewayServerCaCertificateValue;
  }

  get encryptedGatewayServerCaCertificateChain(): Buffer {
    return this.encryptedGatewayServerCaCertificateChainValue;
  }

  get encryptedGatewayClientCaPrivateKey(): Buffer {
    return this.encryptedGatewayClientCaPrivateKeyValue;
  }

  get encryptedGatewayClientCaCertificate(): Buffer {
    return this.encryptedGatewayClientCaCertificateValue;
  }

  get encryptedGatewayClientCaCertificateChain(): Buffer {
    return this.encryptedGatewayClientCaCertificateChainValue;
  }

  get createdAt(): Date {
    return this.createdAtValue;
  }

  get updatedAt(): Date {
    return this.updatedAtValue;
  }

  toJSON(): TOrgGatewayCaRecord {
    return {
      id: this.idValue,
      orgId: this.orgIdValue,
      encryptedRootGatewayCaPrivateKey: this.encryptedRootGatewayCaPrivateKeyValue,
      encryptedRootGatewayCaCertificate: this.encryptedRootGatewayCaCertificateValue,
      encryptedGatewayServerCaPrivateKey: this.encryptedGatewayServerCaPrivateKeyValue,
      encryptedGatewayServerCaCertificate: this.encryptedGatewayServerCaCertificateValue,
      encryptedGatewayServerCaCertificateChain: this.encryptedGatewayServerCaCertificateChainValue,
      encryptedGatewayClientCaPrivateKey: this.encryptedGatewayClientCaPrivateKeyValue,
      encryptedGatewayClientCaCertificate: this.encryptedGatewayClientCaCertificateValue,
      encryptedGatewayClientCaCertificateChain: this.encryptedGatewayClientCaCertificateChainValue,
      createdAt: this.createdAtValue,
      updatedAt: this.updatedAtValue
    };
  }
}
