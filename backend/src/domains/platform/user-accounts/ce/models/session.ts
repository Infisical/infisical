import { TAuthTokenSessions } from "@app/db/schemas";
import { asDate } from "@app/lib/fn/dates";

export type TSessionRecord = TAuthTokenSessions;

// A signed-in device: one row per user, IP and user agent. Signing out bumps accessVersion, which every access token
// carries, so they all stop working at once. refreshVersion moves on each refresh, so an old refresh token is spotted.
export class Session {
  private constructor(private readonly record: TSessionRecord) {}

  static restore(record: TSessionRecord): Session {
    return new Session({
      ...record,
      lastUsed: asDate(record.lastUsed),
      createdAt: asDate(record.createdAt),
      updatedAt: asDate(record.updatedAt)
    });
  }

  get id(): string {
    return this.record.id;
  }

  get userId(): string {
    return this.record.userId;
  }

  get userAgent(): string | null {
    return this.record.userAgent ?? null;
  }

  get accessVersion(): number {
    return this.record.accessVersion;
  }

  get refreshVersion(): number {
    return this.record.refreshVersion;
  }

  get lastUsed(): Date {
    return this.record.lastUsed;
  }

  get createdAt(): Date {
    return this.record.createdAt;
  }

  acceptsAccessVersion(accessVersion: number): boolean {
    return accessVersion === this.record.accessVersion;
  }

  isCurrentRefreshVersion(refreshVersion: number): boolean {
    return refreshVersion === this.record.refreshVersion;
  }

  toJSON(): TSessionRecord {
    return { ...this.record };
  }
}
