import { randomUUID } from "node:crypto";

import { RuleViolationError, StateConflictError } from "@app/domains/lib/errors";

import { AlertTriggerType, MAX_CHANNELS_PER_ALERT } from "./enums";

export type TAlertRecord = {
  id: string;
  orgId: string;
  projectId: string | null;
  resourceType: string;
  // Null for a scope-wide alert, which covers every resource its condition matches.
  resourceId: string | null;
  eventType: string;
  triggerType: AlertTriggerType;
  name: string;
  description: string | null;
  condition: unknown;
  enabled: boolean;
  createdByActorId: string | null;
  createdByActorType: string;
  // alert_channel_memberships, in the order the channels were attached.
  channelIds: string[];
  // Set by the database; create() fills them with the current time until the store returns the written row.
  createdAt: Date;
  updatedAt: Date;
};

const assertChannelCount = (count: number) => {
  if (count === 0) throw new RuleViolationError({ message: "At least one channel is required" });
  if (count > MAX_CHANNELS_PER_ALERT) {
    throw new RuleViolationError({
      message: `An alert can have at most ${MAX_CHANNELS_PER_ALERT} channels, and this would leave it with ${count}`
    });
  }
};

// An alert on one resource type and event, delivering to its channels. Stored in alerts and alert_channel_memberships.
export class Alert {
  private constructor(
    readonly id: string,
    readonly orgId: string,
    readonly projectId: string | null,
    readonly resourceType: string,
    readonly resourceId: string | null,
    readonly eventType: string,
    readonly triggerType: AlertTriggerType,
    private currentName: string,
    private currentDescription: string | null,
    private currentCondition: unknown,
    private currentEnabled: boolean,
    readonly createdByActorId: string | null,
    readonly createdByActorType: string,
    private currentChannelIds: string[],
    readonly createdAt: Date,
    readonly updatedAt: Date
  ) {}

  static create(
    input: Omit<TAlertRecord, "id" | "description" | "enabled" | "createdAt" | "updatedAt"> & {
      description?: string | null;
      enabled?: boolean;
    }
  ): Alert {
    Alert.assertChannelCount(input.channelIds.length);
    const now = new Date();
    return Alert.restore({
      ...input,
      id: randomUUID(),
      description: input.description ?? null,
      enabled: input.enabled ?? true,
      createdAt: now,
      updatedAt: now
    });
  }

  static restore(record: TAlertRecord): Alert {
    return new Alert(
      record.id,
      record.orgId,
      record.projectId,
      record.resourceType,
      record.resourceId,
      record.eventType,
      record.triggerType,
      record.name,
      record.description,
      record.condition,
      record.enabled,
      record.createdByActorId,
      record.createdByActorType,
      [...record.channelIds],
      record.createdAt,
      record.updatedAt
    );
  }

  // Checked on the requested channel list before any channel is prepared, so a bad count fails first.
  static assertChannelCount(count: number): void {
    assertChannelCount(count);
  }

  get name(): string {
    return this.currentName;
  }

  get description(): string | null {
    return this.currentDescription;
  }

  get condition(): unknown {
    return this.currentCondition;
  }

  get enabled(): boolean {
    return this.currentEnabled;
  }

  get channelIds(): string[] {
    return [...this.currentChannelIds];
  }

  isScopeWide(): boolean {
    return this.resourceId === null;
  }

  rename(name: string): void {
    this.currentName = name;
  }

  describe(description: string | null): void {
    this.currentDescription = description;
  }

  // The caller parses the condition against the event's schema first.
  changeCondition(condition: unknown): void {
    this.currentCondition = condition;
  }

  enable(): void {
    this.currentEnabled = true;
  }

  disable(): void {
    this.currentEnabled = false;
  }

  replaceChannels(channelIds: string[]): void {
    assertChannelCount(channelIds.length);
    if (new Set(channelIds).size !== channelIds.length) {
      throw new RuleViolationError({ message: "A channel can only be attached to an alert once" });
    }
    this.currentChannelIds = [...channelIds];
  }

  // A save is planned from a read taken before its transaction, so it is refused if the alert changed since.
  assertUnchangedSince(updatedAt: Date): void {
    if (this.updatedAt.getTime() !== updatedAt.getTime()) {
      throw new StateConflictError({
        message: "This alert was changed while you were saving it. Reload and try again."
      });
    }
  }

  // For a resource recreated under a new id while the original stays. The caller copies the channels.
  copyTo(resourceId: string, channelIds: string[]): Alert {
    return Alert.create({ ...this.toJSON(), resourceId, channelIds });
  }

  toJSON(): TAlertRecord {
    return {
      id: this.id,
      orgId: this.orgId,
      projectId: this.projectId,
      resourceType: this.resourceType,
      resourceId: this.resourceId,
      eventType: this.eventType,
      triggerType: this.triggerType,
      name: this.currentName,
      description: this.currentDescription,
      condition: this.currentCondition,
      enabled: this.currentEnabled,
      createdByActorId: this.createdByActorId,
      createdByActorType: this.createdByActorType,
      channelIds: [...this.currentChannelIds],
      createdAt: this.createdAt,
      updatedAt: this.updatedAt
    };
  }
}
