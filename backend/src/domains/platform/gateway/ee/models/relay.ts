import { randomUUID } from "node:crypto";

import { TRelays } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";

export type TRelayRecord = TRelays;

// A relay routes traffic between gateways and clients. An instance relay (no orgId) is shared by every org; an org
// relay belongs to one.
export class Relay {
  // A relay whose last heartbeat is older than this is reported to its admins as possibly offline.
  static readonly HEARTBEAT_STALE_AFTER_MS = 60 * 60 * 1000;

  private constructor(
    private readonly idValue: string,
    private readonly orgIdValue: string | null,
    private readonly identityIdValue: string | null,
    private readonly nameValue: string,
    private readonly hostValue: string,
    private readonly heartbeatValue: Date | null,
    private readonly healthAlertedAtValue: Date | null,
    private readonly tokenVersionValue: number,
    private readonly createdAtValue: Date,
    private readonly updatedAtValue: Date
  ) {}

  static create(
    {
      name,
      host,
      orgId,
      identityId = null
    }: { name: string; host: string; orgId: string | null; identityId?: string | null },
    now: Date = new Date()
  ): Relay {
    if (!name) throw new RuleViolationError({ message: "Relay name is required" });
    if (!host) throw new RuleViolationError({ message: "Relay host is required" });
    return new Relay(randomUUID(), orgId, identityId, name, host, null, null, 0, now, now);
  }

  static restore({
    id,
    orgId,
    identityId,
    name,
    host,
    heartbeat,
    healthAlertedAt,
    tokenVersion,
    createdAt,
    updatedAt
  }: TRelayRecord): Relay {
    return new Relay(
      id,
      orgId ?? null,
      identityId ?? null,
      name,
      host,
      heartbeat ?? null,
      healthAlertedAt ?? null,
      tokenVersion,
      createdAt,
      updatedAt
    );
  }

  get id(): string {
    return this.idValue;
  }

  get orgId(): string | null {
    return this.orgIdValue;
  }

  get identityId(): string | null {
    return this.identityIdValue;
  }

  get name(): string {
    return this.nameValue;
  }

  get host(): string {
    return this.hostValue;
  }

  get heartbeat(): Date | null {
    return this.heartbeatValue;
  }

  get healthAlertedAt(): Date | null {
    return this.healthAlertedAtValue;
  }

  get tokenVersion(): number {
    return this.tokenVersionValue;
  }

  get createdAt(): Date {
    return this.createdAtValue;
  }

  get updatedAt(): Date {
    return this.updatedAtValue;
  }

  isInstanceRelay(): boolean {
    return this.orgIdValue === null;
  }

  // Stale once the heartbeat is over an hour old, until an alert is sent; a newer heartbeat that goes stale again
  // re-arms it.
  isHeartbeatStale(now: Date = new Date()): boolean {
    if (!this.heartbeatValue) return false;
    if (this.heartbeatValue.getTime() >= now.getTime() - Relay.HEARTBEAT_STALE_AFTER_MS) return false;
    return !this.healthAlertedAtValue || this.healthAlertedAtValue.getTime() < this.heartbeatValue.getTime();
  }

  toJSON(): TRelayRecord {
    return {
      id: this.idValue,
      orgId: this.orgIdValue,
      identityId: this.identityIdValue,
      name: this.nameValue,
      host: this.hostValue,
      heartbeat: this.heartbeatValue,
      healthAlertedAt: this.healthAlertedAtValue,
      tokenVersion: this.tokenVersionValue,
      createdAt: this.createdAtValue,
      updatedAt: this.updatedAtValue
    };
  }
}
