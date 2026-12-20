import { z } from "zod";

import { ReadFrom } from "@app/domains/lib/data-access";
import { RuleViolationError } from "@app/domains/lib/errors";
import {
  AlertPermissionAction,
  AlertTriggerType,
  formatUtcDate,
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
  OrgPermissionAuditLogsActions,
  OrgPermissionSubjects,
  type TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";

import { LogProvider } from "../../models/audit-log-stream";
import { LOG_PROVIDER_NAMES } from "../../models/providers/provider-names";
import type { TAuditLogStreamStore } from "../dependencies";
import {
  AUDIT_LOG_STREAM_DELIVERY_FAILED_EVENT,
  AUDIT_LOG_STREAM_RESOURCE_TYPE,
  AuditLogStreamDeliveryFailedPayloadSchema
} from "../helpers/stream-delivery-events";

const DeliveryFailedConditionSchema = z.object({}).nullish();

export type TAuditLogStreamAlertTarget = {
  streamId: string;
  provider: string;
  errorMessage: string;
  droppedCount: number;
  failingSince: Date;
};

const providerLabel = ({ provider }: TAuditLogStreamAlertTarget): string =>
  LOG_PROVIDER_NAMES[provider as LogProvider] ?? provider;

// What Alerting needs to send `audit-log.stream.delivery-failed`, which stream delivery emits when a stream starts
// failing.
export class AuditLogStreamAlertProvider implements TEventAlertProvider<TAuditLogStreamAlertTarget> {
  readonly resourceType = AUDIT_LOG_STREAM_RESOURCE_TYPE;

  readonly events: TAlertEventDefinition[] = [
    {
      key: AUDIT_LOG_STREAM_DELIVERY_FAILED_EVENT,
      triggerType: AlertTriggerType.Event,
      conditionSchema: DeliveryFailedConditionSchema
    }
  ];

  readonly supportsScopeWideAlerts = true;

  readonly recipientPolicy: TAlertRecipientPolicy = { atOrgScope: true };

  constructor(
    private readonly auditLogStreamStore: TAuditLogStreamStore,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly siteUrl: string | undefined
  ) {}

  async buildViewUrl(alert: TAlertContext): Promise<string> {
    return `${this.siteUrl}/organizations/${alert.orgId}/audit-logs?selectedTab=streams`;
  }

  async findEventTargets(input: TFindEventTargetsInput): Promise<TAuditLogStreamAlertTarget[]> {
    const payload = parseAlertEventPayload(
      AuditLogStreamDeliveryFailedPayloadSchema,
      AUDIT_LOG_STREAM_DELIVERY_FAILED_EVENT,
      input.payload
    );

    // From the primary: an empty read is terminal, so a replica that lags the failing flip would swallow the alert.
    const streams = await this.auditLogStreamStore.findManyInOrg(
      { ids: input.targetIds, orgId: input.orgId },
      { readFrom: ReadFrom.Primary }
    );

    return streams.map((stream) => ({
      streamId: stream.id,
      provider: stream.provider,
      errorMessage: payload.errorMessage,
      droppedCount: payload.droppedCount,
      failingSince: payload.failingSince
    }));
  }

  // eslint-disable-next-line class-methods-use-this
  buildPayload(alert: TAlertContext, targets: TAuditLogStreamAlertTarget[], viewUrl: string): TAlertPayload {
    const [first] = targets;

    return {
      alert: {
        id: alert.id,
        name: alert.name,
        orgId: alert.orgId,
        resourceType: alert.resourceType,
        viewUrl
      },
      eventKey: AUDIT_LOG_STREAM_DELIVERY_FAILED_EVENT,
      eventLabel: "Delivery Failed",
      webhookType: "com.infisical.audit-log.stream.delivery-failed",
      resourceKind: "Audit Log Stream",
      resourceOwnerKind: "Organization",
      severity: "critical",
      summary:
        targets.length === 1
          ? `Audit log events failed to reach the ${providerLabel(first)} stream`
          : `Audit log events failed to reach ${targets.length} streams`,
      items: targets.map((target) => ({
        id: target.streamId,
        title: `${providerLabel(target)} stream`,
        identifier: target.streamId,
        fields: [
          { label: "Provider", value: providerLabel(target) },
          { label: "Error", value: target.errorMessage },
          { label: "Undelivered Events", value: String(target.droppedCount) },
          { label: "Failing Since", value: formatUtcDate(target.failingSince) }
        ]
      }))
    };
  }

  // eslint-disable-next-line class-methods-use-this
  targetId(target: TAuditLogStreamAlertTarget): string {
    return target.streamId;
  }

  async assertPermission(input: TAlertPermissionInput): Promise<void> {
    const permission = await this.orgPermissionService.getOrgPermission({ actor: input.actor, orgId: input.orgId });

    const actions = (() => {
      if (input.action === AlertPermissionAction.Read) return [OrgPermissionAuditLogsActions.Read];
      if (input.action === AlertPermissionAction.Delete) return [OrgPermissionAuditLogsActions.Edit];
      return [OrgPermissionAuditLogsActions.Edit, OrgPermissionAuditLogsActions.Read];
    })();

    for (const action of actions) {
      permission.assert({ action, subject: OrgPermissionSubjects.AuditLogStreams });
    }
  }

  // The delivery-failed event carries no resourceId, so only org-wide alerts can hear it: an alert bound to one stream
  // would never fire. It carries no projectId either, so a project alert would fire for every stream in the org while
  // staying hidden from the org-level list where these are managed.
  // eslint-disable-next-line class-methods-use-this
  async assertResourceInScope(input: {
    orgId: string;
    projectId?: string | null;
    resourceId?: string | null;
  }): Promise<void> {
    if (input.resourceId) {
      throw new RuleViolationError({
        message: "Audit log stream alerts apply to every stream in the organization and cannot target one stream"
      });
    }
    if (input.projectId) {
      throw new RuleViolationError({
        message: "Audit log stream alerts apply to the whole organization and cannot be scoped to a project"
      });
    }
  }
}
