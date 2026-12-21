import { useMemo, useState } from "react";
import { Alert, AlertDescription } from "@infisical/cipher/ui/alert";
import { Card } from "@infisical/cipher/ui/card";
import { FieldError } from "@infisical/cipher/ui/field";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import type { MultiStepStep } from "@infisical/cipher/ui/multi-step";
import { Skeleton } from "@infisical/cipher/ui/skeleton";
import { Switch } from "@infisical/cipher/ui/switch";
import { SmallText } from "@infisical/cipher/ui/text";

import {
  ProjectPermissionActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import {
  ALERT_EVENT_TYPE_DESCRIPTIONS,
  ALERT_RESOURCE_EVENT_TYPES,
  ALERT_RESOURCE_TYPES_WITH_EMAIL_ADDRESSES,
  ALERT_RESOURCE_TYPES_WITH_PROJECT_RECIPIENTS,
  AlertChannelType,
  type AlertEventType,
  AlertPrincipalType,
  type AlertResourceType,
  APPROVER_ALERT_EVENT_TYPES,
  type TAlert,
  type TChannelForm
} from "@app/hooks/api/alerts/types";
import { toChannelForm, toChannelInput } from "@app/hooks/api/alerts/utils";

import { useProjectPermission } from "../../../access/permissions";
import { toast } from "../../../access/toast";
import { ChannelsStep } from "../../../cert-manager/SettingsPage/alert-channels";
import { useAlertMembers } from "../../../cert-manager/SettingsPage/alert-members";
import {
  buildNextChannel,
  describeChannel,
  pluralize,
  type TDraftChannel,
  type TFieldErrors,
  toDraftChannel,
  validateChannels
} from "../../../cert-manager/SettingsPage/alert-model";
import { DEFAULT_NAMES, EVENT_LABELS, useAlertGroups } from "../../../components/resource-alerts";
import { useV4Adapter } from "../../../data/adapters";
import { ReviewSection } from "../../OverviewPage/secrets/flows/secret-rotation/fields";
import { fromDraftChannel } from "../../OverviewPage/secrets/secret-sync/failure-alert";

type EventDraft = { enabled: boolean; alertId?: string; channels?: TDraftChannel[] };
type EventDrafts = Partial<Record<AlertEventType, EventDraft>>;

const OFF: EventDraft = { enabled: false };

const buildApproversChannel = (projectId: string): TChannelForm => ({
  ...buildNextChannel([], AlertChannelType.Email),
  recipients: [{ principalType: AlertPrincipalType.Approvers, principalId: projectId }]
});

// Approvers are emailed only through alerts, so a new policy starts with them on.
const newPolicyDrafts = (resourceType: AlertResourceType, projectId: string): EventDrafts =>
  Object.fromEntries(
    ALERT_RESOURCE_EVENT_TYPES[resourceType]
      .filter((event) => APPROVER_ALERT_EVENT_TYPES.includes(event))
      .map((event) => [
        event,
        { enabled: true, channels: [toDraftChannel(buildApproversChannel(projectId))] }
      ])
  );

// Recipient cleanup switches off a saved email channel once everyone on it has left.
const getEmptiedChannelNames = (channels: TDraftChannel[]) =>
  channels
    .filter(
      (channel) =>
        channel.id &&
        !channel.enabled &&
        channel.channelType === AlertChannelType.Email &&
        !channel.recipients.length
    )
    .map((channel) => `"${channel.name}"`);

const toInput = (channel: TDraftChannel) => toChannelInput(fromDraftChannel(channel));

const channelsKey = ({ channels = [] }: EventDraft) => JSON.stringify(channels.map(toInput));

// An event that is off sends no channels, so its hidden ones don't count as a change.
const serialize = (draft: EventDraft) => (draft.enabled ? channelsKey(draft) : "off");

const toDrafts = (alerts: TAlert[]): EventDrafts =>
  Object.fromEntries(
    alerts.map((alert) => [
      alert.eventType,
      {
        enabled: alert.enabled,
        alertId: alert.id,
        channels: alert.channels.map((channel) => toDraftChannel(toChannelForm(channel)))
      }
    ])
  );

type ChannelProps = {
  projectId: string;
  resourceType: AlertResourceType;
  resourceId?: string;
  alertId?: string;
  channels: TDraftChannel[];
  errors: TFieldErrors;
  onChange: (channels: TDraftChannel[]) => void;
  onErrorsChange: (errors: TFieldErrors) => void;
};

const PolicyAlertChannels = ({ projectId, resourceType, resourceId, ...props }: ChannelProps) => {
  const members = useAlertMembers(projectId);
  const groupOptions = useAlertGroups(projectId);
  return (
    <ChannelsStep
      {...props}
      projectId={projectId}
      members={members}
      groupOptions={groupOptions}
      hasEnterprise
      resource={{ resourceType, resourceId: resourceId ?? null }}
      projectRecipients={ALERT_RESOURCE_TYPES_WITH_PROJECT_RECIPIENTS.includes(resourceType)}
      allowEmailAddresses={ALERT_RESOURCE_TYPES_WITH_EMAIL_ADDRESSES.includes(resourceType)}
    />
  );
};

const PolicyAlertsReview = ({
  projectId,
  events,
  drafts
}: {
  projectId: string;
  events: AlertEventType[];
  drafts: EventDrafts;
}) => {
  const members = useAlertMembers(projectId);
  const describe = (channel: TDraftChannel) =>
    [channel.name, describeChannel(fromDraftChannel(channel), members)].filter(Boolean).join(": ");
  return (
    <ReviewSection
      label="Alerts"
      items={
        events.length
          ? events.map(
              (event) =>
                [
                  EVENT_LABELS[event],
                  (drafts[event]?.channels ?? []).map(describe).join("; ")
                ] as const
            )
          : [["Events", "None. You can add alerts later from Edit policy."]]
      }
    />
  );
};

// policyId is the policy being edited; without it the alerts belong to a policy that's still being created.
// A delegated policy has no approvers in Infisical, so a new one starts with no alerts.
export const usePolicyAlerts = ({
  projectId,
  resourceType,
  policyId,
  isDelegated
}: {
  projectId: string;
  resourceType: AlertResourceType;
  policyId?: string;
  isDelegated?: boolean;
}) => {
  const settings = useV4Adapter("certManagerSettings");
  const createAlert = settings.useCreateAlert();
  const updateAlert = settings.useUpdateAlert();
  const savedAlerts = settings.useAlerts(
    { resourceType, resourceId: policyId, projectId },
    { enabled: Boolean(policyId), refetchOnMount: "always" }
  );
  const { permission } = useProjectPermission(projectId);
  const canEdit = permission.can(
    ProjectPermissionActions.Edit,
    ProjectPermissionSub.SecretApproval
  );
  const [baseline, setBaseline] = useState<EventDrafts>();
  const [drafts, setDrafts] = useState<EventDrafts>({});
  const [errors, setErrors] = useState<Partial<Record<AlertEventType, TFieldErrors>>>({});
  // Someone who can't edit policies can't save their alerts, so they get no defaults. Memoized so the default
  // channels keep their uid between renders.
  const defaults = useMemo(
    () => (policyId || isDelegated || !canEdit ? {} : newPolicyDrafts(resourceType, projectId)),
    [policyId, isDelegated, canEdit, resourceType, projectId]
  );
  // A cached list can predate another admin's change, and saving on top of it would undo that change, so the
  // query refetches on every open and the snapshot waits for that fetch.
  if (policyId && savedAlerts.isFetchedAfterMount && savedAlerts.data && !baseline) {
    const seeded = toDrafts(savedAlerts.data);
    setBaseline(seeded);
    setDrafts(seeded);
  }
  const eventTypes = ALERT_RESOURCE_EVENT_TYPES[resourceType];
  const draftOf = (event: AlertEventType) => drafts[event] ?? defaults[event] ?? OFF;
  const enabledEvents = eventTypes.filter((event) => draftOf(event).enabled);
  const changedEvents = eventTypes.filter(
    (event) => serialize(draftOf(event)) !== serialize(baseline?.[event] ?? OFF)
  );
  // A new policy's default alerts are still written on save, but don't make an untouched sheet dirty.
  const isDirty = eventTypes.some(
    (event) => serialize(draftOf(event)) !== serialize((baseline ?? defaults)[event] ?? OFF)
  );

  const update = (event: AlertEventType, draft: EventDraft) =>
    setDrafts({ ...drafts, [event]: draft });

  const validate = () => {
    const next: Partial<Record<AlertEventType, TFieldErrors>> = {};
    changedEvents.forEach((event) => {
      const { enabled, channels = [] } = draftOf(event);
      if (!enabled) return;
      const eventErrors = channels.length
        ? validateChannels(channels)
        : { channels: "Add at least one channel, or switch this event off." };
      if (Object.keys(eventErrors).length) next[event] = eventErrors;
    });
    setErrors(next);
    return Object.keys(next).length === 0;
  };

  const write = (event: AlertEventType, id: string) => {
    const draft = draftOf(event);
    const { enabled, channels = [] } = draft;
    const saved = baseline?.[event];
    if (saved?.alertId)
      return updateAlert.mutateAsync({
        alertId: saved.alertId,
        enabled,
        ...(enabled &&
          channelsKey(draft) !== channelsKey(saved) && { channels: channels.map(toInput) })
      });
    return createAlert.mutateAsync({
      name: DEFAULT_NAMES[event],
      resourceType,
      resourceId: id,
      projectId,
      eventType: event,
      enabled: true,
      condition: null,
      channels: channels.map(toInput)
    });
  };

  const save = async (id: string) => {
    let written = 0;
    try {
      // One at a time, so a channel the server refuses fails once rather than once per event.
      for (const event of changedEvents) {
        // eslint-disable-next-line no-await-in-loop
        await write(event, id);
        written += 1;
      }
      return true;
    } catch {
      if (policyId)
        toast({
          tone: "bad",
          title: "Policy saved, but some of its alerts weren't",
          description: "Try again from Edit policy."
        });
      else
        toast({
          tone: "bad",
          title: written
            ? "Policy created, but not all of its alerts were saved"
            : "Policy created, but its alerts weren't",
          description: "You can add them from Edit policy."
        });
      return false;
    }
  };

  const fields = () => {
    if (!canEdit)
      return (
        <SmallText muted>
          You can&apos;t set up alerts for this policy, and approvers are only emailed through
          alerts. That needs permission to edit approval policies, so ask a project admin to add
          them.
        </SmallText>
      );
    if (policyId && savedAlerts.error)
      return (
        <Alert tone="bad" title="Couldn't load this policy's alerts">
          Saving leaves them unchanged. Close and reopen the policy to try again.
        </Alert>
      );
    if (policyId && !baseline) return <Skeleton lines={4} />;
    return (
      <Stack gap={12}>
        {eventTypes.map((event) => {
          const draft = draftOf(event);
          const channels = draft.channels ?? [];
          const eventErrors = errors[event] ?? {};
          const emptiedChannelNames = getEmptiedChannelNames(channels);
          return (
            <Card key={event}>
              <Stack gap={16}>
                <Inline gap={12} justify="between" align="start" wrap={false}>
                  <Switch
                    label={EVENT_LABELS[event]}
                    description={ALERT_EVENT_TYPE_DESCRIPTIONS[event]}
                    checked={draft.enabled}
                    onCheckedChange={(enabled) => {
                      update(event, {
                        ...draft,
                        enabled,
                        channels: draft.channels ?? [
                          toDraftChannel(buildApproversChannel(projectId))
                        ]
                      });
                      setErrors({ ...errors, [event]: {} });
                    }}
                  />
                  <SmallText muted>
                    {draft.enabled ? pluralize(channels.length, "channel") : "Off"}
                  </SmallText>
                </Inline>
                {draft.enabled && (
                  <Stack gap={12}>
                    {emptiedChannelNames.length > 0 && (
                      <Alert tone="warn">
                        <AlertDescription>
                          Channels with no recipients left are switched off:{" "}
                          {emptiedChannelNames.join(", ")}. Add a recipient or remove them.
                        </AlertDescription>
                      </Alert>
                    )}
                    {eventErrors.channels && (
                      <FieldError errors={[{ message: eventErrors.channels }]} />
                    )}
                    <PolicyAlertChannels
                      projectId={projectId}
                      resourceType={resourceType}
                      resourceId={policyId}
                      alertId={draft.alertId}
                      channels={channels}
                      errors={eventErrors}
                      onChange={(next) => {
                        update(event, { ...draft, channels: next });
                        if (eventErrors.channels) setErrors({ ...errors, [event]: {} });
                      }}
                      onErrorsChange={(next) => setErrors({ ...errors, [event]: next })}
                    />
                  </Stack>
                )}
              </Stack>
            </Card>
          );
        })}
      </Stack>
    );
  };

  const step: MultiStepStep = {
    title: "Alerts",
    description: isDelegated
      ? undefined
      : "Approvers are only emailed through these alerts, so keep all approvers on new requests.",
    nextLabel: enabledEvents.length ? undefined : "Skip",
    validate,
    content: fields()
  };

  return {
    step,
    review: (
      <PolicyAlertsReview
        projectId={projectId}
        events={enabledEvents}
        drafts={Object.fromEntries(eventTypes.map((event) => [event, draftOf(event)]))}
      />
    ),
    isDirty,
    save,
    reset: () => {
      setDrafts({});
      setErrors({});
    }
  };
};
