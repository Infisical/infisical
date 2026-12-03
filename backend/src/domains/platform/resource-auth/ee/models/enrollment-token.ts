import { createHash, randomBytes, randomUUID } from "node:crypto";

import { ResourceType } from "./resource-ref";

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
  private constructor(private readonly record: TEnrollmentTokenRecord) {}

  static issue(
    { orgId, bindingId, resourceType }: { orgId: string; bindingId: string; resourceType: ResourceType },
    now: Date = new Date()
  ): { token: EnrollmentToken; plainToken: string } {
    const plainToken = `${PREFIX[resourceType]}${randomBytes(32).toString("base64url")}`;
    const token = new EnrollmentToken({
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

  static restore(record: TEnrollmentTokenRecord): EnrollmentToken {
    return new EnrollmentToken({ ...record });
  }

  static hash(plainToken: string): string {
    return createHash("sha256").update(plainToken).digest("hex");
  }

  get id(): string {
    return this.record.id;
  }

  get orgId(): string {
    return this.record.orgId;
  }

  get bindingId(): string {
    return this.record.bindingId;
  }

  get tokenHash(): string {
    return this.record.tokenHash;
  }

  get ttl(): number {
    return this.record.ttl;
  }

  get expiresAt(): Date {
    return this.record.expiresAt;
  }

  get createdAt(): Date {
    return this.record.createdAt;
  }

  get updatedAt(): Date {
    return this.record.updatedAt;
  }

  isExpired(now: Date = new Date()): boolean {
    return this.record.expiresAt < now;
  }

  toJSON(): TEnrollmentTokenRecord {
    return { ...this.record };
  }
}
