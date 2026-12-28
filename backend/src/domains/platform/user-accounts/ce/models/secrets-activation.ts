import crypto from "node:crypto";

import { ms } from "@app/lib/ms";

export type TSecretsActivationRecord = {
  id: string;
  firstSecretCreatedAt?: Date | null;
  returnedAfterThreeDaysAt?: Date | null;
  returnedAfterSevenDaysAt?: Date | null;
  userId: string;
  orgId: string;
  createdAt: Date;
  updatedAt: Date;
};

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
  private constructor(
    readonly id: string,
    private firstSecretCreatedAt: Date | null | undefined,
    private returnedAfterThreeDaysAt: Date | null | undefined,
    private returnedAfterSevenDaysAt: Date | null | undefined,
    readonly userId: string,
    readonly orgId: string,
    private readonly createdAt: Date,
    private readonly updatedAt: Date
  ) {}

  // The first check is itself the user's first action, which also covers orgs that predate the feature.
  static start({ userId, orgId }: { userId: string; orgId: string }, now: Date = new Date()): SecretsActivation {
    return new SecretsActivation(crypto.randomUUID(), now, null, null, userId, orgId, now, now);
  }

  static restore(record: TSecretsActivationRecord): SecretsActivation {
    return new SecretsActivation(
      record.id,
      record.firstSecretCreatedAt,
      record.returnedAfterThreeDaysAt,
      record.returnedAfterSevenDaysAt,
      record.userId,
      record.orgId,
      record.createdAt,
      record.updatedAt
    );
  }

  get times(): TSecretsActivationTimes {
    return {
      firstSecretCreatedAt: this.firstSecretCreatedAt ?? null,
      returnedAfterThreeDaysAt: this.returnedAfterThreeDaysAt ?? null,
      returnedAfterSevenDaysAt: this.returnedAfterSevenDaysAt ?? null
    };
  }

  // Stamps the stage the user has just reached and returns it, or null when nothing is due. The seven-day nudge only
  // follows the three-day one, so it counts from that stamp.
  advance(now: Date = new Date()): TSecretsActivationStage | null {
    const { firstSecretCreatedAt, returnedAfterThreeDaysAt, returnedAfterSevenDaysAt } = this.times;
    if (!firstSecretCreatedAt) {
      this.firstSecretCreatedAt = now;
      return "FIRST_SECRET";
    }
    if (!returnedAfterThreeDaysAt) {
      if (now.getTime() - firstSecretCreatedAt.getTime() < FIRST_NUDGE_DELAY) return null;
      this.returnedAfterThreeDaysAt = now;
      return "THREE_DAYS";
    }
    if (!returnedAfterSevenDaysAt && now.getTime() - returnedAfterThreeDaysAt.getTime() >= SECOND_NUDGE_DELAY) {
      this.returnedAfterSevenDaysAt = now;
      return "SEVEN_DAYS";
    }
    return null;
  }

  toJSON(): TSecretsActivationRecord {
    return {
      id: this.id,
      firstSecretCreatedAt: this.firstSecretCreatedAt,
      returnedAfterThreeDaysAt: this.returnedAfterThreeDaysAt,
      returnedAfterSevenDaysAt: this.returnedAfterSevenDaysAt,
      userId: this.userId,
      orgId: this.orgId,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt
    };
  }
}
