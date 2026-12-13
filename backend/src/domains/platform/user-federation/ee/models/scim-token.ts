import { randomUUID } from "node:crypto";

import { asDate } from "@app/lib/fn/dates";

export type TScimTokenRecord = {
  id: string;
  orgId: string;
  description: string;
  ttlDays: number;
  expiryNotificationSent?: boolean | null;
  createdAt: Date;
  updatedAt: Date;
};

const DAY_MS = 86400 * 1000;

// What an identity provider authenticates SCIM requests to an org with. The bearer token itself is a JWT signed over
// this record's id; nothing secret is stored.
export class ScimToken {
  private constructor(
    readonly id: string,
    readonly orgId: string,
    readonly description: string,
    private readonly ttl: number,
    private readonly expiryNotificationSent: boolean | null | undefined,
    private readonly issuedAt: Date,
    private readonly updatedAt: Date
  ) {}

  // ttlDays 0 never expires.
  static create(
    { orgId, description, ttlDays }: { orgId: string; description: string; ttlDays: number },
    now: Date = new Date()
  ): ScimToken {
    return new ScimToken(randomUUID(), orgId, description, ttlDays, false, now, now);
  }

  static restore(record: TScimTokenRecord): ScimToken {
    return new ScimToken(
      record.id,
      record.orgId,
      record.description,
      Number(record.ttlDays),
      record.expiryNotificationSent,
      asDate(record.createdAt),
      asDate(record.updatedAt)
    );
  }

  get ttlDays(): number {
    return this.ttl;
  }

  get createdAt(): Date {
    return this.issuedAt;
  }

  get expiresAt(): Date | null {
    if (this.ttl <= 0) return null;
    return new Date(this.issuedAt.getTime() + this.ttl * DAY_MS);
  }

  get isExpiryNotified(): boolean {
    return Boolean(this.expiryNotificationSent);
  }

  isExpired(now: Date = new Date()): boolean {
    const { expiresAt } = this;
    return expiresAt !== null && now > expiresAt;
  }

  // Another org's token reads as missing, so its id can't be confirmed by probing.
  belongsTo(orgId: string): boolean {
    return this.orgId === orgId;
  }

  toJSON(): TScimTokenRecord {
    return {
      id: this.id,
      orgId: this.orgId,
      description: this.description,
      ttlDays: this.ttl,
      expiryNotificationSent: this.expiryNotificationSent,
      createdAt: this.issuedAt,
      updatedAt: this.updatedAt
    };
  }
}
