import { z } from "zod";

import { RuleViolationError } from "@app/domains/lib/errors";
import {
  AlertPermissionAction,
  AlertTriggerType,
  formatUtcDate,
  type TAlertContext,
  type TAlertEventDefinition,
  type TAlertPayload,
  type TAlertPermissionInput,
  type TAlertRecipientPolicy,
  type TEventAlertProvider,
  type TFindEventTargetsInput
} from "@app/domains/platform/alerting/ce/module";
import {
  OrgPermissionGatewayActions,
  OrgPermissionSubjects,
  type TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { getConfig } from "@app/lib/config/env";

import {
  GATEWAY_OFFLINE_EVENT,
  GATEWAY_RESOURCE_TYPE,
  GatewayOfflinePayloadSchema
} from "../../../ce/services/helpers/gateway-events";
import { TGatewayReadService } from "../../../ce/services/dependencies";

const GatewayOfflineConditionSchema = z.object({}).nullish();

export type TGatewayAlertTarget = {
  gatewayId: string;
  name: string;
  lastSeenAt: Date;
};

// What Alerting needs to send `networking.gateway.offline`, which GatewayHealthService emits per claimed batch.
export class GatewayAlertProvider implements TEventAlertProvider<TGatewayAlertTarget> {
  readonly resourceType = GATEWAY_RESOURCE_TYPE;

  readonly events: TAlertEventDefinition[] = [
    {
      key: GATEWAY_OFFLINE_EVENT,
      triggerType: AlertTriggerType.Event,
      conditionSchema: GatewayOfflineConditionSchema
    }
  ];

  readonly supportsScopeWideAlerts = true;

  readonly recipientPolicy: TAlertRecipientPolicy = { atOrgScope: true };

  constructor(
    private readonly gatewayReadService: TGatewayReadService,
    private readonly orgPermissionService: TOrgPermissionService
  ) {}

  // eslint-disable-next-line class-methods-use-this
  async buildViewUrl(alert: TAlertContext): Promise<string> {
    return `${getConfig().SITE_URL}/organizations/${alert.orgId}/networking`;
  }

  async findEventTargets(input: TFindEventTargetsInput): Promise<TGatewayAlertTarget[]> {
    const parsed = GatewayOfflinePayloadSchema.safeParse(input.payload);
    if (!parsed.success) {
      throw new Error(
        `Unreadable '${GATEWAY_OFFLINE_EVENT}' payload: ${parsed.error.issues
          .map((issue) => `${issue.path.join(".")} ${issue.message}`)
          .join(", ")}`
      );
    }

    const lastSeenById = new Map(parsed.data.gateways.map((gateway) => [gateway.id, gateway.lastSeenAt]));
    const gateways = await this.gatewayReadService.listGatewayNamesForAlert({
      orgId: input.orgId,
      gatewayIds: input.targetIds
    });

    return gateways.flatMap((gateway) => {
      const lastSeenAt = lastSeenById.get(gateway.id);
      return lastSeenAt ? [{ gatewayId: gateway.id, name: gateway.name, lastSeenAt }] : [];
    });
  }

  // eslint-disable-next-line class-methods-use-this
  buildPayload(alert: TAlertContext, targets: TGatewayAlertTarget[], viewUrl: string): TAlertPayload {
    const [first] = targets;

    return {
      alert: {
        id: alert.id,
        name: alert.name,
        orgId: alert.orgId,
        resourceType: alert.resourceType,
        viewUrl
      },
      eventKey: GATEWAY_OFFLINE_EVENT,
      eventLabel: "Offline",
      webhookType: "com.infisical.networking.gateway.offline",
      resourceKind: "Gateway",
      resourceOwnerKind: "Organization",
      severity: "critical",
      summary: targets.length === 1 ? `Gateway "${first.name}" is offline` : `${targets.length} gateways are offline`,
      items: targets.map((target) => ({
        id: target.gatewayId,
        title: target.name,
        summary: `Gateway "${target.name}" is offline`,
        identifier: target.gatewayId,
        fields: [{ label: "Last Seen", value: formatUtcDate(target.lastSeenAt) }]
      }))
    };
  }

  // eslint-disable-next-line class-methods-use-this
  targetId(target: TGatewayAlertTarget): string {
    return target.gatewayId;
  }

  async assertPermission(input: TAlertPermissionInput): Promise<void> {
    const permission = await this.orgPermissionService.getOrgPermission({ actor: input.actor, orgId: input.orgId });

    const actions = (() => {
      if (input.action === AlertPermissionAction.Read) return [OrgPermissionGatewayActions.ListGateways];
      if (input.action === AlertPermissionAction.Delete) return [OrgPermissionGatewayActions.EditGateways];
      return [OrgPermissionGatewayActions.EditGateways, OrgPermissionGatewayActions.ListGateways];
    })();

    for (const action of actions) {
      permission.assert({ action, subject: OrgPermissionSubjects.Gateway });
    }
  }

  // The offline event carries no resourceId, so only org-wide alerts can hear it. An alert bound to one gateway
  // would never fire, and gateways belong to the organization, not to a project.
  // eslint-disable-next-line class-methods-use-this
  async assertResourceInScope(input: {
    orgId: string;
    projectId?: string | null;
    resourceId?: string | null;
  }): Promise<void> {
    if (input.resourceId) {
      throw new RuleViolationError({
        message: "Gateway alerts apply to every gateway in the organization and cannot target one gateway"
      });
    }
    if (input.projectId) {
      throw new RuleViolationError({
        message: "Gateway alerts apply to the whole organization and cannot be scoped to a project"
      });
    }
  }
}
