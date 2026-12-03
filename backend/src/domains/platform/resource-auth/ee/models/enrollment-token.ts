import { createHash, randomBytes, randomUUID } from "node:crypto";

import { ResourceType } from "../../ce/models/resource-ref";

export type TEnrollmentTokenRecord = {
  id: string;
  orgId: string;
  bindingId: string;
  tokenHash: string;
  ttl: number;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
};

export const ENROLLMENT_TOKEN_TTL_SECONDS = 3600;

// Agent Vault proxies tokens are told apart from the rest by prefix.
const PREFIX: Record<ResourceType, string> = {
  [ResourceType.Gateway]: "gwe_",
  [ResourceType.Relay]: "gwe_",
  [ResourceType.Kmip]: "gwe_",
  [ResourceType.AgentVaultProxy]: "avp_"
};

// A single-use secret a resource presents once to enroll. Only the sha256 of it is stored.
export class EnrollmentToken {
  private constructor(
    private readonly idValue: string,
    private readonly orgIdValue: string,
    private readonly bindingIdValue: string,
    private readonly tokenHashValue: string,
    private readonly ttlValue: number,
    private readonly expiresAtValue: Date,
    private readonly createdAtValue: Date,
    private readonly updatedAtValue: Date
  ) {}

  static issue(
    { orgId, bindingId, resourceType }: { orgId: string; bindingId: string; resourceType: ResourceType },
    now: Date = new Date()
  ): { token: EnrollmentToken; plainToken: string } {
    const plainToken = `${PREFIX[resourceType]}${randomBytes(32).toString("base64url")}`;
    const token = EnrollmentToken.restore({
      id: randomUUID(),
      orgId,
      bindingId,
      tokenHash: EnrollmentToken.hash(plainToken),
      ttl: ENROLLMENT_TOKEN_TTL_SECONDS,
      expiresAt: new Date(now.getTime() + ENROLLMENT_TOKEN_TTL_SECONDS * 1000),
      createdAt: now,
      updatedAt: now
    });
    return { token, plainToken };
  }

  static restore({
    id,
    orgId,
    bindingId,
    tokenHash,
    ttl,
    expiresAt,
    createdAt,
    updatedAt
  }: TEnrollmentTokenRecord): EnrollmentToken {
    return new EnrollmentToken(id, orgId, bindingId, tokenHash, ttl, expiresAt, createdAt, updatedAt);
  }

  static hash(plainToken: string): string {
    return createHash("sha256").update(plainToken).digest("hex");
  }

  get id(): string {
    return this.idValue;
  }

  get orgId(): string {
    return this.orgIdValue;
  }

  get bindingId(): string {
    return this.bindingIdValue;
  }

  get tokenHash(): string {
    return this.tokenHashValue;
  }

  get ttl(): number {
    return this.ttlValue;
  }

  get expiresAt(): Date {
    return this.expiresAtValue;
  }

  get createdAt(): Date {
    return this.createdAtValue;
  }

  get updatedAt(): Date {
    return this.updatedAtValue;
  }

  isExpired(now: Date = new Date()): boolean {
    return this.expiresAtValue < now;
  }

  toJSON(): TEnrollmentTokenRecord {
    return {
      id: this.idValue,
      orgId: this.orgIdValue,
      bindingId: this.bindingIdValue,
      tokenHash: this.tokenHashValue,
      ttl: this.ttlValue,
      expiresAt: this.expiresAtValue,
      createdAt: this.createdAtValue,
      updatedAt: this.updatedAtValue
    };
  }
}
