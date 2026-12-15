import { asDate } from "@app/lib/fn/dates";

export type TSessionRecord = {
  id: string;
  ip: string;
  userAgent?: string | null;
  refreshVersion: number;
  accessVersion: number;
  lastUsed: Date;
  createdAt: Date;
  updatedAt: Date;
  userId: string;
};

// A signed-in device: one row per user, IP and user agent. Signing out bumps accessVersion, which every access token
// carries, so they all stop working at once. refreshVersion moves on each refresh, so an old refresh token is spotted.
export class Session {
  private constructor(
    readonly id: string,
    private readonly ip: string,
    private readonly agent: string | null | undefined,
    readonly refreshVersion: number,
    readonly accessVersion: number,
    readonly lastUsed: Date,
    readonly createdAt: Date,
    private readonly updatedAt: Date,
    readonly userId: string
  ) {}

  static restore(record: TSessionRecord): Session {
    return new Session(
      record.id,
      record.ip,
      record.userAgent,
      record.refreshVersion,
      record.accessVersion,
      asDate(record.lastUsed),
      asDate(record.createdAt),
      asDate(record.updatedAt),
      record.userId
    );
  }

  get userAgent(): string | null {
    return this.agent ?? null;
  }

  acceptsAccessVersion(accessVersion: number): boolean {
    return accessVersion === this.accessVersion;
  }

  isCurrentRefreshVersion(refreshVersion: number): boolean {
    return refreshVersion === this.refreshVersion;
  }

  toJSON(): TSessionRecord {
    return {
      id: this.id,
      ip: this.ip,
      userAgent: this.agent,
      refreshVersion: this.refreshVersion,
      accessVersion: this.accessVersion,
      lastUsed: this.lastUsed,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      userId: this.userId
    };
  }
}
