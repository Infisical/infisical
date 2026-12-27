import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";

import { StreamFilters, TStreamFiltersRecord } from "./stream-filters";

// Frozen: what reads show in place of a write-only credential, and what an update sends back to keep it.
export const MASKED_CREDENTIAL_VALUE = "******";

export enum LogProvider {
  Azure = "azure",
  Cribl = "cribl",
  Custom = "custom",
  Datadog = "datadog",
  Splunk = "splunk",
  SumoLogic = "sumo-logic"
}

export enum StreamMode {
  // One event per request, the legacy custom webhook behavior.
  Single = "single",
  // A JSON array of events per request.
  Batch = "batch"
}

export type TAuditLogStreamRecord = {
  id: string;
  orgId: string;
  provider: string;
  // The provider's credentials as JSON under the org's data key.
  encryptedCredentials: Buffer;
  streamMode: string;
  filters: TStreamFiltersRecord | null;
  failingSince: Date | null;
  lastDeliveryError: string | null;
  createdAt: Date;
  updatedAt: Date;
};

// What an update sends. A field left out keeps its value; null filters clear them.
export type TAuditLogStreamChange = {
  encryptedCredentials: Buffer;
  streamMode?: StreamMode;
  filters?: TStreamFiltersRecord | null;
};

// A destination an org's audit logs are delivered to, with the health of its delivery.
export class AuditLogStream {
  private constructor(
    private readonly idValue: string,
    private readonly orgIdValue: string,
    private readonly providerValue: string,
    private readonly encryptedCredentialsValue: Buffer,
    private readonly streamModeValue: string,
    private readonly filtersValue: StreamFilters,
    private readonly failingSinceValue: Date | null,
    private readonly lastDeliveryErrorValue: string | null,
    private readonly createdAtValue: Date,
    private readonly updatedAtValue: Date
  ) {}

  // Every new stream batches: single delivery is only for migrated custom and Cribl streams, until they upgrade.
  static create(
    {
      orgId,
      provider,
      encryptedCredentials,
      filters
    }: { orgId: string; provider: LogProvider; encryptedCredentials: Buffer; filters: TStreamFiltersRecord | null },
    now: Date = new Date()
  ): AuditLogStream {
    return new AuditLogStream(
      randomUUID(),
      orgId,
      provider,
      encryptedCredentials,
      StreamMode.Batch,
      StreamFilters.restore(filters),
      null,
      null,
      now,
      now
    );
  }

  static restore(record: TAuditLogStreamRecord): AuditLogStream {
    return new AuditLogStream(
      record.id,
      record.orgId,
      record.provider,
      record.encryptedCredentials,
      record.streamMode,
      StreamFilters.restore(record.filters),
      record.failingSince ?? null,
      record.lastDeliveryError ?? null,
      record.createdAt,
      record.updatedAt
    );
  }

  get id(): string {
    return this.idValue;
  }

  get orgId(): string {
    return this.orgIdValue;
  }

  get provider(): LogProvider {
    return this.providerValue as LogProvider;
  }

  get encryptedCredentials(): Buffer {
    return this.encryptedCredentialsValue;
  }

  get streamMode(): StreamMode {
    return this.streamModeValue as StreamMode;
  }

  get filters(): StreamFilters {
    return this.filtersValue;
  }

  get failingSince(): Date | null {
    return this.failingSinceValue;
  }

  get lastDeliveryError(): string | null {
    return this.lastDeliveryErrorValue;
  }

  // The provider is part of every stream route, so a request for another provider's stream is refused.
  assertProvider(provider: LogProvider): void {
    if (this.providerValue !== provider) {
      throw new RuleViolationError({
        message: `Audit Log Stream with ID '${this.idValue}' is not for provider '${provider}'`
      });
    }
  }

  // Single delivery can only be upgraded to batch, never the reverse, so a batch stream refuses single.
  assertModeChange(streamMode: StreamMode | undefined): void {
    if (streamMode === StreamMode.Single && this.streamModeValue === StreamMode.Batch) {
      throw new RuleViolationError({
        message: "Audit Log Stream cannot be switched from batch delivery back to single delivery"
      });
    }
  }

  // Restarts health tracking: the change may be what fixes a failing destination, so the next failure alerts again.
  reconfigure({ encryptedCredentials, streamMode, filters }: TAuditLogStreamChange): AuditLogStream {
    return new AuditLogStream(
      this.idValue,
      this.orgIdValue,
      this.providerValue,
      encryptedCredentials,
      streamMode || this.streamModeValue,
      filters === undefined ? this.filtersValue : StreamFilters.restore(filters),
      null,
      null,
      this.createdAtValue,
      this.updatedAtValue
    );
  }

  toJSON(): TAuditLogStreamRecord {
    return {
      id: this.idValue,
      orgId: this.orgIdValue,
      provider: this.providerValue,
      encryptedCredentials: this.encryptedCredentialsValue,
      streamMode: this.streamModeValue,
      filters: this.filtersValue.toJSON(),
      failingSince: this.failingSinceValue,
      lastDeliveryError: this.lastDeliveryErrorValue,
      createdAt: this.createdAtValue,
      updatedAt: this.updatedAtValue
    };
  }
}
