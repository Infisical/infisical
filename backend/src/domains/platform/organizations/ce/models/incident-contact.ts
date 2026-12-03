import crypto from "node:crypto";

import { TIncidentContacts } from "@app/db/schemas";

export type TIncidentContactRecord = TIncidentContacts;

// An address that hears about security incidents in the org.
export class IncidentContact {
  private constructor(private readonly record: TIncidentContactRecord) {}

  static create({ orgId, email }: { orgId: string; email: string }, now: Date = new Date()): IncidentContact {
    return new IncidentContact({ id: crypto.randomUUID(), orgId, email, createdAt: now, updatedAt: now });
  }

  static restore(record: TIncidentContactRecord): IncidentContact {
    return new IncidentContact(record);
  }

  get id(): string {
    return this.record.id;
  }

  get orgId(): string {
    return this.record.orgId;
  }

  get email(): string {
    return this.record.email;
  }

  toJSON(): TIncidentContactRecord {
    return { ...this.record };
  }
}
