import type { TActorContext } from "@app/domains/lib/actor-context";

import { AlertChannelType, AlertPrincipalType, AlertRunStatus, AlertTelemetryAction } from "../../models/enums";
import { TAlertFilters, TAlertTelemetryEvent } from "../dependencies";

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
