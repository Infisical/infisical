import crypto from "node:crypto";

import { TUserSecretActivation } from "@app/db/schemas";
import { ms } from "@app/lib/ms";

export type TSecretsActivationRecord = TUserSecretActivation;

export type TSecretsActivationStage = "FIRST_SECRET" | "THREE_DAYS" | "SEVEN_DAYS";

export type TSecretsActivationTimes = {
  firstSecretCreatedAt: Date | null;
  returnedAfterThreeDaysAt: Date | null;
  returnedAfterSevenDaysAt: Date | null;
};

// Product constants, not deployment config: they don't vary per environment.
const FIRST_NUDGE_DELAY = ms("3d");
const SECOND_NUDGE_DELAY = ms("7d");

// Where a user stands in the secrets activation nudges for one org.
export class SecretsActivation {
  private constructor(private record: TSecretsActivationRecord) {}

  // The first check is itself the user's first action, which also covers orgs that predate the feature.
  static start({ userId, orgId }: { userId: string; orgId: string }, now: Date = new Date()): SecretsActivation {
    return new SecretsActivation({
      id: crypto.randomUUID(),
      userId,
      orgId,
      firstSecretCreatedAt: now,
      returnedAfterThreeDaysAt: null,
      returnedAfterSevenDaysAt: null,
      createdAt: now,
      updatedAt: now
    });
  }

  static restore(record: TSecretsActivationRecord): SecretsActivation {
    return new SecretsActivation({ ...record });
  }

  get id(): string {
    return this.record.id;
  }

  get userId(): string {
    return this.record.userId;
  }

  get orgId(): string {
    return this.record.orgId;
  }

  get times(): TSecretsActivationTimes {
    return {
      firstSecretCreatedAt: this.record.firstSecretCreatedAt ?? null,
      returnedAfterThreeDaysAt: this.record.returnedAfterThreeDaysAt ?? null,
      returnedAfterSevenDaysAt: this.record.returnedAfterSevenDaysAt ?? null
    };
  }

  // Stamps the stage the user has just reached and returns it, or null when nothing is due. The seven-day nudge only
  // follows the three-day one, so it counts from that stamp.
  advance(now: Date = new Date()): TSecretsActivationStage | null {
    const { firstSecretCreatedAt, returnedAfterThreeDaysAt, returnedAfterSevenDaysAt } = this.times;
    if (!firstSecretCreatedAt) {
      this.record = { ...this.record, firstSecretCreatedAt: now };
      return "FIRST_SECRET";
    }
    if (!returnedAfterThreeDaysAt) {
      if (now.getTime() - firstSecretCreatedAt.getTime() < FIRST_NUDGE_DELAY) return null;
      this.record = { ...this.record, returnedAfterThreeDaysAt: now };
      return "THREE_DAYS";
    }
    if (!returnedAfterSevenDaysAt && now.getTime() - returnedAfterThreeDaysAt.getTime() >= SECOND_NUDGE_DELAY) {
      this.record = { ...this.record, returnedAfterSevenDaysAt: now };
      return "SEVEN_DAYS";
    }
    return null;
  }

  toJSON(): TSecretsActivationRecord {
    return { ...this.record };
  }
}
