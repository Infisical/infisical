import { createHash } from "node:crypto";

import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { KeyStorePrefixes } from "@app/keystore/keystore";

import { TSamlAssertionReplayCache } from "../services/dependencies";

// Uses KeyStorePrefixes and the "1" value verbatim: legacy SAML login claims the same keys, and pods of either kind
// share the claims during a rolling deploy, so a different key or value would let a replay through.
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
    const assertionIdHash = createHash("sha256").update(assertionId).digest("hex");
    const claimed = await this.keyStore.setItemWithExpiryNX(
      KeyStorePrefixes.SamlAssertionReplay(samlConfigId, assertionIdHash),
      ttlSeconds,
      "1"
    );
    return { claimed: Boolean(claimed), assertionIdHash };
  }
}
