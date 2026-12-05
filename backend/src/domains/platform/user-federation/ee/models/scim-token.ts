import { randomUUID } from "node:crypto";

import { TScimTokens } from "@app/db/schemas";
import { asDate } from "@app/lib/fn/dates";

export type TScimTokenRecord = TScimTokens;

const DAY_MS = 86400 * 1000;

// What an identity provider authenticates SCIM requests to an org with. The bearer token itself is a JWT signed over
// this record's id; nothing secret is stored.
export class ScimToken {
  private constructor(private record: TScimTokenRecord) {}

  // ttlDays 0 never expires.
  static create(
    { orgId, description, ttlDays }: { orgId: string; description: string; ttlDays: number },
    now: Date = new Date()
  ): ScimToken {
    return new ScimToken({
      id: randomUUID(),
      orgId,
      description,
      ttlDays,
      expiryNotificationSent: false,
      createdAt: now,
      updatedAt: now
    });
  }

  static restore(record: TScimTokenRecord): ScimToken {
    return new ScimToken({
      ...record,
      ttlDays: Number(record.ttlDays),
      createdAt: asDate(record.createdAt),
      updatedAt: asDate(record.updatedAt)
    });
  }

  get id(): string {
    return this.record.id;
  }

  get orgId(): string {
    return this.record.orgId;
  }

  get description(): string {
    return this.record.description;
  }

  get ttlDays(): number {
    return this.record.ttlDays;
  }

  get createdAt(): Date {
    return this.record.createdAt;
  }

  get expiresAt(): Date | null {
    if (this.record.ttlDays <= 0) return null;
    return new Date(this.record.createdAt.getTime() + this.record.ttlDays * DAY_MS);
  }

  get isExpiryNotified(): boolean {
    return Boolean(this.record.expiryNotificationSent);
  }

  isExpired(now: Date = new Date()): boolean {
    const { expiresAt } = this;
    return expiresAt !== null && now > expiresAt;
  }

  // Another org's token reads as missing, so its id can't be confirmed by probing.
  belongsTo(orgId: string): boolean {
    return this.record.orgId === orgId;
  }

  toJSON(): TScimTokenRecord {
    return { ...this.record };
  }
}
