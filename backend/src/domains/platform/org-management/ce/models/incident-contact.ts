import { randomUUID } from "node:crypto";

import { z } from "zod";

import { TIncidentContacts } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";

export type TIncidentContactRecord = TIncidentContacts;

const emailSchema = z.string().email();

// An address an org's security notices go to. That an org lists an address only once needs its other contacts, so
// the service checks it.
export class IncidentContact {
  private constructor(
    readonly id: string,
    readonly orgId: string,
    readonly email: string,
    private readonly createdAt: Date,
    private readonly updatedAt: Date
  ) {}

  static create({ orgId, email }: { orgId: string; email: string }, now: Date = new Date()): IncidentContact {
    const normalized = email.trim();
    if (!emailSchema.safeParse(normalized).success) {
      throw new RuleViolationError({ message: "Invalid incident contact email", name: "Incident contact email" });
    }
    return new IncidentContact(randomUUID(), orgId, normalized, now, now);
  }

  static restore({ id, orgId, email, createdAt, updatedAt }: TIncidentContactRecord): IncidentContact {
    return new IncidentContact(id, orgId, email, createdAt, updatedAt);
  }

  toJSON(): TIncidentContactRecord {
    return {
      id: this.id,
      orgId: this.orgId,
      email: this.email,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt
    };
  }
}
