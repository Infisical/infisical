import { crypto } from "@app/lib/crypto/cryptography";

import { isRefusedSignIn, signInFailureHoldMs } from "./azure-kms-errors";

export type TAzureAccessTokenGrant = {
  accessToken: string;
  expiresInSeconds: number;
};

export type TAzureAccessTokenRequest = () => Promise<TAzureAccessTokenGrant>;

// Entra's default lifetime is 60 to 90 minutes, but a tenant policy can stretch it to a day. Reuse is capped so a
// credential removed in Entra stops working here within the hour whatever the tenant allows.
const MAX_REUSE_MS = 60 * 60 * 1000;
const EXPIRY_MARGIN_MS = 5 * 60 * 1000;
const MAX_ENTRIES = 500;

// Entra access tokens for Azure Key Vault KMS keys, kept for the process lifetime. A provider client is built for
// every wrap and unwrap, so without this every secret read on a project behind an Azure key would first sign in to
// Entra. One instance per process: saving a credential and using it must see the same entries.
export class AzureAccessTokenCache {
  private readonly tokens = new Map<string, { accessToken: string; reuseUntil: number }>();

  private readonly pending = new Map<string, Promise<string>>();

  private readonly heldFailures = new Map<string, { error: unknown; until: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  // The client secret is part of the key, so a token is only ever handed to a caller presenting the credential it
  // was issued for, and a changed secret never reuses the old token.
  static keyOf(credential: { tenantId: string; clientId: string; clientSecret: string; scope: string }): string {
    return crypto.nativeCrypto
      .createHash("sha256")
      .update(
        JSON.stringify([
          credential.tenantId.toLowerCase(),
          credential.clientId.toLowerCase(),
          credential.clientSecret,
          credential.scope
        ])
      )
      .digest("hex");
  }

  async get(key: string, requestToken: TAzureAccessTokenRequest): Promise<string> {
    const cached = this.tokens.get(key);
    if (cached) {
      this.tokens.delete(key);
      if (this.now() < cached.reuseUntil) {
        this.tokens.set(key, cached);
        return cached.accessToken;
      }
    }

    // After the token: a sign-in that could not be answered while a token is still good (saving the same credential
    // again and being throttled) must not fail the reads that token still serves.
    const held = this.heldFailures.get(key);
    if (held) {
      if (this.now() < held.until) throw held.error;
      this.heldFailures.delete(key);
    }

    return this.pending.get(key) ?? this.request(key, requestToken);
  }

  // Always asks Entra: saving a credential has to prove it works now, not that a token it once got is still alive.
  refresh(key: string, requestToken: TAzureAccessTokenRequest): Promise<string> {
    this.heldFailures.delete(key);
    return this.request(key, requestToken);
  }

  // Only if it is still the token that was refused: a slow caller must not throw away the one that replaced it.
  evict(key: string, accessToken: string): void {
    if (this.tokens.get(key)?.accessToken === accessToken) this.tokens.delete(key);
  }

  // Concurrent callers share one request. A failed request is never kept as a token. A request that refresh() has
  // since replaced still answers its own callers, but no longer decides what the cache holds: the newer answer does.
  private request(key: string, requestToken: TAzureAccessTokenRequest): Promise<string> {
    let request: Promise<string> | undefined;
    const isCurrent = () => this.pending.get(key) === request;
    request = Promise.resolve()
      .then(requestToken)
      .then(
        (grant) => {
          if (isCurrent()) this.store(key, grant);
          return grant.accessToken;
        },
        (error: unknown) => {
          if (isCurrent()) {
            if (isRefusedSignIn(error)) this.tokens.delete(key);
            const holdMs = signInFailureHoldMs(error);
            if (holdMs > 0) AzureAccessTokenCache.put(this.heldFailures, key, { error, until: this.now() + holdMs });
          }
          throw error;
        }
      )
      .finally(() => {
        if (isCurrent()) this.pending.delete(key);
      });
    this.pending.set(key, request);
    return request;
  }

  private store(key: string, grant: TAzureAccessTokenGrant): void {
    const lifetimeMs = grant.expiresInSeconds * 1000;
    if (!Number.isFinite(lifetimeMs) || lifetimeMs <= 2 * EXPIRY_MARGIN_MS) {
      this.tokens.delete(key);
      return;
    }
    const now = this.now();
    this.tokens.forEach((entry, entryKey) => {
      if (now >= entry.reuseUntil) this.tokens.delete(entryKey);
    });
    AzureAccessTokenCache.put(this.tokens, key, {
      accessToken: grant.accessToken,
      reuseUntil: now + Math.min(lifetimeMs - EXPIRY_MARGIN_MS, MAX_REUSE_MS)
    });
  }

  // Least recently used goes first: a hit re-inserts its entry.
  private static put<T>(entries: Map<string, T>, key: string, value: T): void {
    entries.delete(key);
    while (entries.size >= MAX_ENTRIES) {
      const oldest = entries.keys().next();
      if (oldest.done) break;
      entries.delete(oldest.value);
    }
    entries.set(key, value);
  }
}
