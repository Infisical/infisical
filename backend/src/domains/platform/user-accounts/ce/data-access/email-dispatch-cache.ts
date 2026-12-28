import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { KeyStorePrefixes, KeyStoreTtls } from "@app/keystore/keystore";

import { EmailDispatchPurpose } from "../models/email-dispatch";
import { TEmailDispatchCache, TEmailDispatchMailbox } from "../services/dependencies";

// The key store answers -2 for a missing key and -1 for one with no expiry.
const KEY_ABSENT = -2;
const OVER_LIMIT = -1;

// Key names and TTLs are frozen: pods of the previous release read and write the same entries during a rolling deploy.
export class EmailDispatchCache implements TEmailDispatchCache {
  readonly cooldownSeconds = KeyStoreTtls.EmailDispatchCooldownInSeconds;

  constructor(private readonly keyStore: TDomainKeyStore) {}

  async findCooldownRemaining({ purpose, mailboxHash }: TEmailDispatchMailbox): Promise<number | null> {
    const remaining = await this.keyStore.ttl(KeyStorePrefixes.EmailDispatchCooldown(purpose, mailboxHash));
    return remaining === KEY_ABSENT ? null : remaining;
  }

  async startCooldown({ purpose, mailboxHash }: TEmailDispatchMailbox): Promise<boolean> {
    const acquired = await this.keyStore.setItemWithExpiryNX(
      KeyStorePrefixes.EmailDispatchCooldown(purpose, mailboxHash),
      this.cooldownSeconds,
      "1"
    );
    return Boolean(acquired);
  }

  async takeSendAllowance({
    purpose,
    mailboxHash,
    limit
  }: TEmailDispatchMailbox & { limit: number }): Promise<boolean> {
    const count = await this.keyStore.incrementByAndRefreshExpiryIfUnderLimit(
      KeyStorePrefixes.EmailDispatchMailboxSends(purpose, mailboxHash),
      limit,
      KeyStoreTtls.EmailDispatchMailboxWindowInSeconds
    );
    return count !== OVER_LIMIT;
  }

  async clearMailbox({ purpose, mailboxHash }: TEmailDispatchMailbox): Promise<void> {
    await this.keyStore.deleteItemsByKeyIn([
      KeyStorePrefixes.EmailDispatchCooldown(purpose, mailboxHash),
      KeyStorePrefixes.EmailDispatchMailboxSends(purpose, mailboxHash)
    ]);
  }

  async probeDistinct({
    purpose,
    sourceHash,
    mailboxHash
  }: {
    purpose: EmailDispatchPurpose;
    sourceHash: string;
    mailboxHash: string;
  }): Promise<{ isNewSource: boolean; isNewMailbox: boolean }> {
    const ttl = KeyStoreTtls.EmailDispatchAbuseProbeInSeconds;
    const window = Math.floor(Date.now() / (ttl * 1000));

    const [isNewSource, isNewMailbox] = await Promise.all([
      this.keyStore.probeDistinctMember(KeyStorePrefixes.EmailDispatchSourceProbe(purpose, window), sourceHash, ttl),
      this.keyStore.probeDistinctMember(KeyStorePrefixes.EmailDispatchMailboxProbe(purpose, window), mailboxHash, ttl)
    ]);
    return { isNewSource, isNewMailbox };
  }
}
