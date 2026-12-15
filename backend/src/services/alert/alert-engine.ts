import pLimit from "p-limit";

import { TAlertChannels, TAlerts } from "@app/db/schemas";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { EventType, TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { ActorType } from "@app/lib/auth/actor-types";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { logger } from "@app/lib/logger";
import { AlertDispatchOutcome } from "@app/lib/telemetry/metrics";
import { TSmtpService } from "@app/services/smtp/smtp-service";

import { decryptChannelConfig, getAlertChannelCipher } from "./alert-channel-crypto-fns";
import { TAlertChannelDALFactory } from "./alert-channel-dal";
import { TAlertChannelRecipientDALFactory } from "./alert-channel-recipient-dal";
import {
  AlertChannelType,
  TAlertChannelDeps,
  TAlertRecipient,
  TChannelResult,
  TChannelTargetResult
} from "./alert-channel-types";
import { AlertMessageUpdateFailedEventV1 } from "./alert-events";
import { alertDescriptionField } from "./alert-format-fns";
import { getDedupCutoff, TAlertHistoryDALFactory } from "./alert-history-dal";
import { TAlertMessageResolutionService } from "./alert-message-resolution-fns";
import { getRecipientBatches, getRecipientScope } from "./alert-principal-scope-fns";
import { getAlertResourceName, TAlertProviderRegistry } from "./alert-provider-registry";
import { TAlertRecipientResolver } from "./alert-recipient-resolver";
import { AlertRunStatus, DEFAULT_DEDUP_WINDOW_HOURS, IResourceAlertProvider, TAlertContext } from "./alert-types";
import { ALERT_CHANNEL_REGISTRY } from "./channels/alert-channel-registry";

const ALERT_DELIVERY_CONCURRENCY = 10;

const MAX_AUDITED_ADDRESSES = 100;
const MAX_AUDITED_ERROR_LENGTH = 500;

const summarizeAuditedError = (error: string) => {
  const redacted = error.replace(/[^\s<>"'(),;:]+@[^\s<>"'(),;:]+/g, "[address]");
  return redacted.length > MAX_AUDITED_ERROR_LENGTH ? `${redacted.slice(0, MAX_AUDITED_ERROR_LENGTH)}...` : redacted;
};

const joinDistinctErrors = (failures: TChannelResult[]) => [...new Set(failures.map((f) => f.error))].join("; ");

const HISTORY_WRITE_ATTEMPTS = 3;
const HISTORY_WRITE_RETRY_DELAY_MS = 250;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

type TChannelWork = {
  channel: TAlertChannels;
  due: { target: unknown; id: string }[];
};

type TChannelDispatchResult = {
  channelId: string;
  channelName: string;
  channelType: string;
  targetIds: string[];
  success: boolean;
  error?: string;
  targetResults?: TChannelTargetResult[];
  skipped?: boolean;
  failedRecipients?: string[];
  refusedRecipients?: string[];
  plainAddresses?: string[];
  deliveryError?: string;
};

export type TAlertEngineDep = {
  alertChannelDAL: Pick<TAlertChannelDALFactory, "findByAlertId">;
  alertChannelRecipientDAL: Pick<TAlertChannelRecipientDALFactory, "findChannelConfigsWithRecipients" | "primaryNode">;
  alertHistoryDAL: Pick<
    TAlertHistoryDALFactory,
    "createWithTargets" | "findRecentlyAlertedTargets" | "findDeliveredChannelIdsForEvent"
  >;
  alertProviderRegistry: TAlertProviderRegistry;
  alertRecipientResolver: Pick<TAlertRecipientResolver, "resolveMany">;
  kmsDataKeyService: TKmsDataKeyService;
  smtpService: Pick<TSmtpService, "sendMail">;
  slackIntegrationDAL: TAlertChannelDeps["slackIntegrationDAL"];
  alertSlackMessageDAL: NonNullable<TAlertChannelDeps["alertSlackMessageDAL"]>;
  alertMessageResolution: Pick<TAlertMessageResolutionService, "resolveMessages">;
  eventEmitter: TEventEmitter;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
};

export type TAlertEngine = ReturnType<typeof alertEngineFactory>;

export const alertEngineFactory = ({
  alertChannelDAL,
  alertChannelRecipientDAL,
  alertHistoryDAL,
  alertProviderRegistry,
  alertRecipientResolver,
  kmsDataKeyService,
  smtpService,
  slackIntegrationDAL,
  alertSlackMessageDAL,
  alertMessageResolution,
  eventEmitter,
  auditLogService
}: TAlertEngineDep) => {
  const $auditFailedDeliveries = async (
    alert: TAlerts,
    provider: IResourceAlertProvider,
    dispatched: TChannelDispatchResult[]
  ) => {
    const failedChannels = dispatched.filter(
      (result) =>
        result.channelType === AlertChannelType.EMAIL &&
        (!result.success || result.error || result.deliveryError || result.failedRecipients || result.refusedRecipients)
    );
    if (failedChannels.length === 0) return;
    const anyDelivered = dispatched.some((result) => result.channelType === AlertChannelType.EMAIL && result.success);
    const resourceName = await getAlertResourceName(provider, alert.orgId, alert.resourceId).catch((err) => {
      logger.warn(err, `Failed to look up the alert's resource name for its audit event [alertId=${alert.id}]`);
      return null;
    });
    try {
      await auditLogService.createAuditLog({
        actor: { type: ActorType.PLATFORM, metadata: {} },
        orgId: alert.orgId,
        ...(alert.projectId ? { projectId: alert.projectId } : {}),
        event: {
          type: EventType.ALERT_DELIVERY_FAILED,
          metadata: {
            alertId: alert.id,
            name: alert.name,
            resourceType: alert.resourceType,
            resourceId: alert.resourceId,
            resourceName,
            eventType: alert.eventType,
            status: anyDelivered ? "partial" : "failed",
            channels: failedChannels.map((result) => {
              const error = result.error ?? result.deliveryError;
              const plainAddresses = new Set(result.plainAddresses ?? []);
              const listed = (addresses: string[]) =>
                addresses
                  .filter((address) => plainAddresses.has(address.toLowerCase()))
                  .slice(0, MAX_AUDITED_ADDRESSES);
              return {
                channelId: result.channelId,
                channelName: result.channelName,
                channelType: result.channelType,
                ...(error ? { error: summarizeAuditedError(error) } : {}),
                ...(result.failedRecipients?.length
                  ? {
                      failedRecipients: listed(result.failedRecipients),
                      failedRecipientCount: result.failedRecipients.length
                    }
                  : {}),
                ...(result.refusedRecipients?.length
                  ? {
                      refusedRecipients: listed(result.refusedRecipients),
                      refusedRecipientCount: result.refusedRecipients.length
                    }
                  : {})
              };
            })
          }
        }
      });
    } catch (err) {
      logger.error(err, `Failed to record alert delivery failure in the audit log [alertId=${alert.id}]`);
    }
  };

  const $dispatchChannelWork = async (
    alert: TAlerts,
    provider: IResourceAlertProvider,
    channelWork: TChannelWork[],
    eventId?: string
  ): Promise<AlertDispatchOutcome> => {
    const alertContext: TAlertContext = {
      id: alert.id,
      name: alert.name,
      orgId: alert.orgId,
      projectId: alert.projectId,
      resourceType: alert.resourceType,
      resourceId: alert.resourceId,
      eventType: alert.eventType,
      condition: alert.condition
    };
    const viewUrl = await provider.buildViewUrl(alertContext);
    // Attached here, not by providers, because it belongs to the alert row and a provider that forgot it would drop it.
    const descriptionField = provider.sendsAlertDescription ? alertDescriptionField(alert.description) : {};

    const { decryptor } = await getAlertChannelCipher(kmsDataKeyService, {
      orgId: alert.orgId,
      projectId: alert.projectId
    });

    const directedChannelIds = channelWork
      .filter((work) => ALERT_CHANNEL_REGISTRY[work.channel.channelType as AlertChannelType]?.directed)
      .map((work) => work.channel.id);
    let recipientsByChannel = new Map<string, TAlertRecipient[]>();
    const directedConfigs = new Map<string, Buffer>();
    if (directedChannelIds.length) {
      const primaryDb = alertChannelRecipientDAL.primaryNode();
      const recipientRows = await alertChannelRecipientDAL.findChannelConfigsWithRecipients(
        directedChannelIds,
        primaryDb
      );
      const rowsByChannel = new Map<string, { principalType: string; principalId: string }[]>();
      recipientRows.forEach((row) => {
        directedConfigs.set(row.channelId, row.encryptedConfig);
        if (!row.principalType || !row.principalId) return;
        const list = rowsByChannel.get(row.channelId) ?? [];
        list.push({ principalType: row.principalType, principalId: row.principalId });
        rowsByChannel.set(row.channelId, list);
      });
      recipientsByChannel = await alertRecipientResolver.resolveMany(
        rowsByChannel,
        {
          orgId: alert.orgId,
          projectId: getRecipientScope(provider, alert.projectId).projectId
        },
        primaryDb
      );
    }

    const deps: TAlertChannelDeps = { smtpService, kmsDataKeyService, slackIntegrationDAL, alertSlackMessageDAL };

    const sendLimit = pLimit(ALERT_DELIVERY_CONCURRENCY);

    const channelResults = await Promise.all(
      channelWork.map(async ({ channel, due }): Promise<TChannelDispatchResult> => {
        const targetIds = due.map((target) => target.id);
        const base = { channelId: channel.id, channelName: channel.name, channelType: channel.channelType, targetIds };
        const definition = ALERT_CHANNEL_REGISTRY[channel.channelType as AlertChannelType];
        if (!definition) return { ...base, success: false, error: "Unknown channel type" };

        let config: Record<string, unknown>;
        try {
          config = decryptChannelConfig<Record<string, unknown>>(
            directedConfigs.get(channel.id) ?? channel.encryptedConfig,
            decryptor
          );
        } catch (err) {
          logger.error(err, `Failed to decrypt alert channel config [channelId=${channel.id}]`);
          return { ...base, success: false, error: "Failed to decrypt channel config" };
        }

        const builtPayload = provider.buildPayload(
          alertContext,
          due.map((target) => target.target),
          viewUrl
        );
        const describedPayload = { ...builtPayload, alert: { ...builtPayload.alert, ...descriptionField } };
        const payload =
          builtPayload.items.length === 1 && provider.messageResolver?.openingEvents.includes(alert.eventType)
            ? { ...describedPayload, resolvableTargetId: builtPayload.items[0].id }
            : describedPayload;

        try {
          if (definition.directed) {
            const recipients = recipientsByChannel.get(channel.id) ?? [];
            if (recipients.length === 0) {
              logger.warn(
                `Alert ${channel.channelType} channel has no resolvable recipients; skipping it this run [alertId=${alert.id}] [channelId=${channel.id}]`
              );
              return { ...base, success: false, skipped: true };
            }
            const batches = getRecipientBatches(config, recipients);
            const results = await Promise.all(
              batches.map((batch) =>
                sendLimit(() => definition.send({ channelId: channel.id, config, payload, recipients: batch, deps }))
              )
            );
            const failedRecipients = batches.flatMap((batch, i) =>
              results[i].success ? [] : batch.map((recipient) => recipient.email)
            );
            const refusedRecipients = results.flatMap((result) =>
              result.success ? (result.rejectedRecipients ?? []) : []
            );
            const undelivered = {
              ...(failedRecipients.length ? { failedRecipients } : {}),
              ...(refusedRecipients.length ? { refusedRecipients } : {}),
              plainAddresses: recipients.filter((recipient) => !recipient.userId).map((r) => r.email.toLowerCase())
            };
            const failures = results.filter((result) => !result.success);
            if (failures.length === results.length) {
              return { ...base, success: false, error: joinDistinctErrors(failures), ...undelivered };
            }
            const rejectedCount = refusedRecipients.length;
            if (rejectedCount > 0) {
              logger.warn(
                `Alert ${channel.channelType} channel had recipients refused by the mail server [alertId=${alert.id}] [channelId=${channel.id}] [refused=${rejectedCount}]`
              );
            }
            if (failures.length > 0) {
              logger.warn(
                `Alert ${channel.channelType} channel had partial delivery failures [alertId=${alert.id}] [channelId=${channel.id}]: ${failures
                  .map((f) => f.error)
                  .join("; ")}`
              );
            }
            return {
              ...base,
              success: true,
              ...undelivered,
              ...(failures.length ? { deliveryError: joinDistinctErrors(failures) } : {})
            };
          }

          const result = await sendLimit(() => definition.send({ channelId: channel.id, config, payload, deps }));
          return { ...base, ...result };
        } catch (err) {
          const error = err instanceof Error ? err.message : "Unknown error";
          logger.error(err, `Failed to dispatch alert ${channel.channelType} channel [alertId=${alert.id}]`);
          return { ...base, success: false, error };
        }
      })
    );

    const dispatched = channelResults.filter((result) => !result.skipped);
    if (dispatched.length === 0) return AlertDispatchOutcome.NoRecipients;

    const deliveries = dispatched.flatMap((result) => {
      const perTarget = new Map<string, boolean>((result.targetResults ?? []).map((t) => [t.targetId, t.success]));
      return result.targetIds.map((targetId) => ({
        targetId,
        channelId: result.channelId,
        channelType: result.channelType,
        status: (perTarget.get(targetId) ?? result.success) ? AlertRunStatus.SUCCESS : AlertRunStatus.FAILED
      }));
    });

    const errors = dispatched
      .filter((result) => result.error)
      .map((result) => `${result.channelType}: ${result.error}`);
    const anyDelivered = dispatched.some((result) => result.success);
    let status = AlertRunStatus.SUCCESS;
    if (errors.length > 0) status = anyDelivered ? AlertRunStatus.PARTIAL : AlertRunStatus.FAILED;
    const errorText = errors.length > 0 ? errors.join("\n") : undefined;

    if (errorText) {
      logger.error(`Alert delivery failed on one or more channels [alertId=${alert.id}]: ${errorText}`);
    }

    // Never fails the run: channels already sent, and throwing on the event path would re-notify.
    for (let attempt = 1; attempt <= HISTORY_WRITE_ATTEMPTS; attempt += 1) {
      try {
        // eslint-disable-next-line no-await-in-loop -- retrying the same insert is the point
        await alertHistoryDAL.createWithTargets(alert.id, { status, eventId }, deliveries);
        break;
      } catch (err) {
        if (attempt === HISTORY_WRITE_ATTEMPTS) {
          logger.error(err, `Failed to record alert history after delivery [alertId=${alert.id}]`);
          break;
        }
        logger.warn(err, `Failed to record alert history, retrying [attempt=${attempt}] [alertId=${alert.id}]`);
        // eslint-disable-next-line no-await-in-loop -- see above
        await sleep(HISTORY_WRITE_RETRY_DELAY_MS * attempt);
      }
    }

    if (provider.recordsFailedDeliveries) await $auditFailedDeliveries(alert, provider, dispatched);

    if (status === AlertRunStatus.FAILED) return AlertDispatchOutcome.DeliveryFailed;
    // A channel that reached only some destinations is recorded as delivered, so a retry would skip it.
    const anyChannelFailed = dispatched.some((result) => !result.success);
    return anyChannelFailed ? AlertDispatchOutcome.DeliveryPartial : AlertDispatchOutcome.DeliverySuccess;
  };

  const $buildChannelWork = (
    alert: TAlerts,
    channels: TAlertChannels[],
    targets: { target: unknown; id: string }[],
    alreadyAlerted?: Set<string>
  ): TChannelWork[] =>
    channels
      .map((channel) => {
        const due = alreadyAlerted
          ? targets.filter((target) => !alreadyAlerted.has(`${channel.id}:${target.id}`))
          : targets;
        const cap = ALERT_CHANNEL_REGISTRY[channel.channelType as AlertChannelType]?.maxTargetsPerRun;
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

  const $getProvider = (alert: TAlerts, discovery: "findScheduledTargets" | "findEventTargets") => {
    const provider = alertProviderRegistry.get(alert.resourceType);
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
  };

  const runAlert = async (alert: TAlerts, opts?: { asOf?: Date }): Promise<AlertDispatchOutcome> => {
    const provider = $getProvider(alert, "findScheduledTargets");
    if (!provider?.findScheduledTargets) return AlertDispatchOutcome.NoProvider;

    const channels = await alertChannelDAL.findByAlertId(alert.id, { enabled: true, readFromPrimary: true });
    if (channels.length === 0) return AlertDispatchOutcome.NoChannels;

    const window = provider.dedupWindowHours?.(alert.condition) ?? DEFAULT_DEDUP_WINDOW_HOURS;
    const dueTargets = await provider.findScheduledTargets({
      orgId: alert.orgId,
      projectId: alert.projectId,
      resourceId: alert.resourceId,
      eventType: alert.eventType,
      condition: alert.condition,
      asOf: opts?.asOf ?? new Date(),
      alreadyAlerted: {
        alertId: alert.id,
        channelIds: channels.map((channel) => channel.id),
        since: getDedupCutoff(window)
      }
    });
    if (dueTargets.length === 0) return AlertDispatchOutcome.NoDueTargets;

    const targets = dueTargets.map((target) => ({ target, id: provider.targetId(target) }));

    const recentlyAlerted = await alertHistoryDAL.findRecentlyAlertedTargets(
      alert.id,
      targets.map((target) => target.id),
      window
    );
    const alertedSet = new Set(recentlyAlerted.map((row) => `${row.channelId}:${row.targetId}`));

    const channelWork = $buildChannelWork(alert, channels, targets, alertedSet);
    if (channelWork.length === 0) return AlertDispatchOutcome.AllDeduped;

    return $dispatchChannelWork(alert, provider, channelWork);
  };

  type TAlertEventInput = {
    eventId: string;
    eventType: string;
    occurredAt: Date;
    targetIds: string[];
    payload: Record<string, unknown>;
  };

  const $dispatchEvent = async (alert: TAlerts, input: TAlertEventInput): Promise<AlertDispatchOutcome> => {
    const provider = $getProvider(alert, "findEventTargets");
    if (!provider?.findEventTargets) return AlertDispatchOutcome.NoProvider;

    const [enabledChannels, alreadyDelivered] = await Promise.all([
      alertChannelDAL.findByAlertId(alert.id, { enabled: true, readFromPrimary: true }),
      alertHistoryDAL.findDeliveredChannelIdsForEvent(alert.id, input.eventId)
    ]);
    const skip = new Set(alreadyDelivered);
    const channels = enabledChannels.filter(
      (channel) => !skip.has(channel.id) && new Date(channel.createdAt) <= new Date(input.occurredAt)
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

    return $dispatchChannelWork(alert, provider, $buildChannelWork(alert, channels, targets), input.eventId);
  };

  const runAlertForEvent = async (alert: TAlerts, input: TAlertEventInput): Promise<AlertDispatchOutcome> => {
    const outcome = await $dispatchEvent(alert, input);
    if (!alertProviderRegistry.get(alert.resourceType)?.messageResolver?.openingEvents.includes(alert.eventType)) {
      return outcome;
    }

    // A target that closed before its message was stored had nothing to edit when the closing event ran.
    const errors = await alertMessageResolution
      .resolveMessages({
        orgId: alert.orgId,
        projectId: alert.projectId,
        resourceType: alert.resourceType,
        targetIds: input.targetIds
      })
      .catch((err: unknown) => [err instanceof Error ? err.message : "Unknown error"]);
    if (errors.length === 0) return outcome;

    logger.warn(`Failed to update closed alert messages [alertId=${alert.id}]: ${errors.join("; ")}`);
    // Retrying the whole event could post it again, so only the edit is retried.
    await eventEmitter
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
  };

  return { runAlert, runAlertForEvent };
};
