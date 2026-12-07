import { z } from "zod";

import { TDomainKeyStore } from "@app/domains/lib/key-store";
import { KeyStorePrefixes, KeyStoreTtls } from "@app/keystore/keystore";

import { TAlertRecipientSweepCursor, TAlertRecipientSweepPosition } from "../services/dependencies";

const positionSchema = z.object({ channelId: z.string().uuid(), userId: z.string() });

export class AlertRecipientSweepCursor implements TAlertRecipientSweepCursor {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  async load(): Promise<TAlertRecipientSweepPosition | undefined> {
    const stored = await this.keyStore.getItemPrimary(KeyStorePrefixes.AlertRecipientSweepCursor);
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
      await this.keyStore.deleteItem(KeyStorePrefixes.AlertRecipientSweepCursor);
      return;
    }
    await this.keyStore.setItemWithExpiry(
      KeyStorePrefixes.AlertRecipientSweepCursor,
      KeyStoreTtls.AlertRecipientSweepCursorInSeconds,
      JSON.stringify(position)
    );
  }
}
