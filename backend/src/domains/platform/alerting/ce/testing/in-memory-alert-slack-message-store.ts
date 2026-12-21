import { AlertSlackMessage, TAlertSlackMessageRecord } from "../models/alert-slack-message";
import { TAlertSlackMessageStore, TAlertSlackMessageWithSource } from "../services/dependencies";

type TSource = NonNullable<TAlertSlackMessageWithSource["source"]>;

// Looks up the alert, channel and membership a message points at; null when the alert or channel does not exist.
export type TAlertSlackMessageSourceLookup = (
  alertId: string,
  channelId: string
) => TSource | null | Promise<TSource | null>;

type TStoredMessage = { sequence: number; record: TAlertSlackMessageRecord };

export class InMemoryAlertSlackMessageStore implements TAlertSlackMessageStore {
  private messages = new Map<string, TStoredMessage>();

  private nextSequence = 0;

  // lookupSource stands in for the joins on alerts, alert_channels and alert_channel_memberships.
  constructor(private readonly lookupSource: TAlertSlackMessageSourceLookup) {}

  // Rows are replaced, never edited in place, so copying each wrapper is enough to roll back.
  snapshot(): unknown {
    return { messages: [...this.messages.values()].map((stored) => ({ ...stored })), nextSequence: this.nextSequence };
  }

  restore(snapshot: unknown): void {
    const state = snapshot as { messages: TStoredMessage[]; nextSequence: number };
    this.messages = new Map(state.messages.map((stored) => [stored.record.id, { ...stored }]));
    this.nextSequence = state.nextSequence;
  }

  async create(message: AlertSlackMessage): Promise<void> {
    const record = message.toJSON();
    if (this.messages.has(record.id)) throw new Error(`Alert slack message ${record.id} already exists`);
    this.nextSequence += 1;
    this.messages.set(record.id, { sequence: this.nextSequence, record });
  }

  async listByTargets(input: {
    orgId: string;
    resourceType: string;
    targetIds: string[];
  }): Promise<TAlertSlackMessageWithSource[]> {
    const matching = [...this.messages.values()]
      .filter(
        ({ record }) =>
          record.orgId === input.orgId &&
          record.resourceType === input.resourceType &&
          input.targetIds.includes(record.targetId)
      )
      .sort((a, b) => a.record.createdAt.getTime() - b.record.createdAt.getTime() || a.sequence - b.sequence);
    return Promise.all(
      matching.map(async ({ record }) => ({
        message: AlertSlackMessage.restore(record),
        source:
          record.alertId && record.alertChannelId
            ? await this.lookupSource(record.alertId, record.alertChannelId)
            : null
      }))
    );
  }

  async deleteById(id: string): Promise<void> {
    this.messages.delete(id);
  }

  async detachFromAlerts(alertIds: string[]): Promise<void> {
    await Promise.all(
      [...this.messages.values()]
        .filter(({ record }) => record.alertId !== null && alertIds.includes(record.alertId))
        .map(async ({ record }) => {
          const source =
            record.alertId && record.alertChannelId
              ? await this.lookupSource(record.alertId, record.alertChannelId)
              : null;
          if (!source || !source.alertEnabled || !source.channelEnabled || !source.isMember) {
            this.messages.delete(record.id);
            return;
          }
          const stored = this.messages.get(record.id) as TStoredMessage;
          stored.record = {
            ...record,
            alertId: null,
            alertChannelId: null,
            detachedEncryptedConfig: Buffer.from(source.channelEncryptedConfig),
            detachedProjectId: source.channelProjectId
          };
        })
    );
  }

  async deleteCreatedBefore(before: Date): Promise<number> {
    const expired = [...this.messages.values()].filter(({ record }) => record.createdAt < before);
    expired.forEach(({ record }) => this.messages.delete(record.id));
    return expired.length;
  }

  backdate(id: string, createdAt: Date): void {
    const stored = this.messages.get(id);
    if (!stored) throw new Error(`Alert slack message ${id} does not exist`);
    stored.record = { ...stored.record, createdAt };
  }
}
