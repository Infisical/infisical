import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { KeyStorePrefixes } from "@app/keystore/keystore";
import { crypto } from "@app/lib/crypto";

import { TSamlAssertionReplayCache } from "../services/dependencies";

// The key and value are frozen: pods of the previous release claim the same assertions during a rolling deploy, and a
// different key would let one replay through each.
export class SamlAssertionReplayCache implements TSamlAssertionReplayCache {
  constructor(private readonly keyStore: Pick<TDomainKeyStore, "setItemWithExpiryNX">) {}

  async claim({
    samlConfigId,
    assertionId,
    ttlSeconds
  }: {
    samlConfigId: string;
    assertionId: string;
    ttlSeconds: number;
  }): Promise<{ claimed: boolean; assertionIdHash: string }> {
    const assertionIdHash = crypto.nativeCrypto.createHash("sha256").update(assertionId).digest("hex");
    const claimed = await this.keyStore.setItemWithExpiryNX(
      KeyStorePrefixes.SamlAssertionReplay(samlConfigId, assertionIdHash),
      ttlSeconds,
      "1"
    );
    return { claimed: Boolean(claimed), assertionIdHash };
  }
}
