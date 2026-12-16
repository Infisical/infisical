import { StateConflictError } from "@app/domains/lib/errors";
import { ActorType } from "@app/lib/auth/actor-types";
import { DatabaseError } from "@app/lib/errors";

import { Alert } from "../models/alert";
import { AlertChannelType, AlertPrincipalType, AlertTriggerType } from "../models/enums";
import { TAlertEventScope, TAlertSelector, TAlertStore } from "../services/dependencies";
import { asJsonb, InMemoryAlertingState, oldestFirst, TStoredAlert } from "./in-memory-alerting-state";

// The resource types the alert_unique_single_per_event index leaves out, as its migration lists them.
const MULTIPLE_ALERTS_PER_EVENT_RESOURCE_TYPES = ["cert-manager.application"];

const singlePerEventKey = (alert: TStoredAlert) =>
  alert.resourceId !== null && !MULTIPLE_ALERTS_PER_EVENT_RESOURCE_TYPES.includes(alert.resourceType)
    ? [alert.orgId, alert.projectId ?? "", alert.resourceType, alert.resourceId, alert.eventType].join("\u0000")
    : null;

const duplicateAlert = () => new StateConflictError({ message: "An alert for this resource and event already exists" });

export class InMemoryAlertStore implements TAlertStore {
  constructor(private readonly state: InMemoryAlertingState) {}

  async findById(id: string) {
    return this.read(id);
  }

  async findByIdForUpdate(id: string) {
    return this.read(id);
  }

  async listEnabledScheduledByResourceType(resourceType: string) {
    return this.list(
      (alert) =>
        alert.resourceType === resourceType &&
        alert.triggerType === AlertTriggerType.Scheduled &&
        alert.enabled &&
        this.state.hasEnabledChannel(alert.id)
    );
  }

  async listEnabledForEvent(scope: TAlertEventScope) {
    return this.list(
      (alert) =>
        alert.orgId === scope.orgId &&
        alert.resourceType === scope.resourceType &&
        alert.eventType === scope.eventType &&
        alert.triggerType === AlertTriggerType.Event &&
        alert.enabled &&
        alert.resourceId === (scope.resourceId || null) &&
        (!scope.projectId || alert.projectId === scope.projectId || alert.projectId === null) &&
        this.state.hasEnabledChannel(alert.id)
    );
  }

  async listByScope(filter: {
    orgId: string;
    resourceType: string;
    projectId?: string | null;
    resourceId?: string | null;
    enabled?: boolean;
  }) {
    return this.list(
      (alert) =>
        alert.orgId === filter.orgId &&
        alert.resourceType === filter.resourceType &&
        alert.projectId === (filter.projectId || null) &&
        (filter.resourceId === undefined || alert.resourceId === filter.resourceId) &&
        (filter.enabled === undefined || alert.enabled === filter.enabled)
    );
  }

  async listByChannelId(channelId: string) {
    const alertIds = this.state.alertIdsOf(channelId);
    return this.list((alert) => alertIds.includes(alert.id));
  }

  async findScopedDuplicate(scope: {
    orgId: string;
    projectId: string | null;
    resourceType: string;
    resourceId: string;
    eventType: string;
  }) {
    const [found] = await this.list(
      (alert) =>
        alert.orgId === scope.orgId &&
        alert.projectId === (scope.projectId || null) &&
        alert.resourceType === scope.resourceType &&
        alert.resourceId === (scope.resourceId || null) &&
        alert.eventType === scope.eventType
    );
    return found ?? null;
  }

  async countForResource(input: { orgId: string; projectId: string | null; resourceType: string; resourceId: string }) {
    return this.stored().filter(
      (alert) =>
        alert.orgId === input.orgId &&
        alert.projectId === (input.projectId || null) &&
        alert.resourceType === input.resourceType &&
        alert.resourceId === input.resourceId
    ).length;
  }

  async countInScope(input: { orgId: string; projectId: string | null; excludeResourceTypes: string[] }) {
    return this.stored().filter(
      (alert) =>
        alert.orgId === input.orgId &&
        alert.projectId === (input.projectId || null) &&
        alert.createdByActorType !== ActorType.PLATFORM &&
        !input.excludeResourceTypes.includes(alert.resourceType)
    ).length;
  }

  async listBySelector(selector: TAlertSelector) {
    if ("ids" in selector) return this.list((alert) => selector.ids.includes(alert.id));
    return this.list(
      (alert) =>
        alert.resourceType === selector.resourceType &&
        alert.resourceId !== null &&
        selector.resourceIds.includes(alert.resourceId) &&
        (!selector.orgId || alert.orgId === selector.orgId) &&
        (!selector.projectId || alert.projectId === selector.projectId)
    );
  }

  async listByResourceTypeForUpdate(input: { resourceType: string; projectId: string }) {
    return this.stored()
      .filter((alert) => alert.resourceType === input.resourceType && alert.projectId === input.projectId)
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map((alert) => this.toModel(alert));
  }

  async listResourceIds(input: { resourceType: string; afterResourceId?: string; limit: number }) {
    const ids = new Set<string>();
    this.stored().forEach((alert) => {
      if (alert.resourceType !== input.resourceType || alert.resourceId === null) return;
      if (input.afterResourceId !== undefined && !(alert.resourceId > input.afterResourceId)) return;
      ids.add(alert.resourceId);
    });
    return [...ids].sort().slice(0, input.limit);
  }

  async listRecipientsForResources(input: {
    resourceType: string;
    resourceIds: string[];
    channelType: AlertChannelType;
    principalType: AlertPrincipalType;
  }) {
    const pairs = new Map<string, { resourceId: string; principalId: string }>();
    this.stored().forEach((alert) => {
      if (alert.resourceType !== input.resourceType || alert.resourceId === null) return;
      if (!input.resourceIds.includes(alert.resourceId)) return;
      const { resourceId } = alert;
      this.state.channelIdsOf(alert.id).forEach((channelId) => {
        if (this.state.channels.get(channelId)?.channelType !== input.channelType) return;
        this.state
          .recipientsOf(channelId)
          .filter((recipient) => recipient.principalType === input.principalType)
          .forEach(({ principalId }) => pairs.set(`${resourceId}\u0000${principalId}`, { resourceId, principalId }));
      });
    });
    return [...pairs.values()];
  }

  async create(alert: Alert) {
    const { channelIds, ...record } = alert.toJSON();
    const now = this.state.now();
    const stored: TStoredAlert = { ...record, condition: asJsonb(record.condition), createdAt: now, updatedAt: now };
    if (this.state.alerts.has(stored.id)) {
      throw new DatabaseError({ error: new Error("duplicate alert id"), name: "Create alert" });
    }
    if (this.violatesSinglePerEvent([stored])) throw duplicateAlert();
    this.state.alerts.set(stored.id, stored);
    this.state.attachExistingChannels(stored.id, channelIds);
    return Alert.restore({ ...this.state.readAlert(stored.id)!, channelIds });
  }

  async save(alert: Alert) {
    const { channelIds, ...record } = alert.toJSON();
    const existing = this.state.alerts.get(record.id);
    if (!existing) return null;
    this.state.alerts.set(record.id, {
      ...existing,
      name: record.name,
      description: record.description,
      condition: asJsonb(record.condition),
      enabled: record.enabled,
      updatedAt: this.state.now()
    });
    this.state.detachChannelsNotIn(record.id, channelIds);
    this.state.attachExistingChannels(record.id, channelIds);
    return Alert.restore({ ...this.state.readAlert(record.id)!, channelIds });
  }

  async moveToResource(input: { resourceType: string; fromResourceId: string; toResourceId: string }) {
    const updatedAt = this.state.now();
    const moved = this.stored()
      .filter((alert) => alert.resourceType === input.resourceType && alert.resourceId === input.fromResourceId)
      .map((alert) => ({ ...alert, resourceId: input.toResourceId, updatedAt }));
    if (this.violatesSinglePerEvent(moved)) throw duplicateAlert();
    moved.forEach((alert) => this.state.alerts.set(alert.id, alert));
  }

  async deleteByIds(ids: string[]) {
    return this.state.deleteAlerts(ids);
  }

  private stored(): TStoredAlert[] {
    return [...this.state.alerts.values()];
  }

  private read(id: string) {
    const alert = this.state.alerts.get(id);
    return alert ? this.toModel(alert) : null;
  }

  private list(predicate: (alert: TStoredAlert) => boolean) {
    return oldestFirst(this.stored().filter(predicate)).map((alert) => this.toModel(alert));
  }

  private toModel(alert: TStoredAlert) {
    return Alert.restore({ ...this.state.readAlert(alert.id)!, channelIds: this.state.channelIdsOf(alert.id) });
  }

  private violatesSinglePerEvent(candidates: TStoredAlert[]) {
    const keys = new Set<string>();
    const others = this.stored().filter((alert) => !candidates.some((candidate) => candidate.id === alert.id));
    return [...others, ...candidates].some((alert) => {
      const key = singlePerEventKey(alert);
      if (key === null) return false;
      if (keys.has(key)) return true;
      keys.add(key);
      return false;
    });
  }
}
