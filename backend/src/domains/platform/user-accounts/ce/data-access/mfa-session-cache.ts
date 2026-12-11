import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { KeyStorePrefixes } from "@app/keystore/keystore";

import { MfaSession, TMfaSessionRecord } from "../models/mfa-session";
import { TMfaSessionCache } from "../services/dependencies";

// Key names and the JSON shape are frozen: pods of the previous release read and write the same entries during a
// rolling deploy.
export class MfaSessionCache implements TMfaSessionCache {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  async find(sessionId: string): Promise<MfaSession | null> {
    const data = await this.keyStore.getItem(KeyStorePrefixes.MfaSession(sessionId));
    return data ? MfaSession.restore(JSON.parse(data) as TMfaSessionRecord) : null;
  }

  async put(session: MfaSession, ttlInSeconds: number): Promise<void> {
    await this.keyStore.setItemWithExpiry(
      KeyStorePrefixes.MfaSession(session.id),
      ttlInSeconds,
      JSON.stringify(session.toJSON())
    );
  }

  async delete(sessionId: string): Promise<void> {
    await this.keyStore.deleteItem(KeyStorePrefixes.MfaSession(sessionId));
  }
}
