import { randomUUID } from "node:crypto";

import { TScimEvents } from "@app/db/schemas";
import { asDate } from "@app/lib/fn/dates";

// The legacy ScimEvent enum's values, stored in scim_events.eventType and shown to admins, so they never change.
export enum ScimEventType {
  LIST_USERS = "list-users",
  GET_USER = "get-user",
  CREATE_USER = "create-user",
  UPDATE_USER = "update-user",
  REPLACE_USER = "replace-user",
  DELETE_USER = "delete-user",

  LIST_GROUPS = "list-groups",
  GET_GROUP = "get-group",
  CREATE_GROUP = "create-group",
  UPDATE_GROUP = "update-group",
  REPLACE_GROUP = "replace-group",
  DELETE_GROUP = "delete-group"
}

export type TScimEventRecord = TScimEvents;

// One SCIM request an identity provider made to an org, kept so admins can see what their provider did.
export class ScimEvent {
  private constructor(private readonly record: TScimEventRecord) {}

  static create(
    { orgId, eventType, event }: { orgId: string; eventType: ScimEventType; event: Record<string, unknown> },
    now: Date = new Date()
  ): ScimEvent {
    return new ScimEvent({ id: randomUUID(), orgId, eventType, event, createdAt: now, updatedAt: now });
  }

  static restore(record: TScimEventRecord): ScimEvent {
    return new ScimEvent({ ...record, createdAt: asDate(record.createdAt), updatedAt: asDate(record.updatedAt) });
  }

  get id(): string {
    return this.record.id;
  }

  get orgId(): string {
    return this.record.orgId;
  }

  get eventType(): string | null {
    return this.record.eventType ?? null;
  }

  get event(): unknown {
    return this.record.event ?? null;
  }

  get createdAt(): Date {
    return this.record.createdAt;
  }

  toJSON(): TScimEventRecord {
    return { ...this.record };
  }
}
