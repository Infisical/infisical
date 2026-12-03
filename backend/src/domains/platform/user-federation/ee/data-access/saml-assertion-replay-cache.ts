import { createHash } from "node:crypto";

import type { TDomainKeyStore } from "@app/domains/lib/key-store";

import { TSamlAssertionReplayCache } from "../services/dependencies";

// Frozen: KeyStorePrefixes.SamlAssertionReplay in @app/keystore/keystore, which legacy SAML login still claims. Pods
// of either kind share the claims during a rolling deploy, so a different key or value would let a replay through.
export const SAML_ASSERTION_REPLAY_KEYS = {
  assertion: (samlConfigId: string, assertionIdHash: string) =>
    `saml-assertion-replay:${samlConfigId}:${assertionIdHash}`
};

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
      SAML_ASSERTION_REPLAY_KEYS.assertion(samlConfigId, assertionIdHash),
      ttlSeconds,
      "1"
    );
    return { claimed: Boolean(claimed), assertionIdHash };
  }
}
