import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { TStoreLocks } from "@app/domains/lib/transactions";
import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";

import { AlertChannelTestCooldownCache } from "../data-access/alert-channel-test-cooldown-cache";
import { AlertRecipientSweepCursorCache } from "../data-access/alert-recipient-sweep-cursor-cache";
import { TAlertingLocks, TAlertingStores } from "../services/dependencies";
import { InMemoryAlertChannelStore } from "./in-memory-alert-channel-store";
import { InMemoryAlertHistoryStore } from "./in-memory-alert-history-store";
import { InMemoryAlertSlackMessageStore } from "./in-memory-alert-slack-message-store";
import { InMemoryAlertStore } from "./in-memory-alert-store";
import { InMemoryAlertingState } from "./in-memory-alerting-state";

const alertingLocksOver = (locks: TStoreLocks): TAlertingLocks => ({
  alertsPerResource: (resourceType, resourceId) => locks.acquire(`alerts-per-resource:${resourceType}:${resourceId}`)
});

// Alerting's stores in memory: one state behind the transaction runner and the stores used outside a transaction.
// A rolled-back run restores every store's rows.
export class InMemoryAlertingStores {
  readonly state: InMemoryAlertingState;

  readonly alertStore: InMemoryAlertStore;

  readonly alertChannelStore: InMemoryAlertChannelStore;

  readonly alertHistoryStore: InMemoryAlertHistoryStore;

  readonly alertSlackMessageStore: InMemoryAlertSlackMessageStore;

  readonly alertChannelTestCooldownCache: AlertChannelTestCooldownCache;

  readonly alertRecipientSweepCursorCache: AlertRecipientSweepCursorCache;

  readonly transactionRunner: InMemoryTransactionRunner<TAlertingStores>;

  constructor(now: () => Date = () => new Date()) {
    this.state = new InMemoryAlertingState();
    this.alertStore = new InMemoryAlertStore(this.state);
    this.alertChannelStore = new InMemoryAlertChannelStore(this.state);
    this.alertHistoryStore = new InMemoryAlertHistoryStore(now);
    this.alertSlackMessageStore = new InMemoryAlertSlackMessageStore((alertId, channelId) => {
      const alert = this.state.readAlert(alertId);
      const channel = this.state.readChannel(channelId);
      if (!alert || !channel) return null;
      return {
        alertEnabled: alert.enabled,
        channelEnabled: channel.enabled,
        channelEncryptedConfig: Buffer.from(channel.encryptedConfig),
        channelProjectId: channel.projectId,
        isMember: this.state.channelIdsOf(alertId).includes(channelId)
      };
    });
    const keyStore = new InMemoryKeyStore(() => now().getTime());
    this.alertChannelTestCooldownCache = new AlertChannelTestCooldownCache(keyStore);
    this.alertRecipientSweepCursorCache = new AlertRecipientSweepCursorCache(keyStore);
    const stores = [this.state, this.alertHistoryStore, this.alertSlackMessageStore];
    const everyStore = {
      snapshot: () => stores.map((store) => store.snapshot()),
      restore: (snapshot: unknown) => stores.forEach((store, index) => store.restore((snapshot as unknown[])[index]))
    };
    this.transactionRunner = new InMemoryTransactionRunner<TAlertingStores>(everyStore, (locks) => ({
      alertStore: this.alertStore,
      alertChannelStore: this.alertChannelStore,
      alertHistoryStore: this.alertHistoryStore,
      alertSlackMessageStore: this.alertSlackMessageStore,
      alertingLocks: alertingLocksOver(locks),
      locks
    }));
  }
}
