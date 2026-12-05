import { randomUUID } from "node:crypto";

import { RuleViolationError, StateConflictError } from "@app/domains/lib/errors";

import { AlertTriggerType, MAX_CHANNELS_PER_ALERT } from "./enums";

export type TAlertCreator = { actorId: string | null; actorType: string };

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
  createdBy: TAlertCreator;
  // The alert's channels (alert_channel_memberships), in the order they were attached.
  channelIds: string[];
  createdAt: Date;
  updatedAt: Date;
};

export type TNewAlert = Omit<TAlertRecord, "id" | "enabled" | "createdAt" | "updatedAt" | "description"> & {
  description?: string | null;
  enabled?: boolean;
};

// Undefined leaves a field as it is.
export type TAlertChange = {
  name?: string;
  description?: string | null;
  condition?: unknown;
  enabled?: boolean;
};

// An alert on one resource type and event, delivering to its channels. Stored in alerts and alert_channel_memberships.
export class Alert {
  private constructor(private readonly record: TAlertRecord) {}

  static create(input: TNewAlert, now: Date = new Date()): Alert {
    Alert.assertChannelCount(input.channelIds.length);
    return new Alert({
      ...input,
      id: randomUUID(),
      description: input.description ?? null,
      enabled: input.enabled ?? true,
      channelIds: [...input.channelIds],
      createdAt: now,
      updatedAt: now
    });
  }

  static restore(record: TAlertRecord): Alert {
    return new Alert({ ...record, channelIds: [...record.channelIds] });
  }

  static assertChannelCount(count: number): void {
    if (count === 0) throw new RuleViolationError({ message: "At least one channel is required" });
    if (count > MAX_CHANNELS_PER_ALERT) {
      throw new RuleViolationError({
        message: `An alert can have at most ${MAX_CHANNELS_PER_ALERT} channels, and this would leave it with ${count}`
      });
    }
  }

  get id(): string {
    return this.record.id;
  }

  get orgId(): string {
    return this.record.orgId;
  }

  get projectId(): string | null {
    return this.record.projectId;
  }

  get resourceType(): string {
    return this.record.resourceType;
  }

  get resourceId(): string | null {
    return this.record.resourceId;
  }

  get eventType(): string {
    return this.record.eventType;
  }

  get triggerType(): AlertTriggerType {
    return this.record.triggerType;
  }

  get name(): string {
    return this.record.name;
  }

  get description(): string | null {
    return this.record.description;
  }

  get condition(): unknown {
    return this.record.condition;
  }

  get enabled(): boolean {
    return this.record.enabled;
  }

  get createdBy(): TAlertCreator {
    return this.record.createdBy;
  }

  get channelIds(): string[] {
    return [...this.record.channelIds];
  }

  get createdAt(): Date {
    return this.record.createdAt;
  }

  get updatedAt(): Date {
    return this.record.updatedAt;
  }

  isScopeWide(): boolean {
    return this.record.resourceId === null;
  }

  change(change: TAlertChange): void {
    if (change.name !== undefined) this.record.name = change.name;
    if (change.description !== undefined) this.record.description = change.description;
    if (change.condition !== undefined) this.record.condition = change.condition;
    if (change.enabled !== undefined) this.record.enabled = change.enabled;
  }

  replaceChannels(channelIds: string[]): void {
    Alert.assertChannelCount(channelIds.length);
    this.record.channelIds = [...channelIds];
  }

  // A save is planned from a read taken before its transaction, so it is refused if the alert changed since.
  assertUnchangedSince(updatedAt: Date): void {
    if (this.record.updatedAt.getTime() !== updatedAt.getTime()) {
      throw new StateConflictError({
        message: "This alert was changed while you were saving it. Reload and try again."
      });
    }
  }

  // For a resource recreated under a new id, so its alerts and their history follow it.
  moveTo(resourceId: string): void {
    this.record.resourceId = resourceId;
  }

  // For a resource recreated under a new id while the original stays. The caller copies the channels.
  copyTo(resourceId: string, channelIds: string[], now: Date = new Date()): Alert {
    return new Alert({
      ...this.record,
      id: randomUUID(),
      resourceId,
      channelIds: [...channelIds],
      createdAt: now,
      updatedAt: now
    });
  }

  toJSON(): TAlertRecord {
    return { ...this.record, channelIds: [...this.record.channelIds] };
  }
}
