import pLimit from "p-limit";

import { ReadFrom } from "@app/domains/lib/data-access";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import { logger } from "@app/lib/logger";
import { AlertDispatchOutcome } from "@app/lib/telemetry/metrics";

import { Alert } from "../../models/alert";
import { AlertChannel } from "../../models/alert-channel";
import { AlertHistoryEntry } from "../../models/alert-history-entry";
import { TChannelRecipientRecord } from "../../models/channel-recipients";
import { ALERT_HISTORY_RETENTION_DAYS, AlertRunStatus, DEFAULT_DEDUP_WINDOW_HOURS } from "../../models/enums";
import { TAlertMessageResolutionService } from "../alert-message-resolution/service";
import { TAlertRecipientService } from "../alert-recipients/service";
import {
  TAlertChannelCiphers,
  TAlertChannelSender,
  TAlertChannelSenders,
  TAlertChannelStore,
  TAlertContext,
  TAlertEventScope,
  TAlertHistoryStore,
  TAlertingMetrics,
  TAlertingStores,
  TAlertPayload,
  TAlertProjectLookup,
  TAlertRecipient,
  TAlertSlackMessageStore,
  TAlertStore,
  TChannelTargetResult,
  TDeliveredTarget,
  TResourceAlertProvider
} from "../dependencies";
import { AlertMessageUpdateFailedEventV1 } from "../helpers/alert-events";
import { DispatchQueue, TAlertDispatchJob } from "../helpers/dispatch-queue";
import { recipientScopeOf } from "../helpers/recipient-scope";
import { TAlertProviderRegistry } from "../provider-registry/registry";

export type TAlertEventInput = {
  eventId: string;
  eventType: string;
  occurredAt: Date;
  targetIds: string[];
  payload: Record<string, unknown>;
};

// Runs alerts and records what they delivered.
export type TAlertDispatchService = {
  // The daily cron: queues one AlertDispatch job per enabled alert of every registered resource type, then prunes
  // history and stored Slack messages older than ALERT_HISTORY_RETENTION_DAYS.
  runDailyProcessing(): Promise<void>;
  // One AlertDispatch job. An alert that is gone or whose project is pending deletion reads as AlertNotFound (metric
  // resource type "unknown"); a disabled one as AlertDisabled.
  runDispatchJob(job: TAlertDispatchJob): Promise<AlertDispatchOutcome>;
  // A scheduled run of one alert as of `asOf`.
  runAlert(alert: Alert, input: { asOf: Date }): Promise<AlertDispatchOutcome>;
  // Enabled alerts an event reaches, alerts whose project is pending deletion left out. Reads the primary.
  listEnabledAlertsForEvent(scope: TAlertEventScope): Promise<Alert[]>;
  // One alert for one event. Channels that already delivered this event are skipped, so a retry never sends twice.
  runAlertForEvent(alert: Alert, input: TAlertEventInput): Promise<AlertDispatchOutcome>;
  // For a provider whose scan orders by delivery: targets delivered on every one of `channelIds` within the kept
  // history (ALERT_HISTORY_RETENTION_DAYS), each with its last delivery and whether all channels delivered since
  // `since`.
  listDeliveredTargets(input: { alertId: string; channelIds: string[]; since: Date }): Promise<TDeliveredTarget[]>;
};

const ALERT_DELIVERY_CONCURRENCY = 10;
const HISTORY_WRITE_ATTEMPTS = 3;
const HISTORY_WRITE_RETRY_DELAY_MS = 250;
// Lets a run that starts a little early still dedup against the previous day's run.
const DEDUP_DRIFT_BUFFER_MINUTES = 15;
const HISTORY_PRUNE_BATCH_SIZE = 5000;
const HISTORY_PRUNE_MAX_BATCHES = 20;
const DAY_MS = 24 * 60 * 60 * 1000;

type TDueTarget = { target: unknown; id: string };

type TChannelWork = { channel: AlertChannel; due: TDueTarget[] };

type TChannelDispatchResult = {
  channelId: string;
  channelType: string;
  targetIds: string[];
  success: boolean;
  error?: string;
  targetResults?: TChannelTargetResult[];
  skipped?: boolean;
};

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : "Unknown error");

const describedPayload = (payload: TAlertPayload, description: string | null): TAlertPayload => {
  const trimmed = description?.trim();
  return trimmed ? { ...payload, alert: { ...payload.alert, description: trimmed } } : payload;
};

export class AlertDispatchService implements TAlertDispatchService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TAlertingStores>,
    private readonly alertStore: TAlertStore,
    private readonly alertChannelStore: TAlertChannelStore,
    private readonly alertHistoryStore: TAlertHistoryStore,
    private readonly alertSlackMessageStore: TAlertSlackMessageStore,
    private readonly registry: TAlertProviderRegistry,
    private readonly senders: TAlertChannelSenders,
    private readonly ciphers: TAlertChannelCiphers,
    private readonly alertRecipientService: Pick<TAlertRecipientService, "resolveMany">,
    private readonly alertMessageResolutionService: TAlertMessageResolutionService,
    private readonly projectsService: TAlertProjectLookup,
    private readonly eventEmitterService: Pick<TEventEmitterService, "emit">,
    private readonly dispatchQueue: Pick<DispatchQueue, "enqueue">,
    private readonly metrics: TAlertingMetrics,
    private readonly now: () => Date = () => new Date()
  ) {}

  async runDailyProcessing(): Promise<void> {
    logger.info("cron[daily-alert-processing]: enqueueing enabled alerts");
    await this.enqueueEnabledAlerts();
    logger.info("cron[daily-alert-processing]: enqueue complete");
    await this.pruneExpiredHistory();
  }

  async runDispatchJob({ alertId, scheduledAt }: TAlertDispatchJob): Promise<AlertDispatchOutcome> {
    const found = await this.alertStore.findById(alertId, { readFrom: ReadFrom.Primary });
    const [alert] = found ? await this.dropPendingDeletion([found], ReadFrom.Primary) : [];
    if (!alert) {
      this.metrics.recordDispatchOutcome({ resourceType: "unknown", outcome: AlertDispatchOutcome.AlertNotFound });
      return AlertDispatchOutcome.AlertNotFound;
    }
    if (!alert.enabled) {
      this.metrics.recordDispatchOutcome({
        resourceType: alert.resourceType,
        outcome: AlertDispatchOutcome.AlertDisabled
      });
      return AlertDispatchOutcome.AlertDisabled;
    }

    try {
      const outcome = await this.runAlert(alert, { asOf: scheduledAt ? new Date(scheduledAt) : this.now() });
      this.metrics.recordDispatchOutcome({ resourceType: alert.resourceType, outcome });
      return outcome;
    } catch (err) {
      logger.error(err, `Alert dispatch failed [alertId=${alertId}] [resourceType=${alert.resourceType}]`);
      throw err;
    }
  }

  async runAlert(alert: Alert, { asOf }: { asOf: Date }): Promise<AlertDispatchOutcome> {
    const provider = this.providerFor(alert, "findScheduledTargets");
    if (!provider?.findScheduledTargets) return AlertDispatchOutcome.NoProvider;

    const channels = (await this.alertChannelStore.listByAlertId(alert.id, { readFrom: ReadFrom.Primary })).filter(
      (channel) => channel.enabled
    );
    if (channels.length === 0) return AlertDispatchOutcome.NoChannels;

    const since = this.dedupCutoff(provider.dedupWindowHours?.(alert.condition) ?? DEFAULT_DEDUP_WINDOW_HOURS);
    const dueTargets = await provider.findScheduledTargets({
      orgId: alert.orgId,
      projectId: alert.projectId,
      resourceId: alert.resourceId,
      eventType: alert.eventType,
      condition: alert.condition,
      asOf,
      alreadyAlerted: { alertId: alert.id, channelIds: channels.map((channel) => channel.id), since }
    });
    if (dueTargets.length === 0) return AlertDispatchOutcome.NoDueTargets;

    const targets = dueTargets.map((target) => ({ target, id: provider.targetId(target) }));
    const recentlyAlerted = await this.alertHistoryStore.listRecentlyAlertedTargets(
      { alertId: alert.id, targetIds: targets.map((target) => target.id), since },
      { readFrom: ReadFrom.Primary }
    );
    const alerted = new Set(recentlyAlerted.map((row) => `${row.channelId}:${row.targetId}`));

    const channelWork = this.buildChannelWork(alert, channels, targets, alerted);
    if (channelWork.length === 0) return AlertDispatchOutcome.AllDeduped;

    return this.dispatchChannelWork(alert, provider, channelWork);
  }

  async listEnabledAlertsForEvent(scope: TAlertEventScope): Promise<Alert[]> {
    const alerts = await this.alertStore.listEnabledForEvent(scope, { readFrom: ReadFrom.Primary });
    return this.dropPendingDeletion(alerts, ReadFrom.Primary);
  }

  async runAlertForEvent(alert: Alert, input: TAlertEventInput): Promise<AlertDispatchOutcome> {
    const outcome = await this.dispatchEvent(alert, input);
    if (!this.registry.get(alert.resourceType)?.messageResolver?.openingEvents.includes(alert.eventType)) {
      return outcome;
    }

    // A target that closed before its message was stored had nothing to edit when the closing event ran.
    const errors = await this.alertMessageResolutionService
      .resolveMessages({
        orgId: alert.orgId,
        projectId: alert.projectId,
        resourceType: alert.resourceType,
        targetIds: input.targetIds
      })
      .catch((err: unknown) => [errorMessage(err)]);
    if (errors.length === 0) return outcome;

    logger.warn(`Failed to update closed alert messages [alertId=${alert.id}]: ${errors.join("; ")}`);
    // Retrying the whole event could post it again, so only the edit is retried.
    await this.eventEmitterService
      .emit([
        AlertMessageUpdateFailedEventV1.build({
          orgId: alert.orgId,
          projectId: alert.projectId,
          resourceType: alert.resourceType,
          targetIds: input.targetIds
        })
      ])
      .catch((err: unknown) =>
        logger.error(err, `Failed to schedule a closed alert message update [alertId=${alert.id}]`)
      );
    return outcome;
  }

  listDeliveredTargets(input: { alertId: string; channelIds: string[]; since: Date }): Promise<TDeliveredTarget[]> {
    return this.alertHistoryStore.listDeliveredTargets(input, { readFrom: ReadFrom.Primary });
  }

  private async enqueueEnabledAlerts(): Promise<void> {
    const scheduledAt = this.now().toISOString();
    for (const resourceType of this.registry.resourceTypes()) {
      // eslint-disable-next-line no-await-in-loop
      const alerts = await this.dropPendingDeletion(
        // eslint-disable-next-line no-await-in-loop
        await this.alertStore.listEnabledScheduledByResourceType(resourceType)
      );
      // eslint-disable-next-line no-await-in-loop
      await this.dispatchQueue.enqueue(
        alerts.map((alert) => alert.id),
        scheduledAt
      );
    }
  }

  private async pruneExpiredHistory(): Promise<void> {
    const before = new Date(this.now().getTime() - ALERT_HISTORY_RETENTION_DAYS * DAY_MS);
    try {
      const deletedSlackMessages = await this.alertSlackMessageStore.deleteCreatedBefore(before);
      logger.info(`cron[daily-alert-processing]: pruned stored Slack alert messages [deleted=${deletedSlackMessages}]`);
    } catch (err) {
      logger.error(err, "cron[daily-alert-processing]: failed to prune stored Slack alert messages");
    }

    let deleted = 0;
    let hasMore = true;
    for (let batch = 0; batch < HISTORY_PRUNE_MAX_BATCHES && hasMore; batch += 1) {
      // eslint-disable-next-line no-await-in-loop -- batches run serially to stay paced
      const removed = await this.transactionRunner.run(({ stores }) =>
        stores.alertHistoryStore.deleteBatchOlderThan(before, HISTORY_PRUNE_BATCH_SIZE)
      );
      deleted += removed;
      hasMore = removed === HISTORY_PRUNE_BATCH_SIZE;
    }
    logger.info(
      `cron[daily-alert-processing]: pruned alert history older than ${ALERT_HISTORY_RETENTION_DAYS} days [deleted=${deleted}] [hasMore=${hasMore}]`
    );
  }

  private async dropPendingDeletion(alerts: Alert[], readFrom?: ReadFrom): Promise<Alert[]> {
    const projectIds = [...new Set(alerts.flatMap((alert) => (alert.projectId ? [alert.projectId] : [])))];
    if (projectIds.length === 0) return alerts;
    const live = await this.projectsService.listLiveProjectIds(projectIds, readFrom ? { readFrom } : undefined);
    return alerts.filter((alert) => !alert.projectId || live.has(alert.projectId));
  }

  // A row written by a newer release can name a type this pod has no sender for.
  private senderFor(channel: AlertChannel): TAlertChannelSender | undefined {
    return (this.senders as Partial<TAlertChannelSenders>)[channel.channelType];
  }

  private dedupCutoff(windowHours: number): Date {
    return new Date(this.now().getTime() - windowHours * 60 * 60 * 1000 - DEDUP_DRIFT_BUFFER_MINUTES * 60 * 1000);
  }

  private providerFor(
    alert: Alert,
    discovery: "findScheduledTargets" | "findEventTargets"
  ): TResourceAlertProvider | undefined {
    const provider = this.registry.get(alert.resourceType);
    if (!provider) {
      logger.warn(`No alert provider registered for resource type '${alert.resourceType}' [alertId=${alert.id}]`);
      return undefined;
    }
    if (!provider[discovery]) {
      logger.warn(
        `Alert provider '${alert.resourceType}' has no ${discovery}, so this alert cannot run [alertId=${alert.id}]`
      );
      return undefined;
    }
    return provider;
  }

  private async dispatchEvent(alert: Alert, input: TAlertEventInput): Promise<AlertDispatchOutcome> {
    const provider = this.providerFor(alert, "findEventTargets");
    if (!provider?.findEventTargets) return AlertDispatchOutcome.NoProvider;

    const [attached, alreadyDelivered] = await Promise.all([
      this.alertChannelStore.listByAlertId(alert.id, { readFrom: ReadFrom.Primary }),
      this.alertHistoryStore.listDeliveredChannelIdsForEvent(
        { alertId: alert.id, eventId: input.eventId },
        { readFrom: ReadFrom.Primary }
      )
    ]);
    const skip = new Set(alreadyDelivered);
    const channels = attached.filter(
      (channel) => channel.enabled && !skip.has(channel.id) && channel.createdAt <= input.occurredAt
    );
    if (channels.length === 0) return AlertDispatchOutcome.NoChannels;

    const resolved = await provider.findEventTargets({
      orgId: alert.orgId,
      projectId: alert.projectId,
      resourceId: alert.resourceId,
      eventType: input.eventType,
      condition: alert.condition,
      targetIds: input.targetIds,
      payload: input.payload
    });
    if (resolved.length === 0) return AlertDispatchOutcome.NoDueTargets;

    const targets = resolved.map((target) => ({ target, id: provider.targetId(target) }));
    return this.dispatchChannelWork(alert, provider, this.buildChannelWork(alert, channels, targets), input.eventId);
  }

  private buildChannelWork(
    alert: Alert,
    channels: AlertChannel[],
    targets: TDueTarget[],
    alreadyAlerted?: Set<string>
  ): TChannelWork[] {
    return channels
      .map((channel) => {
        const due = alreadyAlerted
          ? targets.filter((target) => !alreadyAlerted.has(`${channel.id}:${target.id}`))
          : targets;
        const cap = this.senderFor(channel)?.maxTargetsPerRun;
        if (!cap || due.length <= cap) return { channel, due };

        const dropped = due.slice(cap);
        if (alreadyAlerted) {
          logger.info(
            `Alert ${channel.channelType} channel capped at ${cap} targets this run; ${dropped.length} deferred to the next run [alertId=${alert.id}] [channelId=${channel.id}]`
          );
        } else {
          logger.warn(
            `Alert ${channel.channelType} channel caps at ${cap} targets; dropping ${dropped.length} from this event [alertId=${alert.id}] [channelId=${channel.id}] [dropped=${dropped.map((target) => target.id).join(",")}]`
          );
        }
        return { channel, due: due.slice(0, cap) };
      })
      .filter((work) => work.due.length > 0);
  }

  private async resolveRecipients(
    alert: Alert,
    provider: TResourceAlertProvider,
    channels: AlertChannel[]
  ): Promise<Map<string, TAlertRecipient[]>> {
    const directed = channels.filter((channel) => channel.isDirected());
    if (directed.length === 0) return new Map();
    const recipientsByChannel = new Map<string, TChannelRecipientRecord[]>(
      directed.map((channel) => [channel.id, channel.recipients.toJSON()])
    );
    return this.alertRecipientService.resolveMany(recipientsByChannel, {
      orgId: alert.orgId,
      projectId: recipientScopeOf(provider, alert.projectId).projectId
    });
  }

  private async dispatchChannelWork(
    alert: Alert,
    provider: TResourceAlertProvider,
    channelWork: TChannelWork[],
    eventId?: string
  ): Promise<AlertDispatchOutcome> {
    const context: TAlertContext = {
      id: alert.id,
      name: alert.name,
      orgId: alert.orgId,
      projectId: alert.projectId,
      resourceType: alert.resourceType,
      resourceId: alert.resourceId,
      eventType: alert.eventType,
      condition: alert.condition
    };
    const viewUrl = await provider.buildViewUrl(context);
    const cipher = await this.ciphers.forScope({ orgId: alert.orgId, projectId: alert.projectId });
    const recipientsByChannel = await this.resolveRecipients(
      alert,
      provider,
      channelWork.map((work) => work.channel)
    );
    const sendLimit = pLimit(ALERT_DELIVERY_CONCURRENCY);

    const channelResults = await Promise.all(
      channelWork.map(async ({ channel, due }): Promise<TChannelDispatchResult> => {
        const targetIds = due.map((target) => target.id);
        const base = { channelId: channel.id, channelType: channel.channelType, targetIds };
        const sender = this.senderFor(channel);
        if (!sender) return { ...base, success: false, error: "Unknown channel type" };

        let config: Record<string, unknown>;
        try {
          config = cipher.decrypt(channel.encryptedConfig);
        } catch (err) {
          logger.error(err, `Failed to decrypt alert channel config [channelId=${channel.id}]`);
          return { ...base, success: false, error: "Failed to decrypt channel config" };
        }

        // The description belongs to the alert row, so the engine adds it rather than trusting each provider to.
        const built = provider.buildPayload(
          context,
          due.map((target) => target.target),
          viewUrl
        );
        const withDescription = provider.sendsAlertDescription ? describedPayload(built, alert.description) : built;
        const payload =
          built.items.length === 1 && provider.messageResolver?.openingEvents.includes(alert.eventType)
            ? { ...withDescription, resolvableTargetId: built.items[0].id }
            : withDescription;
        const sendTo = { id: channel.id, orgId: channel.orgId, projectId: channel.projectId, alertId: alert.id };

        try {
          if (sender.directed) {
            const recipients = recipientsByChannel.get(channel.id) ?? [];
            if (recipients.length === 0) {
              logger.warn(
                `Alert ${channel.channelType} channel has no resolvable recipients; skipping it this run [alertId=${alert.id}] [channelId=${channel.id}]`
              );
              return { ...base, success: false, skipped: true };
            }
            const results = await Promise.all(
              recipients.map((recipient) =>
                sendLimit(() => sender.send({ channel: sendTo, config, payload, recipient }))
              )
            );
            const failures = results.filter((result) => !result.success);
            if (failures.length === results.length) {
              return { ...base, success: false, error: failures.map((failure) => failure.error).join("; ") };
            }
            if (failures.length > 0) {
              logger.warn(
                `Alert ${channel.channelType} channel had partial delivery failures [alertId=${alert.id}] [channelId=${channel.id}]: ${failures
                  .map((failure) => failure.error)
                  .join("; ")}`
              );
            }
            return { ...base, success: true };
          }

          const result = await sendLimit(() => sender.send({ channel: sendTo, config, payload }));
          return { ...base, ...result };
        } catch (err) {
          logger.error(err, `Failed to dispatch alert ${channel.channelType} channel [alertId=${alert.id}]`);
          return { ...base, success: false, error: errorMessage(err) };
        }
      })
    );

    const dispatched = channelResults.filter((result) => !result.skipped);
    if (dispatched.length === 0) return AlertDispatchOutcome.NoRecipients;

    const errors = dispatched
      .filter((result) => result.error)
      .map((result) => `${result.channelType}: ${result.error}`);
    const anyDelivered = dispatched.some((result) => result.success);
    let status = AlertRunStatus.Success;
    if (errors.length > 0) status = anyDelivered ? AlertRunStatus.Partial : AlertRunStatus.Failed;
    if (errors.length > 0) {
      logger.error(`Alert delivery failed on one or more channels [alertId=${alert.id}]: ${errors.join("\n")}`);
    }

    await this.recordHistory(
      AlertHistoryEntry.create({
        alertId: alert.id,
        eventId,
        status,
        deliveries: dispatched.flatMap((result) => {
          const perTarget = new Map((result.targetResults ?? []).map((target) => [target.targetId, target.success]));
          return result.targetIds.map((targetId) => ({
            targetId,
            channelId: result.channelId,
            channelType: result.channelType,
            status: (perTarget.get(targetId) ?? result.success) ? AlertRunStatus.Success : AlertRunStatus.Failed
          }));
        })
      })
    );

    if (status === AlertRunStatus.Failed) return AlertDispatchOutcome.DeliveryFailed;
    // A channel that reached only some destinations is recorded as delivered, so a retry would skip it.
    return dispatched.some((result) => !result.success)
      ? AlertDispatchOutcome.DeliveryPartial
      : AlertDispatchOutcome.DeliverySuccess;
  }

  // Never fails the run: channels already sent, and throwing on the event path would re-notify.
  private async recordHistory(entry: AlertHistoryEntry): Promise<void> {
    for (let attempt = 1; attempt <= HISTORY_WRITE_ATTEMPTS; attempt += 1) {
      try {
        // eslint-disable-next-line no-await-in-loop -- retrying the same insert is the point
        await this.transactionRunner.run(({ stores }) => stores.alertHistoryStore.create(entry));
        return;
      } catch (err) {
        if (attempt === HISTORY_WRITE_ATTEMPTS) {
          logger.error(err, `Failed to record alert history after delivery [alertId=${entry.alertId}]`);
          return;
        }
        logger.warn(err, `Failed to record alert history, retrying [attempt=${attempt}] [alertId=${entry.alertId}]`);
        // eslint-disable-next-line no-await-in-loop
        await sleep(HISTORY_WRITE_RETRY_DELAY_MS * attempt);
      }
    }
  }
}
