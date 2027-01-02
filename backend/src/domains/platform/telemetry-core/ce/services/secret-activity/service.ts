import { logger } from "@app/lib/logger";
import { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";

import type { TTelemetryEvent } from "../../models/catalog";
import type { TSecretActivityCache } from "../dependencies";

export type TSecretActivityTotals = { numberOfSecretProcessed: number; numberOfSecretOperationsMade: number };

export type TSecretActivityService = {
  // Adds a secret read or write to the totals; other events are ignored. Never throws.
  countEvent(event: TTelemetryEvent): Promise<void>;
  // Everything counted since the last reset.
  getTotals(): Promise<TSecretActivityTotals>;
  reset(): Promise<void>;
};

// How many secrets a self-hosted instance handled, reported once a day with its instance stats.
export class SecretActivityService implements TSecretActivityService {
  constructor(private readonly secretActivityCache: TSecretActivityCache) {}

  async countEvent(event: TTelemetryEvent): Promise<void> {
    if (
      event.event !== TelemetryEventType.SecretPulled &&
      event.event !== TelemetryEventType.SecretCreated &&
      event.event !== TelemetryEventType.SecretUpdated &&
      event.event !== TelemetryEventType.SecretDeleted
    ) {
      return;
    }
    try {
      await this.secretActivityCache.add(event.properties.numberOfSecrets);
    } catch (error) {
      logger.error(error, "Failed to count telemetry secret activity");
    }
  }

  async getTotals(): Promise<TSecretActivityTotals> {
    const { secretsProcessed, operations } = await this.secretActivityCache.read();
    return { numberOfSecretProcessed: secretsProcessed, numberOfSecretOperationsMade: operations };
  }

  async reset(): Promise<void> {
    await this.secretActivityCache.reset();
  }
}
