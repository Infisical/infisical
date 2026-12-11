import { useFormContext, useWatch } from "react-hook-form";
import { InfoIcon, TriangleAlertIcon } from "lucide-react";

import {
  Alert,
  AlertDescription,
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
  Toggle
} from "@app/components/v3";
import { ProjectPermissionSub, useProjectPermission } from "@app/context";
import { ProjectPermissionActions } from "@app/context/ProjectPermissionContext/types";
import {
  ALERT_EVENT_TYPE_DESCRIPTIONS,
  ALERT_EVENT_TYPE_LABELS,
  ALERT_RESOURCE_EVENT_TYPES,
  AlertChannelType,
  AlertPrincipalType,
  POLICY_ALERT_RESOURCE_TYPES,
  TAlert,
  TChannelForm,
  toChannelForm
} from "@app/hooks/api/alerts";
import { PolicyType } from "@app/hooks/api/policies/enums";
import { buildNextChannel, ChannelsField } from "@app/views/Alerts";

import {
  serializeAlertChannels,
  TApprovalPolicyFormSchema,
  TPolicyAlertForm
} from "./approvalPolicyFormSchema";

const buildProjectAdminsChannel = (projectId: string): TChannelForm => ({
  ...buildNextChannel([], AlertChannelType.Email),
  recipients: [{ principalType: AlertPrincipalType.ProjectAdmins, principalId: projectId }]
});

// A list rather than a map keyed by event, because event types contain dots and form paths split on them.
export const buildPolicyAlerts = (
  policyType: PolicyType,
  savedAlerts: TAlert[] = []
): TPolicyAlertForm[] =>
  ALERT_RESOURCE_EVENT_TYPES[POLICY_ALERT_RESOURCE_TYPES[policyType]].map((eventType) => {
    const saved = savedAlerts.find((alert) => alert.eventType === eventType);
    if (!saved) return { eventType, enabled: false, channels: [] };
    const channels = saved.channels.map(toChannelForm);
    return {
      eventType,
      enabled: saved.enabled,
      channels,
      saved: {
        alertId: saved.id,
        enabled: saved.enabled,
        channels: serializeAlertChannels(channels)
      }
    };
  });

// Recipient cleanup switches off a saved email channel once everyone on it has left.
const getEmptiedChannelNames = (channels: TChannelForm[]) =>
  channels
    .filter(
      (channel) =>
        channel.id &&
        !channel.enabled &&
        channel.channelType === AlertChannelType.Email &&
        !channel.recipients.length
    )
    .map((channel) => `"${channel.name}"`);

type Props = {
  projectId: string;
  policyType: PolicyType;
  policyId?: string;
};

export const PolicyAlertsFields = ({ projectId, policyType, policyId }: Props) => {
  const { control, setValue, clearErrors } = useFormContext<TApprovalPolicyFormSchema>();
  const { permission } = useProjectPermission();
  const alerts = useWatch({ control, name: "alerts" });

  if (permission.cannot(ProjectPermissionActions.Edit, ProjectPermissionSub.SecretApproval)) {
    return (
      <p className="text-sm text-muted">
        You can&apos;t set up alerts for this policy. That needs permission to edit approval
        policies. Ask a project admin to add them.
      </p>
    );
  }

  const toggleEvent = (index: number, enabled: boolean) => {
    setValue(`alerts.${index}.enabled`, enabled, { shouldDirty: true });
    if (enabled && !alerts[index].channels.length) {
      setValue(`alerts.${index}.channels`, [buildProjectAdminsChannel(projectId)], {
        shouldDirty: true
      });
    }
    if (!enabled) clearErrors(`alerts.${index}`);
  };

  return (
    <>
      <Alert>
        <InfoIcon />
        <AlertDescription>
          Approvers still get an email for every request that needs their review. Alerts notify
          anyone else you choose.
        </AlertDescription>
      </Alert>
      {alerts.map(({ eventType, enabled, channels }, index) => (
        <Item key={eventType} variant="outline">
          <ItemMedia>
            <Toggle
              aria-label={ALERT_EVENT_TYPE_LABELS[eventType]}
              variant="project"
              checked={enabled}
              onCheckedChange={(checked) => toggleEvent(index, checked)}
            />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>{ALERT_EVENT_TYPE_LABELS[eventType]}</ItemTitle>
            <ItemDescription>{ALERT_EVENT_TYPE_DESCRIPTIONS[eventType]}</ItemDescription>
          </ItemContent>
          <ItemActions className="text-xs text-muted">
            {enabled ? `${channels.length} channel${channels.length === 1 ? "" : "s"}` : "Off"}
          </ItemActions>
          {enabled && (
            <div className="flex basis-full flex-col gap-3 pt-2">
              {getEmptiedChannelNames(channels).length > 0 && (
                <Alert variant="warning">
                  <TriangleAlertIcon />
                  <AlertDescription>
                    Channels with no recipients left are switched off:{" "}
                    {getEmptiedChannelNames(channels).join(", ")}. Add a recipient or remove them.
                  </AlertDescription>
                </Alert>
              )}
              <ChannelsField
                projectId={projectId}
                resourceType={POLICY_ALERT_RESOURCE_TYPES[policyType]}
                resourceId={policyId}
                name={`alerts.${index}.channels`}
              />
            </div>
          )}
        </Item>
      ))}
    </>
  );
};
