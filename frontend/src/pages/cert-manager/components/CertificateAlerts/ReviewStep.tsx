import { ReactNode } from "react";
import { UseFormReturn, useWatch } from "react-hook-form";
import { twMerge } from "tailwind-merge";

import { PkiSyncFilterValueBadges } from "@app/components/pki-syncs/PkiSyncFilterBadges";
import { Badge } from "@app/components/v3";
import {
  ALERT_CHANNEL_TYPE_LABELS,
  AlertChannelType,
  AlertPrincipalType,
  TChannelForm
} from "@app/hooks/api/alerts";

import {
  CERTIFICATE_ALERT_EVENT_LABELS,
  CERTIFICATE_FILTER_DEFINITIONS,
  CertificateAlertScopeKind,
  CertificateFilterKind,
  formatAlertBefore,
  getFilterKinds,
  getFilterName,
  getNoFiltersDescription,
  isExpiryEventType,
  ALERT_SUBJECT_DEFINITIONS,
  getAlertSubject,
  TCertificateAlertForm,
  TCertificateAlertScope,
  TMemberEmails,
  toRecipientEmails
} from "./types";

type Props = {
  form: UseFormReturn<TCertificateAlertForm>;
  scope: TCertificateAlertScope;
  members: TMemberEmails;
};

const Section = ({ title, children }: { title: string; children: ReactNode }) => (
  <div className="flex flex-col gap-4">
    <p className="border-b border-border pb-2 text-sm font-medium text-foreground">{title}</p>
    {children}
  </div>
);

const Detail = ({
  label,
  children,
  className
}: {
  label: string;
  children: ReactNode;
  className?: string;
}) => (
  <div className={twMerge("flex min-w-0 flex-col gap-1", className)}>
    <span className="text-xs text-muted">{label}</span>
    <div className="text-sm break-words text-foreground">{children}</div>
  </div>
);

const EnabledBadge = ({ enabled }: { enabled: boolean }) => (
  <Badge variant={enabled ? "success" : "neutral"}>{enabled ? "Enabled" : "Disabled"}</Badge>
);

const describeChannel = (channel: TChannelForm, members: TMemberEmails): string => {
  switch (channel.channelType) {
    case AlertChannelType.Email: {
      const groupCount = channel.recipients.filter(
        (recipient) => recipient.principalType === AlertPrincipalType.Group
      ).length;
      const recipients = [
        ...toRecipientEmails(channel.recipients, members),
        ...(groupCount ? [`${groupCount} group(s)`] : [])
      ].join(", ");
      return channel.sendOneEmailToAllRecipients ? `Grouped email: ${recipients}` : recipients;
    }
    case AlertChannelType.Webhook:
      return channel.url ?? "";
    case AlertChannelType.SlackApp:
      return (channel.slackChannels ?? [])
        .map((slackChannel) => `#${slackChannel.name}`)
        .join(", ");
    case AlertChannelType.Slack:
      return "Slack Incoming Webhook";
    case AlertChannelType.MicrosoftTeams:
      return "Microsoft Teams Incoming Webhook";
    case AlertChannelType.PagerDuty:
      return "PagerDuty Events API v2";
    case AlertChannelType.IncidentIo:
      return channel.url || "incident.io HTTP alert source";
    default:
      return "";
  }
};

const FilterDetails = ({
  kinds,
  filters,
  conditionNames
}: {
  kinds: CertificateFilterKind[];
  filters: Partial<Record<CertificateFilterKind, string[]>>;
  conditionNames: Record<string, string>;
}) => (
  <>
    {kinds.map((kind) => {
      const ids = filters[kind] ?? [];
      return (
        <Detail key={kind} label={CERTIFICATE_FILTER_DEFINITIONS[kind].label}>
          {ids.length ? (
            <PkiSyncFilterValueBadges
              values={ids.map((id) => getFilterName(kind, id, conditionNames))}
            />
          ) : (
            CERTIFICATE_FILTER_DEFINITIONS[kind].allLabel
          )}
        </Detail>
      );
    })}
  </>
);

export const ReviewStep = ({ form, scope, members }: Props) => {
  const values = useWatch({ control: form.control }) as TCertificateAlertForm;
  const isExpiry = isExpiryEventType(values.eventType);
  const filterKinds = getFilterKinds(values.eventType);

  return (
    <div className="flex flex-col gap-8">
      <Section title="Basic Information">
        <div className="grid grid-cols-2 gap-x-6 gap-y-4 lg:grid-cols-4">
          <Detail label="Name">{values.name}</Detail>
          {values.description && (
            <Detail label="Description" className="col-span-full whitespace-pre-wrap lg:col-span-3">
              <p className="wrap-anywhere">{values.description}</p>
            </Detail>
          )}
          <Detail label="Alert Type">{CERTIFICATE_ALERT_EVENT_LABELS[values.eventType]}</Detail>
          <Detail label="Status">
            <EnabledBadge enabled={values.enabled} />
          </Detail>
          {isExpiry && (
            <Detail label="Alert Before">{formatAlertBefore(values.alertBefore)}</Detail>
          )}
          {isExpiry && (
            <Detail label="Repeat daily">
              <EnabledBadge enabled={values.dailyReminder} />
            </Detail>
          )}
        </div>
      </Section>

      {scope.kind === CertificateAlertScopeKind.CertificateManager && (
        <Section
          title={ALERT_SUBJECT_DEFINITIONS[getAlertSubject(values.eventType)].filtersStep.title}
        >
          {filterKinds.some((kind) => values[kind]?.length) ? (
            <div className="grid grid-cols-2 gap-x-6 gap-y-4">
              <FilterDetails
                kinds={filterKinds}
                filters={values}
                conditionNames={values.conditionNames}
              />
            </div>
          ) : (
            <span className="text-sm text-muted">{getNoFiltersDescription(values.eventType)}</span>
          )}
        </Section>
      )}

      <Section title="Notification Channels">
        <div className="flex flex-col gap-3">
          {values.channels.map((channel, index) => (
            <div
              // eslint-disable-next-line react/no-array-index-key
              key={`${channel.channelType}-${index}`}
              className="flex items-center justify-between gap-4 rounded-md border border-border bg-container px-4 py-3"
            >
              <div className="flex min-w-0 flex-col gap-1">
                <span className="text-sm text-foreground">
                  {ALERT_CHANNEL_TYPE_LABELS[channel.channelType]}
                </span>
                <span className="truncate text-xs text-muted">
                  {describeChannel(channel, members)}
                </span>
              </div>
              <EnabledBadge enabled={channel.enabled} />
            </div>
          ))}
        </div>
      </Section>
    </div>
  );
};
