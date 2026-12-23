import { z } from "zod";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError, StateConflictError } from "@app/domains/lib/errors";
import { ResourceLimit, ResourceLimits, TLicenseService } from "@app/domains/platform/license/ce/module";

import { Alert } from "../../models/alert";
import { AlertChannel } from "../../models/alert-channel";
import {
  AlertChannelType,
  AlertPermissionAction,
  MAX_ALERTS_PER_RESOURCE,
  MAX_RECIPIENTS_PER_CHANNEL
} from "../../models/enums";
import {
  TAlertChannelService,
  TPreparedChannelChange,
  TAlertChannelInput,
  TChannelRecipientInput
} from "../alert-channels/service";
import {
  TAlertChannelCipher,
  TAlertChannelCiphers,
  TAlertEventDefinition,
  TAlertingStores,
  TAlertSelector,
  TAlertStore,
  TResourceAlertProvider
} from "../dependencies";
import { TAlertProviderRegistry } from "../provider-registry/registry";
import { assertChannelConfigsAllowed } from "./channel-config";
import { recipientScopeOf } from "./recipient-scope";

export type TCreateAlertInput = {
  actor: TActorContext;
  name: string;
  description?: string | null;
  resourceType: string;
  resourceId?: string | null;
  eventType: string;
  condition?: unknown;
  enabled?: boolean;
  projectId?: string | null;
  channels: TAlertChannelInput[];
};

// Undefined leaves a field as it is; channels, when given, is the alert's complete channel list.
export type TUpdateAlertInput = {
  actor: TActorContext;
  alertId: string;
  name?: string;
  description?: string | null;
  condition?: unknown;
  enabled?: boolean;
  channels?: TAlertChannelInput[];
};

const scopeLimitExemptResourceTypes = (registry: TAlertProviderRegistry) =>
  registry.resourceTypes().filter((resourceType) => registry.require(resourceType).exemptFromScopeAlertLimit);

// An alert write that passed every check, ready for applyAlertWritePlan inside a transaction.
export type TAlertWritePlan =
  | {
      kind: "create";
      alert: Alert;
      channels: AlertChannel[];
      // Counted under the alerts-per-resource lock in the insert's transaction.
      limitedPerResource: boolean;
      // Read before the transaction so refusing a create over the limit doesn't take a second connection.
      resourceName: string | null;
      // Resolve before the tx. Platform-created alerts pass none().
      limits: ResourceLimits;
      scopeLimitExemptResourceTypes: string[];
    }
  | {
      kind: "update";
      alertId: string;
      readAt: Date;
      patch: { name?: string; description?: string | null; condition?: unknown; enabled?: boolean };
      // Undefined leaves the channels as they are.
      channels?: {
        // The alert's channel ids once applied, kept and new.
        channelIds: string[];
        deleteChannelIds: string[];
        changes: TPreparedChannelChange[];
        creates: AlertChannel[];
      };
    };

export type TAlertWriteDeps = {
  registry: TAlertProviderRegistry;
  ciphers: TAlertChannelCiphers;
  alertStore: TAlertStore;
  alertChannelService: TAlertChannelService;
  licenseService: Pick<TLicenseService, "getResourceLimits">;
};

export const alertNotFound = (alertId: string) =>
  new EntityNotFoundError({ message: `Alert with ID '${alertId}' not found` });

const DUPLICATE_ALERT_MESSAGE = "An alert for this resource and event already exists";

export const parseAlertCondition = (event: TAlertEventDefinition, condition: unknown): unknown => {
  try {
    return event.conditionSchema.parse(condition) as unknown;
  } catch (err) {
    const message = err instanceof z.ZodError ? err.issues.map((i) => i.message).join(", ") : "Invalid condition";
    throw new RuleViolationError({ message: `Invalid alert condition: ${message}` });
  }
};

export const resolveAlertProjectId = async (
  provider: TResourceAlertProvider,
  { orgId, projectId, resourceId }: { orgId: string; projectId?: string | null; resourceId?: string | null }
): Promise<string | null> => {
  if (projectId || !provider.resolveProjectId) return projectId ?? null;
  return provider.resolveProjectId({ orgId, resourceId });
};

export const getAlertResourceName = async (
  provider: Pick<TResourceAlertProvider, "getResourceNames">,
  orgId: string,
  resourceId?: string | null
): Promise<string | null> => {
  if (!resourceId || !provider.getResourceNames) return null;
  return (await provider.getResourceNames({ orgId, resourceIds: [resourceId] })).get(resourceId) ?? null;
};

// The checks every new alert's channels go through, once the caller has settled who may create it and on what.
export const planAlertCreate = async (
  deps: TAlertWriteDeps,
  provider: TResourceAlertProvider,
  event: TAlertEventDefinition,
  condition: unknown,
  projectId: string | null,
  input: Omit<TCreateAlertInput, "condition" | "projectId">
): Promise<{ plan: Extract<TAlertWritePlan, { kind: "create" }>; cipher: TAlertChannelCipher }> => {
  Alert.assertChannelCount(input.channels.length);
  assertChannelConfigsAllowed(provider, input.channels);

  const orgId = input.actor.org.id;
  await provider.assertChannelTypesAllowed?.({
    orgId,
    channelTypes: input.channels.map((channel) => channel.channelType)
  });

  const cipher = await deps.ciphers.forScope({ orgId, projectId });
  const scope = { actor: input.actor, orgId, projectId, recipientScope: recipientScopeOf(provider, projectId), cipher };

  const channels: AlertChannel[] = [];
  for (const channelInput of input.channels) {
    // eslint-disable-next-line no-await-in-loop -- each channel's recipients are checked in turn
    const channel = await deps.alertChannelService.prepareCreate(
      { ...channelInput, config: channelInput.config ?? {} },
      scope
    );
    channels.push(channel);
  }

  const alert = Alert.create({
    orgId,
    projectId,
    resourceType: input.resourceType,
    resourceId: input.resourceId ?? null,
    eventType: input.eventType,
    triggerType: event.triggerType,
    name: input.name,
    description: input.description,
    condition: condition ?? null,
    enabled: input.enabled,
    createdByActorId: input.actor.principal.id,
    createdByActorType: input.actor.principal.type,
    channelIds: channels.map((channel) => channel.id)
  });

  return {
    plan: {
      kind: "create",
      alert,
      channels,
      limitedPerResource: Boolean(input.resourceId && provider.supportsMultipleAlertsPerEvent),
      resourceName: null,
      limits: provider.exemptFromScopeAlertLimit
        ? ResourceLimits.none()
        : await deps.licenseService.getResourceLimits(orgId),
      scopeLimitExemptResourceTypes: scopeLimitExemptResourceTypes(deps.registry)
    },
    cipher
  };
};

export const prepareAlertCreate = async (deps: TAlertWriteDeps, input: TCreateAlertInput) => {
  const provider = deps.registry.require(input.resourceType);
  if (!input.resourceId && !provider.supportsScopeWideAlerts) {
    throw new RuleViolationError({
      message: `Alerts for resource type '${input.resourceType}' must be bound to a specific resource. Pass resourceId.`
    });
  }

  const orgId = input.actor.org.id;
  const projectId = await resolveAlertProjectId(provider, {
    orgId,
    projectId: input.projectId,
    resourceId: input.resourceId
  });

  const event = deps.registry.requireEvent(provider, input.eventType);
  const condition = parseAlertCondition(event, input.condition);

  await provider.assertPermission({
    action: AlertPermissionAction.Create,
    orgId,
    projectId,
    resourceId: input.resourceId,
    actor: input.actor
  });

  await provider.assertResourceInScope({ orgId, projectId, resourceId: input.resourceId });

  await provider.assertConditionInScope?.({ projectId, resourceId: input.resourceId, condition });

  if (input.resourceId && !provider.supportsMultipleAlertsPerEvent) {
    const duplicate = await deps.alertStore.findScopedDuplicate(
      {
        orgId,
        projectId,
        resourceType: input.resourceType,
        resourceId: input.resourceId,
        eventType: input.eventType
      },
      { readFrom: ReadFrom.Primary }
    );
    if (duplicate) throw new RuleViolationError({ message: DUPLICATE_ALERT_MESSAGE });
  }

  const { plan, cipher } = await planAlertCreate(deps, provider, event, condition, projectId, input);
  if (plan.limitedPerResource) {
    plan.resourceName = await getAlertResourceName(provider, orgId, input.resourceId);
  }
  return { plan, provider, cipher };
};

// Channels the update adds, changes type of, or turns back on: a plan downgrade still lets an admin edit the rest.
const gatedChannelTypes = (channels: TAlertChannelInput[], existingById: Map<string, AlertChannel>) =>
  channels
    .filter((channel) => {
      const existing = channel.id ? existingById.get(channel.id) : undefined;
      return (
        !existing || existing.channelType !== channel.channelType || (!existing.enabled && channel.enabled === true)
      );
    })
    .map((channel) => channel.channelType);

// `existingChannels` are the alert's channels read from the primary: the plan decides from them which to keep, change
// or delete, and is applied later in a transaction that refuses it if the alert changed meanwhile.
export const prepareAlertUpdate = async (
  deps: TAlertWriteDeps,
  alert: Alert,
  existingChannels: AlertChannel[],
  provider: TResourceAlertProvider,
  input: Omit<TUpdateAlertInput, "alertId">
): Promise<{ plan: Extract<TAlertWritePlan, { kind: "update" }>; cipher: TAlertChannelCipher }> => {
  await provider.assertPermission({
    action: AlertPermissionAction.Edit,
    orgId: alert.orgId,
    projectId: alert.projectId,
    resourceId: alert.resourceId,
    actor: input.actor
  });

  let condition: unknown;
  if (input.condition !== undefined) {
    condition = parseAlertCondition(deps.registry.requireEvent(provider, alert.eventType), input.condition);
    await provider.assertConditionInScope?.({
      projectId: alert.projectId,
      resourceId: alert.resourceId,
      condition,
      previousCondition: alert.condition
    });
  }
  if (input.channels !== undefined) {
    Alert.assertChannelCount(input.channels.length);
    assertChannelConfigsAllowed(provider, input.channels);
  }

  const existingById = new Map(existingChannels.map((channel) => [channel.id, channel]));
  if (input.channels && provider.assertChannelTypesAllowed) {
    await provider.assertChannelTypesAllowed({
      orgId: alert.orgId,
      channelTypes: gatedChannelTypes(input.channels, existingById)
    });
  }

  const cipher = await deps.ciphers.forScope({ orgId: alert.orgId, projectId: alert.projectId });

  const plan: Extract<TAlertWritePlan, { kind: "update" }> = {
    kind: "update",
    alertId: alert.id,
    readAt: alert.updatedAt,
    patch: {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.condition !== undefined ? { condition: condition ?? null } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {})
    }
  };
  if (input.channels === undefined) return { plan, cipher };

  const incomingIds = new Set(input.channels.flatMap((channel) => (channel.id ? [channel.id] : [])));
  for (const id of incomingIds) {
    if (!existingById.has(id)) {
      throw new RuleViolationError({ message: `Channel '${id}' does not belong to this alert` });
    }
  }

  const scope = {
    actor: input.actor,
    orgId: alert.orgId,
    projectId: alert.projectId,
    recipientScope: recipientScopeOf(provider, alert.projectId),
    cipher
  };
  const channelIds: string[] = [];
  const changes: TPreparedChannelChange[] = [];
  const creates: AlertChannel[] = [];
  for (const channelInput of input.channels) {
    const existing = channelInput.id ? existingById.get(channelInput.id) : undefined;
    if (existing) {
      // eslint-disable-next-line no-await-in-loop -- each channel's recipients are checked in turn
      changes.push(await deps.alertChannelService.prepareChange(channelInput, existing, scope));
      channelIds.push(existing.id);
    } else {
      // eslint-disable-next-line no-await-in-loop -- each channel's recipients are checked in turn
      const created = await deps.alertChannelService.prepareCreate(
        { ...channelInput, config: channelInput.config ?? {} },
        { ...scope, createdBy: { actorId: alert.createdByActorId, actorType: alert.createdByActorType } }
      );
      creates.push(created);
      channelIds.push(created.id);
    }
  }

  plan.channels = {
    channelIds,
    deleteChannelIds: existingChannels.filter((channel) => !incomingIds.has(channel.id)).map((channel) => channel.id),
    changes,
    creates
  };
  return { plan, cipher };
};

const changedWhileSaving = () =>
  new StateConflictError({ message: "This alert was changed while you were saving it. Reload and try again." });

const applyCreate = async (stores: TAlertingStores, plan: Extract<TAlertWritePlan, { kind: "create" }>) => {
  const { alert } = plan;
  // The unique index doesn't cover these resources, so two creates that each counted before the other committed
  // would both get through without the lock.
  if (plan.limitedPerResource && alert.resourceId) {
    await stores.alertingLocks.alertsPerResource(alert.resourceType, alert.resourceId);
    const count = await stores.alertStore.countForResource({
      orgId: alert.orgId,
      projectId: alert.projectId,
      resourceType: alert.resourceType,
      resourceId: alert.resourceId
    });
    if (count >= MAX_ALERTS_PER_RESOURCE) {
      throw new RuleViolationError({
        message: `${plan.resourceName ? `'${plan.resourceName}'` : "This resource"} can have at most ${MAX_ALERTS_PER_RESOURCE} alerts. Delete one before adding another.`
      });
    }
  }

  if (plan.limits.max(ResourceLimit.AlertsPerScope) !== null) {
    const scopeName = alert.projectId ? "project" : "organization";
    plan.limits.assertWithin({
      limit: ResourceLimit.AlertsPerScope,
      used: await stores.alertStore.countInScope({
        orgId: alert.orgId,
        projectId: alert.projectId,
        excludeResourceTypes: plan.scopeLimitExemptResourceTypes
      }),
      describe: (max) =>
        `This ${scopeName} already has the maximum of ${max} alerts. Delete alerts you no longer use before creating another.`
    });
  }

  let created: Alert;
  try {
    created = await stores.alertStore.create(alert);
  } catch (err) {
    // The duplicate check before the transaction can pass for two concurrent creates.
    if (err instanceof StateConflictError) throw new RuleViolationError({ message: DUPLICATE_ALERT_MESSAGE });
    throw err;
  }
  for (const channel of plan.channels) {
    // eslint-disable-next-line no-await-in-loop -- one transaction connection; writes are serial
    await stores.alertChannelStore.create(channel, created.id);
  }
  return created;
};

export const applyChannelChange = (channel: AlertChannel, change: TPreparedChannelChange) => {
  if (change.name !== undefined) channel.rename(change.name);
  if (change.enabled === true) channel.enable();
  if (change.enabled === false) channel.disable();
  if (change.config) {
    const { encryptedConfig, workflowIntegrationId } = change.config;
    channel.changeConfig(
      encryptedConfig,
      workflowIntegrationId === undefined ? channel.workflowIntegrationId : workflowIntegrationId
    );
  }
  if (change.recipients) channel.replaceRecipients(change.recipients);
};

const applyUpdate = async (stores: TAlertingStores, plan: Extract<TAlertWritePlan, { kind: "update" }>) => {
  const current = await stores.alertStore.findByIdForUpdate(plan.alertId);
  if (!current) throw alertNotFound(plan.alertId);
  current.assertUnchangedSince(plan.readAt);

  const { patch } = plan;
  if (patch.name !== undefined) current.rename(patch.name);
  if (patch.description !== undefined) current.describe(patch.description);
  if ("condition" in patch) current.changeCondition(patch.condition);
  if (patch.enabled === true) current.enable();
  if (patch.enabled === false) current.disable();

  if (!plan.channels) {
    const saved = await stores.alertStore.save(current);
    if (!saved) throw alertNotFound(plan.alertId);
    return saved;
  }

  const { channelIds, deleteChannelIds, changes, creates } = plan.channels;
  const fresh = new Map(
    (await stores.alertChannelStore.listByAlertIdForUpdate(plan.alertId)).map((channel) => [channel.id, channel])
  );
  current.replaceChannels(channelIds);
  const saved = await stores.alertStore.save(current);
  if (!saved) throw alertNotFound(plan.alertId);

  if (deleteChannelIds.length) await stores.alertChannelStore.deleteByIds(deleteChannelIds);
  for (const change of changes) {
    const channel = fresh.get(change.channelId);
    if (!channel) throw changedWhileSaving();
    applyChannelChange(channel, change);
    // eslint-disable-next-line no-await-in-loop -- one transaction connection; writes are serial
    if (!(await stores.alertChannelStore.save(channel))) throw changedWhileSaving();
  }
  for (const channel of creates) {
    // eslint-disable-next-line no-await-in-loop -- one transaction connection; writes are serial
    await stores.alertChannelStore.create(channel, plan.alertId);
  }
  return saved;
};

// Only store calls, on the caller's transaction.
export const applyAlertWritePlan = (stores: TAlertingStores, plan: TAlertWritePlan): Promise<Alert> =>
  plan.kind === "create" ? applyCreate(stores, plan) : applyUpdate(stores, plan);

// Spreads recipients over as many channels of one type as they need, reusing that type's existing channels in order
// so their ids, names and settings survive, and keeps every other channel as it is.
export const channelsWithRecipients = (
  existing: AlertChannel[],
  { channelType, recipients }: { channelType: AlertChannelType; recipients: TChannelRecipientInput[] }
): TAlertChannelInput[] => {
  const sameType = existing.filter((channel) => channel.channelType === channelType);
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

  const others: TAlertChannelInput[] = existing
    .filter((channel) => channel.channelType !== channelType)
    .map((channel) => ({
      id: channel.id,
      name: channel.name,
      channelType: channel.channelType,
      enabled: channel.enabled
    }));

  return [...replaced, ...others];
};

// Deletes the selected alerts and their channels. A reap keeps their Slack messages, detached: deleting a resource
// closes its open requests, and those messages still need that update.
export const deleteSelectedAlerts = async (
  stores: TAlertingStores,
  selector: TAlertSelector,
  { keepSlackMessages = false }: { keepSlackMessages?: boolean } = {}
): Promise<number> => {
  const alerts = await stores.alertStore.listBySelector(selector);
  if (!alerts.length) return 0;
  const alertIds = alerts.map((alert) => alert.id);
  if (keepSlackMessages) await stores.alertSlackMessageStore.detachFromAlerts(alertIds);
  const channels = await stores.alertChannelStore.listByAlertIds(alertIds);

  const deleted = await stores.alertStore.deleteByIds(alertIds);
  if (channels.length) {
    await stores.alertChannelStore.deleteByIds([...new Set(channels.map((channel) => channel.id))]);
  }
  return deleted;
};
