import { AlertHistoryEntry, TAlertHistoryEntryRecord } from "../models/alert-history-entry";
import { AlertRunStatus } from "../models/enums";
import { TAlertHistoryStore, TDeliveredTarget, TRecentlyAlertedTarget } from "../services/dependencies";

type TStoredEntry = { sequence: number; record: TAlertHistoryEntryRecord };

export class InMemoryAlertHistoryStore implements TAlertHistoryStore {
  private entries = new Map<string, TStoredEntry>();

  private nextSequence = 0;

  // now stands in for the database default that sets triggeredAt.
  constructor(private readonly now: () => Date = () => new Date()) {}

  // Rows are replaced, never edited in place, so copying each wrapper is enough to roll back.
  snapshot(): unknown {
    return { entries: [...this.entries.values()].map((stored) => ({ ...stored })), nextSequence: this.nextSequence };
  }

  restore(snapshot: unknown): void {
    const state = snapshot as { entries: TStoredEntry[]; nextSequence: number };
    this.entries = new Map(state.entries.map((stored) => [stored.record.id, { ...stored }]));
    this.nextSequence = state.nextSequence;
  }

  async create(entry: AlertHistoryEntry): Promise<void> {
    const record = entry.toJSON();
    if (this.entries.has(record.id)) throw new Error(`Alert history entry ${record.id} already exists`);
    this.nextSequence += 1;
    this.entries.set(record.id, { sequence: this.nextSequence, record: { ...record, triggeredAt: this.now() } });
  }

  private entriesOf(alertId: string) {
    return [...this.entries.values()].filter((stored) => stored.record.alertId === alertId);
  }

  private successes(alertId: string) {
    return this.entriesOf(alertId).flatMap((stored) =>
      stored.record.deliveries
        .filter((delivery) => delivery.status === AlertRunStatus.Success)
        .map((delivery) => ({
          delivery,
          triggeredAt: stored.record.triggeredAt as Date,
          eventId: stored.record.eventId
        }))
    );
  }

  async listRecentlyAlertedTargets(input: {
    alertId: string;
    targetIds: string[];
    since: Date;
  }): Promise<TRecentlyAlertedTarget[]> {
    const seen = new Map<string, TRecentlyAlertedTarget>();
    this.successes(input.alertId)
      .filter(({ triggeredAt, delivery }) => triggeredAt >= input.since && input.targetIds.includes(delivery.targetId))
      .forEach(({ delivery }) => {
        seen.set(`${delivery.channelId}:${delivery.targetId}`, {
          channelId: delivery.channelId,
          targetId: delivery.targetId
        });
      });
    return [...seen.values()];
  }

  async listDeliveredChannelIdsForEvent(input: { alertId: string; eventId: string }): Promise<string[]> {
    const channelIds = this.successes(input.alertId)
      .filter(({ eventId }) => eventId === input.eventId)
      .map(({ delivery }) => delivery.channelId);
    return [...new Set(channelIds)];
  }

  async listDeliveredTargets(input: {
    alertId: string;
    channelIds: string[];
    since: Date;
    targetIds: string[];
  }): Promise<TDeliveredTarget[]> {
    if (input.channelIds.length === 0) return [];
    const asked = new Set(input.targetIds);
    const byTarget = new Map<string, { channels: Set<string>; recentChannels: Set<string>; last: Date }>();
    this.successes(input.alertId)
      .filter(({ delivery }) => input.channelIds.includes(delivery.channelId) && asked.has(delivery.targetId))
      .forEach(({ delivery, triggeredAt }) => {
        const state = byTarget.get(delivery.targetId) ?? {
          channels: new Set<string>(),
          recentChannels: new Set<string>(),
          last: triggeredAt
        };
        state.channels.add(delivery.channelId);
        if (triggeredAt >= input.since) state.recentChannels.add(delivery.channelId);
        if (triggeredAt > state.last) state.last = triggeredAt;
        byTarget.set(delivery.targetId, state);
      });
    return [...byTarget.entries()]
      .filter(([, state]) => state.channels.size >= input.channelIds.length)
      .map(([targetId, state]) => ({
        targetId,
        lastDeliveredAt: new Date(state.last),
        deliveredOnEveryChannelSince: state.recentChannels.size >= input.channelIds.length
      }));
  }

  async listLatestRuns(alertIds: string[]): Promise<{ alertId: string; triggeredAt: Date; status: AlertRunStatus }[]> {
    return alertIds.flatMap((alertId) => {
      const latest = this.entriesOf(alertId).sort(
        (a, b) =>
          (b.record.triggeredAt as Date).getTime() - (a.record.triggeredAt as Date).getTime() || b.sequence - a.sequence
      )[0];
      return latest ? [{ alertId, triggeredAt: latest.record.triggeredAt as Date, status: latest.record.status }] : [];
    });
  }

  async deleteBatchOlderThan(before: Date, limit: number): Promise<number> {
    const oldest = [...this.entries.values()]
      .filter((stored) => (stored.record.triggeredAt as Date) < before)
      .sort(
        (a, b) =>
          (a.record.triggeredAt as Date).getTime() - (b.record.triggeredAt as Date).getTime() || a.sequence - b.sequence
      )
      .slice(0, limit);
    oldest.forEach((stored) => this.entries.delete(stored.record.id));
    return oldest.length;
  }

  backdate(entryId: string, triggeredAt: Date): void {
    const stored = this.entries.get(entryId);
    if (!stored) throw new Error(`Alert history entry ${entryId} does not exist`);
    stored.record = { ...stored.record, triggeredAt };
  }

  runs(alertId: string): TAlertHistoryEntryRecord[] {
    return this.entriesOf(alertId)
      .sort((a, b) => a.sequence - b.sequence)
      .map((stored) => ({
        ...stored.record,
        deliveries: stored.record.deliveries.map((delivery) => ({ ...delivery }))
      }));
  }

  entryIds(alertId: string): string[] {
    return this.entriesOf(alertId).map((stored) => stored.record.id);
  }
}
