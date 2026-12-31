import { z } from "zod";

import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import {
  AlertPermissionAction,
  AlertTriggerType,
  parseAlertEventPayload,
  type TAlertContext,
  type TAlertEventDefinition,
  type TAlertPayload,
  type TAlertPermissionInput,
  type TAlertRecipientPolicy,
  type TEventAlertProvider,
  type TFindEventTargetsInput
} from "@app/domains/platform/alerting/ce/module";
import {
  ProjectPermissionSecretScanningDataSourceActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";

import { SECRET_SCANNING_RESOURCE_TYPE, SecretScanningAlertEvent } from "../../models/secret-scanning-alert-defaults";
import { SecretScanningScanTrigger, SecretScanningScanType } from "../../models/secret-scanning-enums";
import { SECRET_SCANNING_DATA_SOURCE_NAME_MAP } from "../../models/secret-scanning-maps";
import type { TAlertScan, TDataSourceStore, TScanStore, TSecretScanningPermissionService } from "../dependencies";
import { ScanFailedPayloadSchema, SecretsDetectedPayloadSchema } from "../helpers/scan-events";

export const ScanAlertConditionSchema = z
  .object({
    scanTriggers: z
      .array(z.nativeEnum(SecretScanningScanTrigger))
      .min(1, "scanTriggers must list at least one trigger. To cover them all, leave scanTriggers out.")
      .refine(
        (triggers) => new Set(triggers).size === triggers.length,
        "scanTriggers lists the same trigger more than once"
      )
      .optional()
  })
  .strict()
  .nullish();

export type TScanAlertTarget = TAlertScan &
  (
    | { event: SecretScanningAlertEvent.SecretsDetected; unresolvedFindings: number }
    | { event: SecretScanningAlertEvent.ScanFailed; errorMessage: string }
  );

const SCAN_TRIGGER_LABELS: Record<SecretScanningScanTrigger, string> = {
  [SecretScanningScanTrigger.Manual]: "Manual scan",
  [SecretScanningScanTrigger.ResourcesAdded]: "New resource",
  [SecretScanningScanTrigger.Push]: "Push",
  [SecretScanningScanTrigger.PullRequest]: "Pull request"
};

const scanLabel = ({ scanTrigger, scanType }: TAlertScan) => {
  const triggerLabel = scanTrigger ? SCAN_TRIGGER_LABELS[scanTrigger] : undefined;
  if (triggerLabel) return triggerLabel;
  return scanType === SecretScanningScanType.Historical ? "Full scan" : "Push";
};

const dataSourceLabel = ({ dataSourceName, dataSourceType }: TAlertScan) =>
  `${dataSourceName} (${SECRET_SCANNING_DATA_SOURCE_NAME_MAP[dataSourceType] ?? dataSourceType})`;

const pluralizeSecrets = (count: number) => `${count} secret${count === 1 ? "" : "s"}`;

const requireProject = (projectId?: string | null): string => {
  if (!projectId) {
    throw new RuleViolationError({
      message: "Secret scanning alerts must be managed within a Secret Scanning project"
    });
  }
  return projectId;
};

// What Alerting needs to send a data source's alerts, from the events a scan emits when it closes.
export class SecretScanningAlertProvider implements TEventAlertProvider<TScanAlertTarget> {
  readonly resourceType = SECRET_SCANNING_RESOURCE_TYPE;

  readonly events: TAlertEventDefinition[] = [
    {
      key: SecretScanningAlertEvent.SecretsDetected,
      triggerType: AlertTriggerType.Event,
      conditionSchema: ScanAlertConditionSchema
    },
    {
      key: SecretScanningAlertEvent.ScanFailed,
      triggerType: AlertTriggerType.Event,
      conditionSchema: ScanAlertConditionSchema
    }
  ];

  readonly recipientPolicy: TAlertRecipientPolicy = { allowProjectAdmins: true };

  constructor(
    private readonly dataSourceStore: Pick<TDataSourceStore, "listByIds" | "findNamesInOrg">,
    private readonly scanStore: Pick<TScanStore, "listForAlert">,
    private readonly permissionService: TSecretScanningPermissionService,
    private readonly siteUrl: string | undefined
  ) {}

  async findEventTargets(input: TFindEventTargetsInput): Promise<TScanAlertTarget[]> {
    if (!input.projectId || !input.resourceId) return [];

    const scans = await this.scanStore.listForAlert({
      projectId: input.projectId,
      dataSourceId: input.resourceId,
      scanIds: input.targetIds,
      scanTriggers: ScanAlertConditionSchema.parse(input.condition)?.scanTriggers
    });

    if (input.eventType === SecretScanningAlertEvent.SecretsDetected) {
      const { unresolvedFindings } = parseAlertEventPayload(
        SecretsDetectedPayloadSchema,
        input.eventType,
        input.payload
      );
      return scans.map((scan) => ({ ...scan, event: SecretScanningAlertEvent.SecretsDetected, unresolvedFindings }));
    }

    if (input.eventType === SecretScanningAlertEvent.ScanFailed) {
      const { errorMessage } = parseAlertEventPayload(ScanFailedPayloadSchema, input.eventType, input.payload);
      return scans.map((scan) => ({ ...scan, event: SecretScanningAlertEvent.ScanFailed, errorMessage }));
    }

    return [];
  }

  async buildViewUrl(alert: TAlertContext): Promise<string> {
    return alert.eventType === SecretScanningAlertEvent.ScanFailed
      ? `${this.projectUrl(alert)}/data-sources`
      : `${this.projectUrl(alert)}/findings`;
  }

  buildPayload(alert: TAlertContext, targets: TScanAlertTarget[], viewUrl: string): TAlertPayload {
    const isScanFailed = alert.eventType === SecretScanningAlertEvent.ScanFailed;
    const [first] = targets;

    const summary = (() => {
      if (isScanFailed) {
        return targets.length === 1 && first
          ? `Secret scanning failed for ${first.resourceName}`
          : `Secret scanning failed for ${targets.length} resources`;
      }
      const total = targets.reduce(
        (sum, target) =>
          sum + (target.event === SecretScanningAlertEvent.SecretsDetected ? target.unresolvedFindings : 0),
        0
      );
      const where = targets.length === 1 && first ? first.resourceName : `${targets.length} resources`;
      return `${pluralizeSecrets(total)} detected in ${where}. Rotate any that are real`;
    })();

    return {
      alert: {
        id: alert.id,
        name: alert.name,
        orgId: alert.orgId,
        ...(alert.projectId ? { projectId: alert.projectId } : {}),
        resourceType: alert.resourceType,
        viewUrl
      },
      eventKey: alert.eventType,
      eventLabel: isScanFailed ? "Scan Failed" : "Secrets Detected",
      webhookType: isScanFailed
        ? "com.infisical.secret-scanning.scan-failed"
        : "com.infisical.secret-scanning.secrets-detected",
      resourceKind: "Secret Scanning",
      resourceOwnerKind: "Secret Scanning",
      severity: isScanFailed ? "error" : "critical",
      summary,
      items: targets.map((target) => ({
        id: target.scanId,
        title: target.resourceName,
        identifier: dataSourceLabel(target),
        url:
          target.event === SecretScanningAlertEvent.ScanFailed
            ? `${this.projectUrl(alert)}/data-sources/${target.dataSourceType}/${target.dataSourceId}`
            : `${this.projectUrl(alert)}/findings?scanId=${target.scanId}`,
        fields: [
          { label: "Scan", value: scanLabel(target) },
          target.event === SecretScanningAlertEvent.ScanFailed
            ? { label: "Error", value: target.errorMessage }
            : { label: "Secrets", value: String(target.unresolvedFindings) }
        ]
      }))
    };
  }

  // eslint-disable-next-line class-methods-use-this
  targetId(target: TScanAlertTarget): string {
    return target.scanId;
  }

  // Alerts are part of a data source's settings, so they take the data source's own permissions.
  async assertPermission({ action, projectId, resourceId, actor }: TAlertPermissionInput): Promise<void> {
    await this.assertResourceInScope({ projectId, resourceId });

    const permission = await this.permissionService.getSecretScanningPermission({
      actor,
      projectId: requireProject(projectId)
    });

    permission.assert({
      action: ProjectPermissionSecretScanningDataSourceActions.Read,
      subject: ProjectPermissionSub.SecretScanningDataSources
    });

    if (action !== AlertPermissionAction.Read) {
      permission.assert({
        action: ProjectPermissionSecretScanningDataSourceActions.Edit,
        subject: ProjectPermissionSub.SecretScanningDataSources
      });
    }
  }

  // Without a resourceId there is nothing to bind-check: that is a test send, or a list of the project's alerts.
  // Creating an alert without one is refused earlier, since this provider has no project-wide alerts.
  async assertResourceInScope(input: { projectId?: string | null; resourceId?: string | null }): Promise<void> {
    const projectId = requireProject(input.projectId);
    if (!input.resourceId) return;

    const [dataSource] = await this.dataSourceStore.listByIds({ projectId, ids: [input.resourceId] });
    if (!dataSource) {
      throw new EntityNotFoundError({
        message: `Data source with ID '${input.resourceId}' not found in Secret Scanning`
      });
    }
  }

  getResourceNames({ orgId, resourceIds }: { orgId: string; resourceIds: string[] }): Promise<Map<string, string>> {
    return this.dataSourceStore.findNamesInOrg({ orgId, ids: resourceIds });
  }

  private projectUrl({ orgId, projectId }: TAlertContext) {
    return `${this.siteUrl}/organizations/${orgId}/projects/secret-scanning/${projectId}`;
  }
}
