import { randomUUID } from "node:crypto";

import { crypto } from "@app/lib/crypto/cryptography";

export type TClientSecretRecord = {
  id: string;
  identityUAId: string;
  description: string;
  // The first characters of the secret, to find its row at login without hashing every secret of the client.
  clientSecretPrefix: string;
  clientSecretHash: string;
  clientSecretLastUsedAt: Date | null;
  clientSecretNumUses: number;
  // 0 for unlimited.
  clientSecretNumUsesLimit: number;
  // Seconds from creation; 0 never expires.
  clientSecretTTL: number;
  isClientSecretRevoked: boolean;
  createdAt: Date;
  updatedAt: Date;
};

// Why a matching client secret may not log in. reasonCode values are frozen: they reach the LOGIN_*_FAILED audit logs.
export type TClientSecretRefusal = { reasonCode: string; message: string };

const PREFIX_LENGTH = 4;

// Ten years: the most a client secret's TTL counts for, so expiry arithmetic cannot overflow.
export const MAX_CLIENT_SECRET_TTL_SECONDS = 315_360_000;

// One Universal Auth client secret. Only its hash is stored; the secret is shown once, when it is created.
export class ClientSecret {
  private constructor(private record: TClientSecretRecord) {}

  // A new random secret, hashed. The plain secret is returned once and never stored.
  static async generate(
    {
      universalAuthId,
      description,
      numUsesLimit,
      ttlSeconds,
      saltRounds
    }: { universalAuthId: string; description: string; numUsesLimit: number; ttlSeconds: number; saltRounds: number },
    now: Date = new Date()
  ): Promise<{ clientSecret: ClientSecret; secret: string }> {
    const secret = crypto.randomBytes(32).toString("hex");
    const clientSecretHash = await crypto.hashing().createHash(secret, saltRounds);
    return {
      secret,
      clientSecret: new ClientSecret({
        id: randomUUID(),
        identityUAId: universalAuthId,
        description,
        clientSecretPrefix: ClientSecret.prefixOf(secret),
        clientSecretHash,
        clientSecretLastUsedAt: null,
        clientSecretNumUses: 0,
        clientSecretNumUsesLimit: numUsesLimit,
        clientSecretTTL: ttlSeconds,
        isClientSecretRevoked: false,
        createdAt: now,
        updatedAt: now
      })
    };
  }

  static restore(record: TClientSecretRecord): ClientSecret {
    return new ClientSecret({ ...record, clientSecretLastUsedAt: record.clientSecretLastUsedAt ?? null });
  }

  static prefixOf(secret: string): string {
    return secret.slice(0, PREFIX_LENGTH);
  }

  get id(): string {
    return this.record.id;
  }

  get identityUAId(): string {
    return this.record.identityUAId;
  }

  get isRevoked(): boolean {
    return this.record.isClientSecretRevoked;
  }

  // Unlimited secrets only count uses for display, so their count may be debounced.
  get hasUsesLimit(): boolean {
    return Number(this.record.clientSecretNumUsesLimit) > 0;
  }

  // What the auth method change event and alerts call it.
  get displayName(): string {
    return this.record.description || this.record.clientSecretPrefix;
  }

  async matches(secret: string): Promise<boolean> {
    return crypto.hashing().compareHash(secret, this.record.clientSecretHash);
  }

  // Null while the secret may still log in. An expired or used up secret is revoked by the caller.
  findLoginRefusal(now: Date = new Date()): TClientSecretRefusal | null {
    const { clientSecretTTL, clientSecretNumUses, clientSecretNumUsesLimit, createdAt } = this.record;
    if (Number(clientSecretTTL) > 0 && now.getTime() > createdAt.getTime() + Number(clientSecretTTL) * 1000) {
      return { reasonCode: "client_secret_expired", message: "Access denied due to expired client secret" };
    }
    if (this.hasUsesLimit && Number(clientSecretNumUses) >= Number(clientSecretNumUsesLimit)) {
      return {
        reasonCode: "client_secret_usage_limit_reached",
        message: "Access denied due to client secret usage limit reached"
      };
    }
    return null;
  }

  revoke(): void {
    this.record = { ...this.record, isClientSecretRevoked: true };
  }

  toJSON(): TClientSecretRecord {
    return { ...this.record };
  }
}
