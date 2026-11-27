import { Knex } from "knex";
import { z } from "zod";

import { TableName, TAlertChannels, TAlerts, TAlertsInsert } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TSlackIntegrationService } from "@app/domains/platform/workflow-integrations/ce/module";
import { Event as TAuditEvent, EventType } from "@app/ee/services/audit-log/audit-log-types";
import { PgSqlLock } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { BadRequestError, ConflictError, DatabaseError, NotFoundError } from "@app/lib/errors";

import { encryptChannelConfig, getAlertChannelCipher } from "./alert-channel-crypto-fns";
import { TAlertChannelDALFactory } from "./alert-channel-dal";
import { TAlertChannelMembershipDALFactory } from "./alert-channel-membership-dal";
import { TAlertChannelRecipientDALFactory } from "./alert-channel-recipient-dal";
import { TAlertChannelServiceFactory } from "./alert-channel-service";
import {
  TAlertChannelEmbedded,
  TAlertChannelInput,
  TChannelRecipientInput,
  TPreparedChannelCreate,
  TPreparedChannelUpdate
} from "./alert-channel-service-types";
import { AlertChannelType } from "./alert-channel-types";
import { TAlertDALFactory, TAlertWithChannels } from "./alert-dal";
import { TAlertHistoryDALFactory } from "./alert-history-dal";
import { getRecipientScope } from "./alert-principal-scope-fns";
import {
  getAlertEvent,
  getAlertResourceName,
  resolveAlertProjectId,
  TAlertProviderRegistry
} from "./alert-provider-registry";
import {
  TAlertLastRun,
  TAlertResponse,
  TCreateAlertDTO,
  TDeleteAlertDTO,
  TGetAlertDTO,
  TListAlertsDTO,
  TPrepareAlertForNewResourceDTO,
  TPrepareAlertForResourceDTO,
  TPrepareDefaultAlertDTO,
  TUpdateAlertDTO
} from "./alert-service-types";
import { TAlertSlackMessageDALFactory } from "./alert-slack-message-dal";
import {
  AlertAuditAction,
  AlertPermissionAction,
  AlertPrincipalType,
  AlertRunStatus,
  AlertTelemetryAction,
  IResourceAlertProvider,
  MAX_ALERTS_PER_RESOURCE,
  MAX_CHANNELS_PER_ALERT,
  MAX_RECIPIENTS_PER_CHANNEL,
  TAlertAuditInput,
  TAlertEventDefinition,
  TAlertFilters
} from "./alert-types";

export type TAlertServiceFactoryDep = {
  alertDAL: TAlertDALFactory;
  alertChannelDAL: Pick<
    TAlertChannelDALFactory,
    "findByAlertId" | "findByAlertIds" | "delete" | "create" | "countAlertsByWorkflowIntegrationId"
  >;
  alertChannelMembershipDAL: Pick<TAlertChannelMembershipDALFactory, "insertMany">;
  alertChannelRecipientDAL: Pick<TAlertChannelRecipientDALFactory, "findByChannelIds" | "insertMany">;
  alertChannelService: Pick<
    TAlertChannelServiceFactory,
    | "prepareChannelCreate"
    | "applyChannelCreate"
    | "prepareChannelUpdate"
    | "applyChannelUpdate"
    | "deleteChannel"
    | "getDetailsForChannels"
    | "filterRecipientsInScope"
  >;
  kmsDataKeyService: TKmsDataKeyService;
  alertSlackMessageDAL: Pick<TAlertSlackMessageDALFactory, "detachFromAlerts">;
  alertProviderRegistry: TAlertProviderRegistry;
  alertHistoryDAL: Pick<TAlertHistoryDALFactory, "findLatestByAlertIds">;
  slackIntegrationService: TSlackIntegrationService;
};

export type TAlertServiceFactory = ReturnType<typeof alertServiceFactory>;

// An alert write that has passed every check and is ready to be written.
type TAlertWritePlan =
  | {
      kind: "create";
      alert: TAlertsInsert;
      channels: TPreparedChannelCreate[];
      // Read before the transaction so refusing a create over the limit doesn't take a second connection.
      resourceName?: string | null;
    }
  | {
      kind: "update";
      alert: TAlerts;
      patch: Partial<Pick<TAlertsInsert, "name" | "description" | "condition" | "enabled">>;
      deleteChannelIds: string[];
      channelUpdates: TPreparedChannelUpdate[];
      channelCreates: TPreparedChannelCreate[];
    };

// What prepareAlertForResource returns. Its contents belong to this module: a caller only hands it back
// to applyPreparedAlert, inside the caller's own transaction.
const PREPARED_ALERT = Symbol("prepared alert");
export type TPreparedAlert = { readonly [PREPARED_ALERT]: TAlertWritePlan };

const getAuditEvent = (input: TAlertAuditInput): TAuditEvent => {
  if (input.action === AlertAuditAction.TestChannel) {
    const { test } = input;
    return {
      type: EventType.TEST_ALERT_CHANNEL,
      metadata: {
        channelId: test.channelId,
        channelType: test.channelType,
        resourceType: test.resourceType,
        resourceId: test.resourceId,
        resourceName: test.resourceName,
        success: test.success,
        deliveredTo: test.deliveredTo,
        error: test.error
      }
    };
  }
  const { alert } = input;
  const metadata = {
    alertId: alert.id,
    name: alert.name,
    resourceType: alert.resourceType,
    resourceId: alert.resourceId,
    resourceName: alert.resourceName ?? null,
    eventType: alert.eventType
  };
  if (input.action === AlertAuditAction.Create) return { type: EventType.CREATE_ALERT, metadata };
  if (input.action === AlertAuditAction.Update) return { type: EventType.UPDATE_ALERT, metadata };
  return { type: EventType.DELETE_ALERT, metadata };
};

export const alertServiceFactory = ({
  alertDAL,
  alertChannelDAL,
  alertChannelMembershipDAL,
  alertChannelRecipientDAL,
  alertChannelService,
  kmsDataKeyService,
  alertProviderRegistry,
  alertHistoryDAL,
  alertSlackMessageDAL,
  slackIntegrationService
}: TAlertServiceFactoryDep) => {
  const $getProvider = (resourceType: string): IResourceAlertProvider => {
    const provider = alertProviderRegistry.get(resourceType);
    if (!provider) {
      throw new BadRequestError({ message: `No alert provider is registered for resource type '${resourceType}'` });
    }
    return provider;
  };

  const $findAlertForActor = async (
    alertId: string,
    actor: TActorContext,
    options?: { readFromPrimary?: boolean }
  ): Promise<{ alert: TAlerts; provider: IResourceAlertProvider }> => {
    const notFound = new NotFoundError({ message: `Alert with ID '${alertId}' not found` });
    const alert = await alertDAL.findActiveById(alertId, options);
    if (!alert) throw notFound;
    // An alert in another org answers exactly like an unknown one, so a caller can't tell that the ID exists.
    if (alert.orgId !== actor.org.id) throw notFound;
    return { alert, provider: $getProvider(alert.resourceType) };
  };

  const $assertAlertPermission = (
    provider: IResourceAlertProvider,
    action: AlertPermissionAction,
    scope: { orgId: string; projectId?: string | null; resourceId?: string | null },
    actor: TActorContext
  ) =>
    provider.assertPermission({
      action,
      orgId: scope.orgId,
      projectId: scope.projectId,
      resourceId: scope.resourceId,
      actor
    });

  const $parseCondition = (event: TAlertEventDefinition, condition: unknown): unknown => {
    try {
      return event.conditionSchema.parse(condition);
    } catch (err) {
      const message = err instanceof z.ZodError ? err.issues.map((i) => i.message).join(", ") : "Invalid condition";
      throw new BadRequestError({ message: `Invalid alert condition: ${message}` });
    }
  };

  const $assertChannelCount = (count: number) => {
    if (count > MAX_CHANNELS_PER_ALERT) {
      throw new BadRequestError({
        message: `An alert can have at most ${MAX_CHANNELS_PER_ALERT} channels, and this would leave it with ${count}`
      });
    }
  };

  const $getResourceNames = async (
    provider: IResourceAlertProvider,
    orgId: string,
    resourceIds: (string | null | undefined)[]
  ): Promise<Map<string, string>> => {
    const ids = [...new Set(resourceIds.filter((id): id is string => Boolean(id)))];
    if (!ids.length || !provider.getResourceNames) return new Map();
    return provider.getResourceNames({ orgId, resourceIds: ids });
  };

  const $getResourceName = (provider: IResourceAlertProvider, alert: Pick<TAlerts, "orgId" | "resourceId">) =>
    getAlertResourceName(provider, alert.orgId, alert.resourceId);

  const $getLastRuns = async (
    provider: IResourceAlertProvider,
    alertIds: string[]
  ): Promise<Map<string, TAlertLastRun>> => {
    if (!provider.includeLastRun) return new Map();
    const runs = await alertHistoryDAL.findLatestByAlertIds(alertIds);
    return new Map(
      runs
        .filter((run) => run.triggeredAt)
        .map((run) => [run.alertId, { timestamp: run.triggeredAt as Date, status: run.status as AlertRunStatus }])
    );
  };

  const $getFilters = async (
    provider: IResourceAlertProvider,
    scope: { orgId: string; projectId: string | null },
    alerts: Pick<TAlerts, "id" | "condition">[]
  ): Promise<Map<string, TAlertFilters>> => {
    if (!provider.getFilters || alerts.length === 0) return new Map();
    return provider.getFilters({
      ...scope,
      alerts: alerts.map((alert) => ({ id: alert.id, condition: alert.condition }))
    });
  };

  const $assembleResponse = (
    provider: IResourceAlertProvider,
    alert: TAlerts,
    channels: TAlertChannelEmbedded[],
    extras: { resourceName: string | null; lastRun?: TAlertLastRun; filters?: TAlertFilters }
  ): TAlertResponse => ({
    id: alert.id,
    name: alert.name,
    description: alert.description ?? null,
    resourceType: alert.resourceType,
    resourceId: alert.resourceId ?? null,
    eventType: alert.eventType,
    triggerType: alert.triggerType,
    condition: alert.condition ?? null,
    enabled: alert.enabled,
    orgId: alert.orgId,
    projectId: alert.projectId ?? null,
    ...(provider.getResourceNames ? { resourceName: extras.resourceName } : {}),
    ...(provider.getFilters ? { filters: extras.filters ?? {} } : {}),
    channels,
    ...(provider.includeLastRun ? { lastRun: extras.lastRun ?? null } : {}),
    createdAt: alert.createdAt,
    updatedAt: alert.updatedAt
  });

  // The checks every new alert's channels go through, and the rows to write, once the caller has settled who may
  // create it and on what.
  const $planCreate = async (
    provider: IResourceAlertProvider,
    event: TAlertEventDefinition,
    condition: unknown,
    projectId: string | null,
    dto: TCreateAlertDTO
  ) => {
    if (!dto.channels || dto.channels.length === 0) {
      throw new BadRequestError({ message: "At least one channel is required" });
    }
    $assertChannelCount(dto.channels.length);

    await provider.assertChannelTypesAllowed?.({
      orgId: dto.actor.org.id,
      channelTypes: dto.channels.map((channel) => channel.channelType)
    });

    const cipher = await getAlertChannelCipher(kmsDataKeyService, { orgId: dto.actor.org.id, projectId });
    const recipientScope = getRecipientScope(provider, projectId);

    const channels: TPreparedChannelCreate[] = [];
    for (const channelInput of dto.channels) {
      // eslint-disable-next-line no-await-in-loop -- each channel's recipients are checked in turn
      const prepared = await alertChannelService.prepareChannelCreate(
        {
          name: channelInput.name,
          channelType: channelInput.channelType,
          config: channelInput.config ?? {},
          enabled: channelInput.enabled,
          recipients: channelInput.recipients,
          orgId: dto.actor.org.id,
          projectId,
          recipientScope,
          actor: dto.actor,
          createdByActorId: dto.actor.principal.id,
          createdByActorType: dto.actor.principal.type
        },
        cipher.encryptor
      );
      channels.push(prepared);
    }

    const plan: TAlertWritePlan = {
      kind: "create",
      alert: {
        name: dto.name,
        description: dto.description,
        resourceType: dto.resourceType,
        resourceId: dto.resourceId,
        eventType: dto.eventType,
        triggerType: event.triggerType,
        condition: condition != null ? JSON.stringify(condition) : null,
        enabled: dto.enabled ?? true,
        orgId: dto.actor.org.id,
        projectId,
        createdByActorId: dto.actor.principal.id,
        createdByActorType: dto.actor.principal.type
      },
      channels
    };
    return { plan, cipher };
  };

  const $prepareCreate = async (dto: TCreateAlertDTO) => {
    const provider = $getProvider(dto.resourceType);
    if (!dto.resourceId && !provider.supportsScopeWideAlerts) {
      throw new BadRequestError({
        message: `Alerts for resource type '${dto.resourceType}' must be bound to a specific resource. Pass resourceId.`
      });
    }

    const projectId = await resolveAlertProjectId(provider, {
      orgId: dto.actor.org.id,
      projectId: dto.projectId,
      resourceId: dto.resourceId
    });

    const event = getAlertEvent(provider, dto.eventType);
    const condition = $parseCondition(event, dto.condition);

    await $assertAlertPermission(
      provider,
      AlertPermissionAction.Create,
      { orgId: dto.actor.org.id, projectId, resourceId: dto.resourceId },
      dto.actor
    );

    await provider.assertResourceInScope({
      orgId: dto.actor.org.id,
      projectId,
      resourceId: dto.resourceId
    });

    await provider.assertConditionInScope?.({ projectId, resourceId: dto.resourceId, condition });

    if (dto.resourceId && !provider.supportsMultipleAlertsPerEvent) {
      const duplicate = await alertDAL.findScopedDuplicate({
        orgId: dto.actor.org.id,
        projectId,
        resourceType: dto.resourceType,
        resourceId: dto.resourceId,
        eventType: dto.eventType
      });
      if (duplicate) {
        throw new BadRequestError({ message: "An alert for this resource and event already exists" });
      }
    }

    const { plan, cipher } = await $planCreate(provider, event, condition, projectId, dto);
    if (plan.kind === "create" && dto.resourceId && provider.supportsMultipleAlertsPerEvent) {
      plan.resourceName = await getAlertResourceName(provider, dto.actor.org.id, dto.resourceId);
    }
    return { plan, provider, cipher };
  };

  const $prepareUpdate = async (alert: TAlerts, provider: IResourceAlertProvider, dto: TUpdateAlertDTO) => {
    await $assertAlertPermission(
      provider,
      AlertPermissionAction.Edit,
      { orgId: alert.orgId, projectId: alert.projectId, resourceId: alert.resourceId },
      dto.actor
    );

    let condition: unknown;
    if (dto.condition !== undefined) {
      condition = $parseCondition(getAlertEvent(provider, alert.eventType), dto.condition);
      await provider.assertConditionInScope?.({
        projectId: alert.projectId,
        resourceId: alert.resourceId,
        condition,
        previousCondition: alert.condition
      });
    }
    if (dto.channels !== undefined && dto.channels.length === 0) {
      throw new BadRequestError({ message: "At least one channel is required" });
    }
    if (dto.channels !== undefined) $assertChannelCount(dto.channels.length);

    // Read from the primary: the plan below decides which channels to keep, update or delete, and is
    // applied later in the caller's transaction.
    const existing = await alertChannelDAL.findByAlertId(alert.id, { readFromPrimary: true });
    const existingById = new Map<string, TAlertChannels>(existing.map((channel) => [channel.id, channel]));

    if (dto.channels && provider.assertChannelTypesAllowed) {
      await provider.assertChannelTypesAllowed({
        orgId: alert.orgId,
        channelTypes: dto.channels
          .filter((channel) => {
            const existingChannel = channel.id ? existingById.get(channel.id) : undefined;
            return (
              !existingChannel ||
              existingChannel.channelType !== channel.channelType ||
              (!existingChannel.enabled && channel.enabled === true)
            );
          })
          .map((channel) => channel.channelType)
      });
    }

    const scope = { orgId: alert.orgId, projectId: alert.projectId };
    const cipher = await getAlertChannelCipher(kmsDataKeyService, scope);

    const deleteChannelIds: string[] = [];
    const channelUpdates: TPreparedChannelUpdate[] = [];
    const channelCreates: TPreparedChannelCreate[] = [];
    if (dto.channels !== undefined) {
      const recipientScope = getRecipientScope(provider, alert.projectId);
      const incomingIds = new Set(dto.channels.filter((channel) => channel.id).map((channel) => channel.id as string));
      for (const id of incomingIds) {
        if (!existingById.has(id)) {
          throw new BadRequestError({ message: `Channel '${id}' does not belong to this alert` });
        }
      }
      existing
        .filter((channel) => !incomingIds.has(channel.id))
        .forEach((channel) => deleteChannelIds.push(channel.id));

      for (const channelInput of dto.channels) {
        if (channelInput.id) {
          // eslint-disable-next-line no-await-in-loop -- each channel's recipients are checked in turn
          const prepared = await alertChannelService.prepareChannelUpdate(
            {
              channelId: channelInput.id,
              channelType: channelInput.channelType,
              name: channelInput.name,
              config: channelInput.config,
              enabled: channelInput.enabled,
              recipients: channelInput.recipients,
              recipientScope,
              actor: dto.actor
            },
            existingById.get(channelInput.id) as TAlertChannels,
            cipher
          );
          channelUpdates.push(prepared);
        } else {
          // eslint-disable-next-line no-await-in-loop -- each channel's recipients are checked in turn
          const prepared = await alertChannelService.prepareChannelCreate(
            {
              name: channelInput.name,
              channelType: channelInput.channelType,
              config: channelInput.config ?? {},
              enabled: channelInput.enabled,
              recipients: channelInput.recipients,
              orgId: alert.orgId,
              projectId: alert.projectId,
              recipientScope,
              actor: dto.actor,
              createdByActorId: alert.createdByActorId ?? null,
              createdByActorType: alert.createdByActorType
            },
            cipher.encryptor
          );
          channelCreates.push(prepared);
        }
      }
    }

    const plan: TAlertWritePlan = {
      kind: "update",
      alert,
      patch: {
        ...(dto.name !== undefined ? { name: dto.name } : {}),
        ...(dto.description !== undefined ? { description: dto.description } : {}),
        ...(dto.condition !== undefined ? { condition: condition != null ? JSON.stringify(condition) : null } : {}),
        ...(dto.enabled !== undefined ? { enabled: dto.enabled } : {})
      },
      deleteChannelIds,
      channelUpdates,
      channelCreates
    };
    return { plan, cipher };
  };

  // Counted under a lock in the insert's transaction, since the unique index doesn't cover these resources and two
  // creates that each counted before the other committed would both get through.
  const $assertAlertCapacity = async (
    { alert, resourceName }: Extract<TAlertWritePlan, { kind: "create" }>,
    tx: Knex
  ) => {
    const provider = $getProvider(alert.resourceType);
    if (!alert.resourceId || !provider.supportsMultipleAlertsPerEvent) return;

    await tx.raw("SELECT pg_advisory_xact_lock(?)", [
      PgSqlLock.AlertsPerResource(alert.resourceType, alert.resourceId)
    ]);
    const alertCount = await alertDAL.countForResource(
      {
        orgId: alert.orgId,
        projectId: alert.projectId,
        resourceType: alert.resourceType,
        resourceId: alert.resourceId
      },
      tx
    );
    if (alertCount < MAX_ALERTS_PER_RESOURCE) return;

    throw new BadRequestError({
      message: `${resourceName ? `'${resourceName}'` : "This resource"} can have at most ${MAX_ALERTS_PER_RESOURCE} alerts. Delete one before adding another.`
    });
  };

  const $applyPlan = async (plan: TAlertWritePlan, tx: Knex): Promise<TAlerts> => {
    if (plan.kind === "create") {
      await $assertAlertCapacity(plan, tx);
      let createdAlert: TAlerts;
      try {
        createdAlert = await alertDAL.create(plan.alert, tx);
      } catch (err) {
        // findScopedDuplicate reads the replica, so two concurrent creates can both pass it.
        if (
          err instanceof DatabaseError &&
          (err.error as { code?: string })?.code === DatabaseErrorCode.UniqueViolation
        ) {
          throw new BadRequestError({ message: "An alert for this resource and event already exists" });
        }
        throw err;
      }
      for (const prepared of plan.channels) {
        // eslint-disable-next-line no-await-in-loop -- one shared tx connection; writes must be serial
        const channel = await alertChannelService.applyChannelCreate(prepared, tx);
        // eslint-disable-next-line no-await-in-loop -- one shared tx connection; writes must be serial
        await alertChannelMembershipDAL.insertMany([{ alertId: createdAlert.id, channelId: channel.id }], tx);
      }
      return createdAlert;
    }

    // The plan was built from a read taken before this transaction, so two overlapping saves could each
    // delete or overwrite the other's channels. The table's update trigger bumps updatedAt on every write,
    // so it works as a version: refuse if it moved, and write the row so a save still in flight sees this one.
    const current = await alertDAL.findByIdForUpdate(plan.alert.id, tx);
    if (!current) throw new NotFoundError({ message: `Alert with ID '${plan.alert.id}' not found` });
    if (current.updatedAt.getTime() !== plan.alert.updatedAt.getTime()) {
      throw new ConflictError({ message: "This alert was changed while you were saving it. Reload and try again." });
    }
    const updatedAlert =
      Object.keys(plan.patch).length > 0
        ? await alertDAL.updateById(plan.alert.id, plan.patch, tx)
        : await alertDAL.touchById(plan.alert.id, tx);
    for (const channelId of plan.deleteChannelIds) {
      // eslint-disable-next-line no-await-in-loop -- one shared tx connection; writes must be serial
      await alertChannelService.deleteChannel(channelId, tx);
    }
    for (const prepared of plan.channelUpdates) {
      // eslint-disable-next-line no-await-in-loop -- one shared tx connection; writes must be serial
      await alertChannelService.applyChannelUpdate(prepared, tx);
    }
    for (const prepared of plan.channelCreates) {
      // eslint-disable-next-line no-await-in-loop -- one shared tx connection; writes must be serial
      const channel = await alertChannelService.applyChannelCreate(prepared, tx);
      // eslint-disable-next-line no-await-in-loop -- one shared tx connection; writes must be serial
      await alertChannelMembershipDAL.insertMany([{ alertId: plan.alert.id, channelId: channel.id }], tx);
    }
    return updatedAlert;
  };

  // Spreads recipients over as many channels of one type as they need, reusing that type's existing channels
  // in order so their ids, names and settings survive, and keeps every other channel as it is.
  const $channelsWithRecipients = (
    existing: TAlertWithChannels | undefined,
    { channelType, recipients }: { channelType: AlertChannelType; recipients: TChannelRecipientInput[] }
  ): TAlertChannelInput[] => {
    const sameType = existing?.channels.filter((channel) => channel.channelType === channelType) ?? [];
    const label = channelType.charAt(0).toUpperCase() + channelType.slice(1);

    const replaced: TAlertChannelInput[] = [];
    for (let i = 0; i < recipients.length; i += MAX_RECIPIENTS_PER_CHANNEL) {
      const index = replaced.length;
      replaced.push({
        ...(sameType[index] ? { id: sameType[index].id } : {}),
        name: sameType[index]?.name ?? (index === 0 ? label : `${label} ${index + 1}`),
        channelType,
        recipients: recipients.slice(i, i + MAX_RECIPIENTS_PER_CHANNEL)
      });
    }

    const others: TAlertChannelInput[] = (existing?.channels ?? [])
      .filter((channel) => channel.channelType !== channelType)
      .map((channel) => ({
        id: channel.id,
        name: channel.name,
        channelType: channel.channelType as AlertChannelType,
        enabled: channel.enabled
      }));

    return [...replaced, ...others];
  };

  // For a service that keeps one alert on each of its own resources (eg a secret's reminder): creates it or
  // updates it, with every check the alert API runs, and returns it ready for applyPreparedAlert inside the
  // caller's transaction. Nothing is written here.
  const prepareAlertForResource = async (dto: TPrepareAlertForResourceDTO): Promise<TPreparedAlert> => {
    const { resourceType, resourceId, projectId, eventType, name, channels, actor } = dto;
    const [existing] = await alertDAL.findWithChannelsForResources({ resourceType, resourceIds: [resourceId] });
    const alertChannels =
      "replaceAll" in channels ? channels.replaceAll : $channelsWithRecipients(existing, channels.replaceRecipients);

    const { plan } = existing
      ? await $prepareUpdate(existing, $getProvider(resourceType), {
          alertId: existing.id,
          name,
          channels: alertChannels,
          actor
        })
      : await $prepareCreate({
          name,
          resourceType,
          resourceId,
          eventType,
          condition: null,
          projectId,
          channels: alertChannels,
          actor
        });
    return { [PREPARED_ALERT]: plan };
  };

  // For a service that lets a user choose a resource's alerts while creating it. The resource doesn't exist yet,
  // so nothing here can check the caller's permission on it or that it's in scope: the caller does both before
  // calling this, then applies the result in the transaction that creates the resource.
  const prepareAlertForNewResource = async ({
    resourceType,
    resourceId,
    projectId,
    eventType,
    name,
    channels,
    actor
  }: TPrepareAlertForNewResourceDTO): Promise<TPreparedAlert> => {
    const provider = $getProvider(resourceType);
    const event = getAlertEvent(provider, eventType);
    const condition = $parseCondition(event, null);
    const { plan } = await $planCreate(provider, event, condition, projectId, {
      name,
      resourceType,
      resourceId,
      eventType,
      projectId,
      channels,
      actor
    });
    return { [PREPARED_ALERT]: plan };
  };

  const applyPreparedAlert = async (prepared: TPreparedAlert, tx: Knex): Promise<void> => {
    await $applyPlan(prepared[PREPARED_ALERT], tx);
  };

  // Built as the platform, so none of the permission or recipient checks a user's create runs apply: nobody
  // asked for this alert, and its recipients are project-wide principals that resolve at send time.
  const prepareDefaultAlert = async ({
    orgId,
    projectId,
    resourceType,
    resourceId,
    eventType,
    name,
    recipients
  }: TPrepareDefaultAlertDTO): Promise<TPreparedAlert> => {
    const provider = $getProvider(resourceType);
    const event = getAlertEvent(provider, eventType);
    const cipher = await getAlertChannelCipher(kmsDataKeyService, { orgId, projectId });

    const plan: TAlertWritePlan = {
      kind: "create",
      alert: {
        name,
        resourceType,
        resourceId,
        eventType,
        triggerType: event.triggerType,
        condition: null,
        enabled: true,
        orgId,
        projectId,
        createdByActorId: null,
        createdByActorType: ActorType.PLATFORM
      },
      channels: [
        {
          row: {
            name: "Email",
            channelType: AlertChannelType.EMAIL,
            encryptedConfig: encryptChannelConfig({}, cipher.encryptor),
            workflowIntegrationId: null,
            enabled: true,
            orgId,
            projectId,
            createdByActorId: null,
            createdByActorType: ActorType.PLATFORM
          },
          recipients
        }
      ]
    };
    return { [PREPARED_ALERT]: plan };
  };

  const createAlert = async (dto: TCreateAlertDTO): Promise<TAlertResponse> => {
    const { plan, provider, cipher } = await $prepareCreate(dto);

    const { created, channels } = await alertDAL.transaction(async (tx) => {
      const createdAlert = await $applyPlan(plan, tx);
      const attachedChannels = await alertChannelDAL.findByAlertId(createdAlert.id, {}, tx);
      const details = await alertChannelService.getDetailsForChannels(attachedChannels, cipher, tx);
      return { created: createdAlert, channels: details };
    });

    const filters = await $getFilters(provider, { orgId: created.orgId, projectId: created.projectId ?? null }, [
      created
    ]);
    return $assembleResponse(provider, created, channels, {
      resourceName: await $getResourceName(provider, created),
      filters: filters.get(created.id)
    });
  };

  const getAlertById = async (dto: TGetAlertDTO): Promise<TAlertResponse> => {
    const { alert, provider } = await $findAlertForActor(dto.alertId, dto.actor);

    await $assertAlertPermission(
      provider,
      AlertPermissionAction.Read,
      { orgId: alert.orgId, projectId: alert.projectId, resourceId: alert.resourceId },
      dto.actor
    );

    const channels = await alertChannelDAL.findByAlertId(alert.id);
    const cipher = await getAlertChannelCipher(kmsDataKeyService, { orgId: alert.orgId, projectId: alert.projectId });
    const details = await alertChannelService.getDetailsForChannels(channels, cipher);
    const lastRuns = await $getLastRuns(provider, [alert.id]);
    const filters = await $getFilters(provider, { orgId: alert.orgId, projectId: alert.projectId ?? null }, [alert]);
    return $assembleResponse(provider, alert, details, {
      resourceName: await $getResourceName(provider, alert),
      lastRun: lastRuns.get(alert.id),
      filters: filters.get(alert.id)
    });
  };

  const listAlerts = async (dto: TListAlertsDTO): Promise<TAlertResponse[]> => {
    const provider = $getProvider(dto.resourceType);
    const projectId = await resolveAlertProjectId(provider, {
      orgId: dto.actor.org.id,
      projectId: dto.projectId,
      resourceId: dto.resourceId
    });
    await $assertAlertPermission(
      provider,
      AlertPermissionAction.Read,
      { orgId: dto.actor.org.id, projectId, resourceId: dto.resourceId },
      dto.actor
    );

    const alerts = await alertDAL.findActiveByScope({
      orgId: dto.actor.org.id,
      resourceType: dto.resourceType,
      resourceId: dto.resourceId ?? (provider.supportsScopeWideAlerts ? null : undefined),
      projectId,
      ...(dto.enabled !== undefined ? { enabled: dto.enabled } : {})
    });
    if (alerts.length === 0) return [];

    const channels = await alertChannelDAL.findByAlertIds(alerts.map((alert) => alert.id));
    const cipher = await getAlertChannelCipher(kmsDataKeyService, { orgId: dto.actor.org.id, projectId });
    const details = await alertChannelService.getDetailsForChannels(channels, cipher);

    const lastRuns = await $getLastRuns(
      provider,
      alerts.map((alert) => alert.id)
    );
    const filters = await $getFilters(provider, { orgId: dto.actor.org.id, projectId }, alerts);
    const resourceNames = await $getResourceNames(
      provider,
      dto.actor.org.id,
      alerts.map((alert) => alert.resourceId)
    );

    const detailById = new Map(details.map((detail) => [detail.id, detail]));
    const channelIdsByAlert = new Map<string, string[]>();
    channels.forEach((channel) => {
      const list = channelIdsByAlert.get(channel.alertId) ?? [];
      list.push(channel.id);
      channelIdsByAlert.set(channel.alertId, list);
    });

    return alerts.map((alert) =>
      $assembleResponse(
        provider,
        alert,
        (channelIdsByAlert.get(alert.id) ?? [])
          .map((id) => detailById.get(id))
          .filter((detail): detail is TAlertChannelEmbedded => Boolean(detail)),
        {
          resourceName: (alert.resourceId && resourceNames.get(alert.resourceId)) || null,
          lastRun: lastRuns.get(alert.id),
          filters: filters.get(alert.id)
        }
      )
    );
  };

  const updateAlert = async (dto: TUpdateAlertDTO): Promise<TAlertResponse> => {
    // Read from the primary: the update plan is built from this row and its channels.
    const { alert, provider } = await $findAlertForActor(dto.alertId, dto.actor, { readFromPrimary: true });
    const { plan, cipher } = await $prepareUpdate(alert, provider, dto);

    const { updated, channels } = await alertDAL.transaction(async (tx) => {
      const updatedAlert = await $applyPlan(plan, tx);
      const attachedChannels = await alertChannelDAL.findByAlertId(updatedAlert.id, {}, tx);
      const details = await alertChannelService.getDetailsForChannels(attachedChannels, cipher, tx);
      return { updated: updatedAlert, channels: details };
    });

    const lastRuns = await $getLastRuns(provider, [updated.id]);
    const filters = await $getFilters(provider, { orgId: updated.orgId, projectId: updated.projectId ?? null }, [
      updated
    ]);
    return $assembleResponse(provider, updated, channels, {
      resourceName: await $getResourceName(provider, updated),
      lastRun: lastRuns.get(updated.id),
      filters: filters.get(updated.id)
    });
  };

  const $deleteAlertsByFilter = async (
    filter: Parameters<typeof alertDAL.delete>[0],
    tx: Knex,
    { keepSlackMessages = false }: { keepSlackMessages?: boolean } = {}
  ): Promise<number> => {
    const alerts = await alertDAL.find(filter, { tx });
    // Deleting a resource closes its open requests, and their Slack messages still need that update.
    if (keepSlackMessages) {
      await alertSlackMessageDAL.detachFromAlerts(
        alerts.map((alert) => alert.id),
        tx
      );
    }
    const channels = await alertChannelDAL.findByAlertIds(
      alerts.map((alert) => alert.id),
      tx
    );

    const deleted = await alertDAL.delete(filter, tx);
    if (channels.length > 0) {
      await alertChannelDAL.delete({ $in: { id: [...new Set(channels.map((channel) => channel.id))] } }, tx);
    }
    return deleted.length;
  };

  const deleteAlert = async (
    dto: TDeleteAlertDTO
  ): Promise<{
    id: string;
    name: string;
    resourceType: string;
    resourceId: string | null;
    resourceName: string | null;
    eventType: string;
    condition: unknown;
    filters?: TAlertFilters;
    orgId: string;
    projectId: string | null;
  }> => {
    const { alert, provider } = await $findAlertForActor(dto.alertId, dto.actor);

    await $assertAlertPermission(
      provider,
      AlertPermissionAction.Delete,
      { orgId: alert.orgId, projectId: alert.projectId, resourceId: alert.resourceId },
      dto.actor
    );

    const resourceName = await $getResourceName(provider, alert);
    const filters = await $getFilters(provider, { orgId: alert.orgId, projectId: alert.projectId ?? null }, [alert]);
    await alertDAL.transaction((tx) => $deleteAlertsByFilter({ id: alert.id }, tx));

    return {
      id: alert.id,
      name: alert.name,
      resourceType: alert.resourceType,
      resourceId: alert.resourceId ?? null,
      resourceName,
      eventType: alert.eventType,
      condition: alert.condition ?? null,
      ...(provider.getFilters ? { filters: filters.get(alert.id) ?? {} } : {}),
      orgId: alert.orgId,
      projectId: alert.projectId ?? null
    };
  };

  const $reapAlerts = async (
    filter: { orgId?: string; projectId?: string; resourceType: string; resourceId: string },
    tx?: Knex
  ): Promise<number> => {
    const run = (trx: Knex) => $deleteAlertsByFilter(filter, trx, { keepSlackMessages: true });

    return tx ? run(tx) : alertDAL.transaction(run);
  };

  const deleteAlertsForResource = async (
    {
      orgId,
      projectId,
      resourceType,
      resourceId
    }: { orgId: string; projectId?: string; resourceType: string; resourceId: string },
    tx?: Knex
  ): Promise<number> => $reapAlerts({ orgId, resourceType, resourceId, ...(projectId ? { projectId } : {}) }, tx);

  const deleteAlertsForDeletedResource = async (
    { resourceType, resourceId }: { resourceType: string; resourceId: string },
    tx?: Knex
  ): Promise<number> => $reapAlerts({ resourceType, resourceId }, tx);

  const deleteAlertsForDeletedResources = async (
    { resourceType, resourceIds }: { resourceType: string; resourceIds: string[] },
    tx?: Knex
  ): Promise<number> => {
    if (resourceIds.length === 0) return 0;
    const run = (trx: Knex) =>
      $deleteAlertsByFilter({ resourceType, $in: { resourceId: resourceIds } }, trx, { keepSlackMessages: true });
    return tx ? run(tx) : alertDAL.transaction(run);
  };

  // For alerts that name a deleted resource inside their condition rather than in resourceId; the owning provider's
  // DAL selects them.
  const deleteAlertsByIds = async (alertIds: string[], tx: Knex): Promise<number> => {
    if (alertIds.length === 0) return 0;
    return $deleteAlertsByFilter({ $in: { id: alertIds } }, tx);
  };

  // For a resource that is recreated under a new id (eg a secret moved between folders), so its alerts
  // and their history follow it instead of being rebuilt.
  const moveAlertsToResource = async (
    {
      resourceType,
      fromResourceId,
      toResourceId
    }: { resourceType: string; fromResourceId: string; toResourceId: string },
    tx: Knex
  ): Promise<void> => {
    await alertDAL.update({ resourceType, resourceId: fromResourceId }, { resourceId: toResourceId }, tx);
  };

  // For a resource recreated under a new id in the same project while the original stays (eg a secret moved
  // out of a folder whose approval policy holds the source until the request merges), so both keep working
  // alerts. Channel configs are copied still encrypted, which is only valid because both ids share the
  // project's cipher, so only that project's alerts are copied. No KMS call, so it is safe in the caller's
  // transaction.
  const copyAlertsToResource = async (
    {
      resourceType,
      projectId,
      fromResourceId,
      toResourceId
    }: { resourceType: string; projectId: string; fromResourceId: string; toResourceId: string },
    tx: Knex
  ): Promise<void> => {
    const alerts = await alertDAL.find({ resourceType, resourceId: fromResourceId, projectId }, { tx });
    if (alerts.length === 0) return;

    const channels = await alertChannelDAL.findByAlertIds(
      alerts.map((alert) => alert.id),
      tx
    );
    const recipients = await alertChannelRecipientDAL.findByChannelIds(
      channels.map((channel) => channel.id),
      tx
    );

    for (const alert of alerts) {
      const { id: alertId, createdAt, updatedAt, condition, ...alertFields } = alert;
      // eslint-disable-next-line no-await-in-loop -- one shared tx connection; writes must be serial
      const copiedAlert = await alertDAL.create(
        {
          ...alertFields,
          resourceId: toResourceId,
          condition: condition != null ? JSON.stringify(condition) : null
        },
        tx
      );
      for (const channel of channels.filter((row) => row.alertId === alertId)) {
        const {
          id: channelId,
          alertId: channelAlertId,
          createdAt: channelCreatedAt,
          updatedAt: channelUpdatedAt,
          ...channelFields
        } = channel;
        // eslint-disable-next-line no-await-in-loop -- one shared tx connection; writes must be serial
        const copiedChannel = await alertChannelDAL.create(channelFields, tx);
        // eslint-disable-next-line no-await-in-loop -- one shared tx connection; writes must be serial
        await alertChannelMembershipDAL.insertMany([{ alertId: copiedAlert.id, channelId: copiedChannel.id }], tx);
        const channelRecipients = recipients.filter((recipient) => recipient.channelId === channel.id);
        if (channelRecipients.length > 0) {
          // eslint-disable-next-line no-await-in-loop -- one shared tx connection; writes must be serial
          await alertChannelRecipientDAL.insertMany(
            channelRecipients.map(({ principalType, principalId }) => ({
              channelId: copiedChannel.id,
              principalType,
              principalId
            })),
            tx
          );
        }
      }
    }
  };

  const findOrphanedResourceIds = (
    input: { resourceType: string; resourceTable: TableName; limit: number },
    tx?: Knex
  ) => alertDAL.findOrphanedResourceIds(input, tx);

  const findRecipientsForResources = (
    input: {
      resourceType: string;
      resourceIds: string[];
      channelType: AlertChannelType;
      principalType: AlertPrincipalType;
    },
    tx?: Knex
  ) => alertDAL.findRecipientsForResources(input, tx);

  const filterRecipientsInScope = (
    scope: { orgId: string; projectId?: string | null },
    recipients: TChannelRecipientInput[],
    tx?: Knex
  ) => alertChannelService.filterRecipientsInScope(scope, recipients, tx);

  const getTelemetryEvent = (
    action: AlertTelemetryAction,
    alert: {
      resourceType: string;
      orgId: string;
      projectId: string | null;
      resourceId: string | null;
      eventType: string;
    }
  ) =>
    alertProviderRegistry.get(alert.resourceType)?.getTelemetryEvent?.({
      action,
      orgId: alert.orgId,
      projectId: alert.projectId,
      resourceId: alert.resourceId,
      eventType: alert.eventType
    });

  // For the Slack integration delete dialog: how many alerts would stop posting. The integration's read check (and its
  // not-found message) comes from Workflow Integrations.
  const countAlertsUsingSlackIntegration = async ({ actor, id }: { actor: TActorContext; id: string }) => {
    await slackIntegrationService.assertCanRead({ actor, id });
    return alertChannelDAL.countAlertsByWorkflowIntegrationId(id);
  };

  return {
    countAlertsUsingSlackIntegration,
    getTelemetryEvent,
    getAuditEvent,
    createAlert,
    prepareAlertForResource,
    prepareAlertForNewResource,
    prepareDefaultAlert,
    applyPreparedAlert,
    getAlertById,
    listAlerts,
    updateAlert,
    deleteAlert,
    deleteAlertsForResource,
    deleteAlertsForDeletedResource,
    deleteAlertsForDeletedResources,
    deleteAlertsByIds,
    moveAlertsToResource,
    copyAlertsToResource,
    findRecipientsForResources,
    findOrphanedResourceIds,
    filterRecipientsInScope
  };
};
