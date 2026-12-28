import { randomUUID } from "node:crypto";

import { asDate } from "@app/lib/fn/dates";

// Stored in scim_events.eventType and shown to admins, so the values never change.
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

export type TScimEventRecord = {
  id: string;
  orgId: string;
  eventType?: string | null;
  event?: unknown;
  createdAt: Date;
  updatedAt: Date;
};

// One SCIM request an identity provider made to an org, kept so admins can see what their provider did.
export class ScimEvent {
  private constructor(
    readonly id: string,
    readonly orgId: string,
    private readonly type: string | null | undefined,
    private readonly payload: unknown,
    readonly createdAt: Date,
    private readonly updatedAt: Date
  ) {}

  static create(
    { orgId, eventType, event }: { orgId: string; eventType: ScimEventType; event: Record<string, unknown> },
    now: Date = new Date()
  ): ScimEvent {
    return new ScimEvent(randomUUID(), orgId, eventType, event, now, now);
  }

  static restore(record: TScimEventRecord): ScimEvent {
    return new ScimEvent(
      record.id,
      record.orgId,
      record.eventType,
      record.event,
      asDate(record.createdAt),
      asDate(record.updatedAt)
    );
  }

  get eventType(): string | null {
    return this.type ?? null;
  }

  get event(): unknown {
    return this.payload ?? null;
  }

  toJSON(): TScimEventRecord {
    return {
      id: this.id,
      orgId: this.orgId,
      eventType: this.type,
      event: this.payload,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt
    };
  }
}
