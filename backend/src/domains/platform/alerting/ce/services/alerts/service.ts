import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import type { TSlackIntegrationService } from "@app/domains/platform/workflow-integrations/ce/module";

import { Alert } from "../../models/alert";
import {
  AlertChannelType,
  AlertPermissionAction,
  AlertPrincipalType,
  AlertRunStatus,
  AlertTelemetryAction
} from "../../models/enums";
import { TAlertChannelService } from "../alert-channels/service";
import {
  TAlertChannelCiphers,
  TAlertChannelStore,
  TAlertFilters,
  TAlertHistoryStore,
  TAlertingStores,
  TAlertProjectLookup,
  TAlertStore,
  TAlertTelemetryEvent,
  TResourceAlertProvider
} from "../dependencies";
import {
  alertNotFound,
  applyAlertWritePlan,
  deleteSelectedAlerts,
  getAlertResourceName,
  prepareAlertCreate,
  prepareAlertUpdate,
  resolveAlertProjectId,
  TAlertWriteDeps
} from "../helpers/alert-writes";
import { TAlertProviderRegistry } from "../provider-registry/registry";

export type TChannelRecipientInput = { principalType: AlertPrincipalType; principalId: string };

export type TAlertChannelInput = {
  id?: string;
  name: string;
  channelType: AlertChannelType;
  config?: Record<string, unknown>;
  enabled?: boolean;
  recipients?: TChannelRecipientInput[];
};

// A channel as the API returns it: config with secret fields redacted.
export type TAlertChannelView = {
  id: string;
  name: string;
  channelType: string;
  enabled: boolean;
  config: Record<string, unknown>;
  recipients: { principalType: string; principalId: string }[];
  createdAt: Date;
  updatedAt: Date;
};

export type TAlertLastRun = { timestamp: Date; status: AlertRunStatus };

export type TAlertView = {
  id: string;
  name: string;
  description: string | null;
  resourceType: string;
  resourceId: string | null;
  eventType: string;
  triggerType: string;
  condition: unknown;
  enabled: boolean;
  orgId: string;
  projectId: string | null;
  // Present when the provider names its resources.
  resourceName?: string | null;
  // Present when the provider has filters.
  filters?: TAlertFilters;
  channels: TAlertChannelView[];
  // Present when the provider shows the last run.
  lastRun?: TAlertLastRun | null;
  createdAt: Date;
  updatedAt: Date;
};

export type TDeletedAlert = {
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
};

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

export type TListAlertsInput = {
  actor: TActorContext;
  resourceType: string;
  resourceId?: string | null;
  projectId?: string | null;
  enabled?: boolean;
};

export type TAlertTelemetrySubject = {
  resourceType: string;
  orgId: string;
  projectId: string | null;
  resourceId: string | null;
  eventType: string;
};

// The alert API. Permission is the provider's (assertPermission); an alert in another org reads as not found.
export type TAlertService = {
  createAlert(input: TCreateAlertInput): Promise<TAlertView>;
  getAlertById(input: { actor: TActorContext; alertId: string }): Promise<TAlertView>;
  listAlerts(input: TListAlertsInput): Promise<TAlertView[]>;
  updateAlert(input: TUpdateAlertInput): Promise<TAlertView>;
  deleteAlert(input: { actor: TActorContext; alertId: string }): Promise<TDeletedAlert>;
  // For the Slack integration delete dialog: how many alerts would stop posting. Workflow Integrations checks the read.
  countAlertsUsingSlackIntegration(input: { actor: TActorContext; id: string }): Promise<number>;
  // The provider's telemetry event for the action, if it sends one.
  getTelemetryEvent(action: AlertTelemetryAction, alert: TAlertTelemetrySubject): TAlertTelemetryEvent | undefined;
};

const toLastRun = (run: { triggeredAt: Date; status: AlertRunStatus }): TAlertLastRun => ({
  timestamp: run.triggeredAt,
  status: run.status
});

export class AlertService implements TAlertService {
  private readonly writeDeps: TAlertWriteDeps;

  constructor(
    private readonly transactionRunner: TTransactionRunner<TAlertingStores>,
    private readonly alertStore: TAlertStore,
    private readonly alertChannelStore: TAlertChannelStore,
    private readonly alertHistoryStore: Pick<TAlertHistoryStore, "listLatestRuns">,
    private readonly registry: TAlertProviderRegistry,
    private readonly ciphers: TAlertChannelCiphers,
    private readonly alertChannelService: TAlertChannelService,
    private readonly projectsService: TAlertProjectLookup,
    private readonly slackIntegrationService: Pick<TSlackIntegrationService, "assertCanRead">
  ) {
    this.writeDeps = { registry, ciphers, alertStore, alertChannelService };
  }

  async createAlert(input: TCreateAlertInput): Promise<TAlertView> {
    const { plan, provider, cipher } = await prepareAlertCreate(this.writeDeps, input);

    const { created, channels } = await this.transactionRunner.run(async ({ stores }) => {
      const alert = await applyAlertWritePlan(stores, this.alertChannelService, plan);
      return { created: alert, channels: await stores.alertChannelStore.listByAlertId(alert.id) };
    });

    const filters = await this.filtersOf(provider, created);
    return this.toView(provider, created, this.alertChannelService.toViews(channels, cipher), {
      resourceName: await getAlertResourceName(provider, created.orgId, created.resourceId),
      filters: filters.get(created.id)
    });
  }

  async getAlertById({ actor, alertId }: { actor: TActorContext; alertId: string }): Promise<TAlertView> {
    const { alert, provider } = await this.findAlertForActor(alertId, actor);
    await this.assertPermission(provider, AlertPermissionAction.Read, alert, actor);

    const channels = await this.alertChannelStore.listByAlertId(alert.id);
    const cipher = await this.ciphers.forScope({ orgId: alert.orgId, projectId: alert.projectId });
    const views = this.alertChannelService.toViews(channels, cipher);
    const lastRuns = await this.lastRunsOf(provider, [alert.id]);
    const filters = await this.filtersOf(provider, alert);
    return this.toView(provider, alert, views, {
      resourceName: await getAlertResourceName(provider, alert.orgId, alert.resourceId),
      lastRun: lastRuns.get(alert.id),
      filters: filters.get(alert.id)
    });
  }

  async listAlerts(input: TListAlertsInput): Promise<TAlertView[]> {
    const provider = this.registry.require(input.resourceType);
    const orgId = input.actor.org.id;
    const projectId = await resolveAlertProjectId(provider, {
      orgId,
      projectId: input.projectId,
      resourceId: input.resourceId
    });
    await provider.assertPermission({
      action: AlertPermissionAction.Read,
      orgId,
      projectId,
      resourceId: input.resourceId,
      actor: input.actor
    });

    const alerts = await this.dropPendingDeletion(
      await this.alertStore.listByScope({
        orgId,
        resourceType: input.resourceType,
        resourceId: input.resourceId ?? (provider.supportsScopeWideAlerts ? null : undefined),
        projectId,
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {})
      })
    );
    if (alerts.length === 0) return [];

    const channels = await this.alertChannelStore.listByAlertIds(alerts.map((alert) => alert.id));
    const cipher = await this.ciphers.forScope({ orgId, projectId });
    const viewById = new Map(this.alertChannelService.toViews(channels, cipher).map((view) => [view.id, view]));
    const lastRuns = await this.lastRunsOf(
      provider,
      alerts.map((alert) => alert.id)
    );
    const filters = await this.filtersOf(provider, { orgId, projectId }, alerts);
    const resourceIds = [...new Set(alerts.flatMap((alert) => (alert.resourceId ? [alert.resourceId] : [])))];
    const resourceNames =
      resourceIds.length && provider.getResourceNames
        ? await provider.getResourceNames({ orgId, resourceIds })
        : new Map<string, string>();

    return alerts.map((alert) =>
      this.toView(
        provider,
        alert,
        alert.channelIds.flatMap((id) => {
          const view = viewById.get(id);
          return view ? [view] : [];
        }),
        {
          resourceName: (alert.resourceId && resourceNames.get(alert.resourceId)) || null,
          lastRun: lastRuns.get(alert.id),
          filters: filters.get(alert.id)
        }
      )
    );
  }

  async updateAlert(input: TUpdateAlertInput): Promise<TAlertView> {
    const { alert, provider } = await this.findAlertForActor(input.alertId, input.actor, ReadFrom.Primary);
    const existingChannels = await this.alertChannelStore.listByAlertId(alert.id, { readFrom: ReadFrom.Primary });
    const { plan, cipher } = await prepareAlertUpdate(this.writeDeps, alert, existingChannels, provider, input);

    const { updated, channels } = await this.transactionRunner.run(async ({ stores }) => {
      const saved = await applyAlertWritePlan(stores, this.alertChannelService, plan);
      return { updated: saved, channels: await stores.alertChannelStore.listByAlertId(saved.id) };
    });

    const lastRuns = await this.lastRunsOf(provider, [updated.id]);
    const filters = await this.filtersOf(provider, updated);
    return this.toView(provider, updated, this.alertChannelService.toViews(channels, cipher), {
      resourceName: await getAlertResourceName(provider, updated.orgId, updated.resourceId),
      lastRun: lastRuns.get(updated.id),
      filters: filters.get(updated.id)
    });
  }

  async deleteAlert({ actor, alertId }: { actor: TActorContext; alertId: string }): Promise<TDeletedAlert> {
    const { alert, provider } = await this.findAlertForActor(alertId, actor, ReadFrom.Primary);
    await this.assertPermission(provider, AlertPermissionAction.Delete, alert, actor);

    const resourceName = await getAlertResourceName(provider, alert.orgId, alert.resourceId);
    const filters = await this.filtersOf(provider, alert);
    await this.transactionRunner.run(({ stores }) => deleteSelectedAlerts(stores, { ids: [alert.id] }));

    return {
      id: alert.id,
      name: alert.name,
      resourceType: alert.resourceType,
      resourceId: alert.resourceId,
      resourceName,
      eventType: alert.eventType,
      condition: alert.condition ?? null,
      ...(provider.getFilters ? { filters: filters.get(alert.id) ?? {} } : {}),
      orgId: alert.orgId,
      projectId: alert.projectId
    };
  }

  async countAlertsUsingSlackIntegration({ actor, id }: { actor: TActorContext; id: string }): Promise<number> {
    await this.slackIntegrationService.assertCanRead({ actor, id });
    const alerts = await this.alertChannelStore.listAlertsByWorkflowIntegration(id);
    const projectIds = [...new Set(alerts.flatMap((alert) => (alert.projectId ? [alert.projectId] : [])))];
    const live = projectIds.length ? await this.projectsService.listLiveProjectIds(projectIds) : new Set<string>();
    const counted = alerts.filter((alert) => !alert.projectId || live.has(alert.projectId));
    return new Set(counted.map((alert) => alert.alertId)).size;
  }

  getTelemetryEvent(action: AlertTelemetryAction, alert: TAlertTelemetrySubject): TAlertTelemetryEvent | undefined {
    return this.registry.get(alert.resourceType)?.getTelemetryEvent?.({
      action,
      orgId: alert.orgId,
      projectId: alert.projectId,
      resourceId: alert.resourceId,
      eventType: alert.eventType
    });
  }

  // An alert in another org, or in a project pending deletion, answers exactly like an unknown one.
  private async findAlertForActor(
    alertId: string,
    actor: TActorContext,
    readFrom?: ReadFrom
  ): Promise<{ alert: Alert; provider: TResourceAlertProvider }> {
    const found = await this.alertStore.findById(alertId, readFrom ? { readFrom } : undefined);
    const [alert] = found ? await this.dropPendingDeletion([found], readFrom) : [];
    if (!alert || alert.orgId !== actor.org.id) throw alertNotFound(alertId);
    return { alert, provider: this.registry.require(alert.resourceType) };
  }

  private async dropPendingDeletion(alerts: Alert[], readFrom?: ReadFrom): Promise<Alert[]> {
    const projectIds = [...new Set(alerts.flatMap((alert) => (alert.projectId ? [alert.projectId] : [])))];
    if (projectIds.length === 0) return alerts;
    const live = await this.projectsService.listLiveProjectIds(projectIds, readFrom ? { readFrom } : undefined);
    return alerts.filter((alert) => !alert.projectId || live.has(alert.projectId));
  }

  // eslint-disable-next-line class-methods-use-this
  private assertPermission(
    provider: TResourceAlertProvider,
    action: AlertPermissionAction,
    alert: Alert,
    actor: TActorContext
  ) {
    return provider.assertPermission({
      action,
      orgId: alert.orgId,
      projectId: alert.projectId,
      resourceId: alert.resourceId,
      actor
    });
  }

  private async lastRunsOf(provider: TResourceAlertProvider, alertIds: string[]): Promise<Map<string, TAlertLastRun>> {
    if (!provider.includeLastRun) return new Map();
    const runs = await this.alertHistoryStore.listLatestRuns(alertIds);
    return new Map(runs.filter((run) => run.triggeredAt).map((run) => [run.alertId, toLastRun(run)]));
  }

  // eslint-disable-next-line class-methods-use-this
  private async filtersOf(
    provider: TResourceAlertProvider,
    scopeOrAlert: Alert | { orgId: string; projectId: string | null },
    alerts: Alert[] = scopeOrAlert instanceof Alert ? [scopeOrAlert] : []
  ): Promise<Map<string, TAlertFilters>> {
    if (!provider.getFilters || alerts.length === 0) return new Map();
    return provider.getFilters({
      orgId: scopeOrAlert.orgId,
      projectId: scopeOrAlert.projectId,
      alerts: alerts.map((alert) => ({ id: alert.id, condition: alert.condition }))
    });
  }

  // eslint-disable-next-line class-methods-use-this
  private toView(
    provider: TResourceAlertProvider,
    alert: Alert,
    channels: TAlertChannelView[],
    extras: { resourceName: string | null; lastRun?: TAlertLastRun; filters?: TAlertFilters }
  ): TAlertView {
    return {
      id: alert.id,
      name: alert.name,
      description: alert.description,
      resourceType: alert.resourceType,
      resourceId: alert.resourceId,
      eventType: alert.eventType,
      triggerType: alert.triggerType,
      condition: alert.condition ?? null,
      enabled: alert.enabled,
      orgId: alert.orgId,
      projectId: alert.projectId,
      ...(provider.getResourceNames ? { resourceName: extras.resourceName } : {}),
      ...(provider.getFilters ? { filters: extras.filters ?? {} } : {}),
      channels,
      ...(provider.includeLastRun ? { lastRun: extras.lastRun ?? null } : {}),
      createdAt: alert.createdAt,
      updatedAt: alert.updatedAt
    };
  }
}
