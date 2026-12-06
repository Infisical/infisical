import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { KeyStorePrefixes, KeyStoreTtls } from "@app/keystore/keystore";

import { TRefreshGraceCache } from "../services/dependencies";

// Key names are frozen: pods of the previous release read and write the same entries during a rolling deploy.
export class RefreshGraceCache implements TRefreshGraceCache {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  async holdPending({
    sessionId,
    refreshVersion,
    accessVersion
  }: {
    sessionId: string;
    refreshVersion: number;
    accessVersion: number;
  }): Promise<void> {
    await this.keyStore.setItemWithExpiry(
      KeyStorePrefixes.RefreshTokenGrace(sessionId, refreshVersion),
      KeyStoreTtls.RefreshTokenGracePendingInSeconds,
      String(accessVersion)
    );
  }

  async settle({
    sessionId,
    refreshVersion,
    accessVersion
  }: {
    sessionId: string;
    refreshVersion: number;
    accessVersion: number;
  }): Promise<void> {
    await this.keyStore.setItemWithExpiry(
      KeyStorePrefixes.RefreshTokenGrace(sessionId, refreshVersion),
      KeyStoreTtls.RefreshTokenGraceInSeconds,
      String(accessVersion)
    );
  }

  async findAccessVersion({
    sessionId,
    refreshVersion
  }: {
    sessionId: string;
    refreshVersion: number;
  }): Promise<number | null> {
    const value = await this.keyStore.getItemPrimary(KeyStorePrefixes.RefreshTokenGrace(sessionId, refreshVersion));
    return value === null ? null : Number(value);
  }
}
