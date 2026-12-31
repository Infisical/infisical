import { randomUUID } from "node:crypto";

import { z } from "zod";

import type { TEventInput } from "@app/domains/platform/events/ce/module";

import { SECRET_SCANNING_RESOURCE_TYPE, SecretScanningAlertEvent } from "../../models/secret-scanning-alert-defaults";

export const SecretsDetectedPayloadSchema = z.object({ unresolvedFindings: z.number().int().positive() });

export const ScanFailedPayloadSchema = z.object({ errorMessage: z.string() });

export type TScanAlertScope = { orgId: string; projectId: string; dataSourceId: string; scanId: string };

// Alerts are bound to one data source, so the event names it as its resource: Alerting only delivers it to that data
// source's alerts.
const toEventData = ({ orgId, projectId, dataSourceId, scanId }: TScanAlertScope) => ({
  orgId,
  projectId,
  resourceType: SECRET_SCANNING_RESOURCE_TYPE,
  resourceId: dataSourceId,
  targetIds: [scanId]
});

export const toSecretsDetectedEvent = ({
  unresolvedFindings,
  ...scope
}: TScanAlertScope & { unresolvedFindings: number }): TEventInput => ({
  id: randomUUID(),
  type: SecretScanningAlertEvent.SecretsDetected,
  data: { ...toEventData(scope), unresolvedFindings }
});

export const toScanFailedEvent = ({
  errorMessage,
  ...scope
}: TScanAlertScope & { errorMessage: string }): TEventInput => ({
  id: randomUUID(),
  type: SecretScanningAlertEvent.ScanFailed,
  data: { ...toEventData(scope), errorMessage }
});
