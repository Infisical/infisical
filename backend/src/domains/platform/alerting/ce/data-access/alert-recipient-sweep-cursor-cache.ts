import { z } from "zod";

import type { TDomainKeyStore } from "@app/domains/lib/key-store";

import { TAlertRecipientSweepCursorCache, TAlertRecipientSweepPosition } from "../services/dependencies";

// The key name is frozen: old pods share the cursor during a rolling deploy.
const CURSOR_KEY = "alert-recipient-sweep-cursor";

// Outlives the daily sweep.
const CURSOR_TTL_IN_SECONDS = 7 * 24 * 60 * 60;

const positionSchema = z.object({ channelId: z.string().uuid(), userId: z.string() });

export class AlertRecipientSweepCursorCache implements TAlertRecipientSweepCursorCache {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  async load(): Promise<TAlertRecipientSweepPosition | undefined> {
    const stored = await this.keyStore.getItemPrimary(CURSOR_KEY);
    if (!stored) return undefined;
    try {
      const parsed = positionSchema.safeParse(JSON.parse(stored));
      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }

  async save(position: TAlertRecipientSweepPosition | undefined): Promise<void> {
    if (!position) {
      await this.keyStore.deleteItem(CURSOR_KEY);
      return;
    }
    await this.keyStore.setItemWithExpiry(CURSOR_KEY, CURSOR_TTL_IN_SECONDS, JSON.stringify(position));
  }
}
