import { ReactElement } from "react";
import { Controller, useFormContext, useWatch } from "react-hook-form";
import { SendIcon, TrashIcon } from "lucide-react";

import { createNotification } from "@app/components/notifications";
import {
  Button,
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
  IconButton,
  Input,
  Label,
  Toggle
} from "@app/components/v3";
import { useScopeVariant } from "@app/hooks";
import {
  ALERT_CHANNEL_TYPE_LABELS,
  ALERT_RESOURCE_TYPES_WITH_APPROVER_RECIPIENTS,
  ALERT_RESOURCE_TYPES_WITH_EMAIL_ADDRESSES,
  ALERT_RESOURCE_TYPES_WITH_PROJECT_RECIPIENTS,
  AlertChannelType,
  isWebhookUrlChanged,
  SLACK_CHANNEL_TYPES,
  TAlertChannelRecipient,
  TChannelsForm,
  toChannelInput,
  useTestAlertChannel
} from "@app/hooks/api/alerts";

import { getChannelIcon } from "./channelIcons";
import { getChannelErrors, useChannelPath } from "./channelPath";
import { ChannelRecipientsField } from "./ChannelRecipientsField";
import { ChannelSecretInput, KEEP_PLACEHOLDER } from "./ChannelSecretInput";
import { SlackAppChannelFields } from "./SlackAppChannelFields";
import { SlackMethodSwitch } from "./SlackMethodSwitch";
import { WebhookAuthenticationField } from "./WebhookAuthenticationField";
import { WebhookHeadersField } from "./WebhookHeadersField";
import { WebhookSigningSecretField } from "./WebhookSigningSecretField";

export type TChannelRecipientsRenderProps = {
  value: TAlertChannelRecipient[];
  onChange: (recipients: TAlertChannelRecipient[]) => void;
  isError: boolean;
};

type Props = {
  index: number;
  projectId?: string;
  resourceType: string;
  resourceId?: string | null;
  alertId?: string;
  onRemove: () => void;
  canRemove: boolean;
  renderRecipients?: (props: TChannelRecipientsRenderProps) => ReactElement;
  allowsOneEmailToAllRecipients?: boolean;
  // A getter, not a form path: forms that embed alert channels in another resource's form use
  // `description` for that resource, and their alerts have none.
  getAlertDescription?: () => string | undefined;
  // Send test posts the description, so it is checked like the channel is, and the error lands on its field.
  validateAlertDescription?: () => Promise<boolean>;
};

export const ChannelCard = ({
  index,
  projectId,
  resourceType,
  resourceId,
  alertId,
  onRemove,
  canRemove,
  renderRecipients,
  allowsOneEmailToAllRecipients,
  getAlertDescription,
  validateAlertDescription
}: Props) => {
  const scopeVariant = useScopeVariant();
  const {
    control,
    register,
    getValues,
    trigger,
    formState: { errors }
  } = useFormContext<TChannelsForm>();
  const channelPath = useChannelPath(index);
  const testChannel = useTestAlertChannel();

  const channel = useWatch({ control, name: `${channelPath}` });
  const channelType = channel?.channelType;
  const isExisting = Boolean(channel?.id);
  const channelErrors = getChannelErrors(errors, channelPath);

  const Icon = getChannelIcon(channelType);
  const channelLabel = ALERT_CHANNEL_TYPE_LABELS[channelType];
  const allowEmailAddresses = ALERT_RESOURCE_TYPES_WITH_EMAIL_ADDRESSES.includes(resourceType);

  const onTest = async () => {
    const [isChannelValid, isDescriptionValid] = await Promise.all([
      trigger(`${channelPath}`),
      validateAlertDescription?.() ?? true
    ]);
    if (!isChannelValid || !isDescriptionValid) return;

    const { config, recipients } = toChannelInput(getValues(`${channelPath}`));
    try {
      const result = await testChannel.mutateAsync({
        resourceType,
        resourceId,
        projectId: projectId ?? null,
        alertId,
        channelId: channel?.id,
        channelType,
        config,
        recipients,
        description: getAlertDescription?.()
      });

      if (result.success && result.error) {
        createNotification({
          title: `Test ${channelLabel} alert only partly sent`,
          text: result.error,
          type: "warning"
        });
      } else if (result.success) {
        createNotification({
          text: `Test ${channelLabel} alert sent${
            result.deliveredTo && result.deliveredTo > 1
              ? ` to ${result.deliveredTo} recipients`
              : ""
          }`,
          type: "success"
        });
      } else {
        createNotification({
          title: `Test ${channelLabel} notification failed`,
          text: result.error ?? "The channel could not be reached.",
          type: "error"
        });
      }
    } catch {
      // MutationCache reports request errors (including the cooldown) globally.
    }
  };

  return (
    <div className="flex flex-col gap-4 rounded-md border border-border p-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Icon className="size-4 text-muted" />
          <span className="text-sm font-medium text-foreground">{channelLabel}</span>
        </div>
        <div className="flex items-center gap-3">
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={onTest}
            isPending={testChannel.isPending}
            isDisabled={testChannel.isPending}
          >
            <SendIcon className="size-3.5" />
            Send test
          </Button>
          <div className="flex items-center gap-2">
            <Label
              htmlFor={`${channelPath}-enabled`}
              className="cursor-pointer text-xs font-normal text-muted"
            >
              Enabled
            </Label>
            <Controller
              control={control}
              name={`${channelPath}.enabled`}
              render={({ field }) => (
                <Toggle
                  id={`${channelPath}-enabled`}
                  aria-label={`Toggle ${channelLabel} channel`}
                  variant={scopeVariant}
                  checked={field.value}
                  onCheckedChange={field.onChange}
                />
              )}
            />
          </div>
          {canRemove && (
            <IconButton aria-label="Remove channel" variant="ghost" size="xs" onClick={onRemove}>
              <TrashIcon className="size-4" />
            </IconButton>
          )}
        </div>
      </div>

      {channelType === AlertChannelType.Email && (
        <Field>
          <FieldLabel>Recipients</FieldLabel>
          <FieldContent>
            <Controller
              control={control}
              name={`${channelPath}.recipients`}
              render={({ field }) =>
                renderRecipients ? (
                  renderRecipients({
                    value: field.value ?? [],
                    onChange: field.onChange,
                    isError: Boolean(channelErrors?.recipients)
                  })
                ) : (
                  <ChannelRecipientsField
                    projectId={projectId}
                    allowEmailAddresses={allowEmailAddresses}
                    allowProjectRecipients={ALERT_RESOURCE_TYPES_WITH_PROJECT_RECIPIENTS.includes(
                      resourceType
                    )}
                    allowApproverRecipients={ALERT_RESOURCE_TYPES_WITH_APPROVER_RECIPIENTS.includes(
                      resourceType
                    )}
                    value={field.value ?? []}
                    onChange={field.onChange}
                    isError={Boolean(channelErrors?.recipients)}
                  />
                )
              }
            />
            {allowEmailAddresses && !renderRecipients && (
              <FieldDescription>
                Pick users or groups, or type an email address on a verified email domain.
              </FieldDescription>
            )}
            <FieldError errors={[channelErrors?.recipients as { message?: string } | undefined]} />
          </FieldContent>
        </Field>
      )}

      {channelType === AlertChannelType.Email && allowsOneEmailToAllRecipients && (
        <Controller
          control={control}
          name={`${channelPath}.sendOneEmailToAllRecipients`}
          render={({ field }) => (
            <Field orientation="horizontal">
              <FieldContent>
                <FieldLabel htmlFor={`${channelPath}-sendOneEmailToAllRecipients`}>
                  Send one email to all recipients
                </FieldLabel>
                <FieldDescription id={`${channelPath}-sendOneEmailToAllRecipients-description`}>
                  Recipients can see each other&apos;s addresses.
                </FieldDescription>
              </FieldContent>
              <Toggle
                id={`${channelPath}-sendOneEmailToAllRecipients`}
                aria-describedby={`${channelPath}-sendOneEmailToAllRecipients-description`}
                variant={scopeVariant}
                checked={Boolean(field.value)}
                onCheckedChange={field.onChange}
              />
            </Field>
          )}
        />
      )}

      {SLACK_CHANNEL_TYPES.includes(channelType) && <SlackMethodSwitch index={index} />}

      {channelType === AlertChannelType.SlackApp && <SlackAppChannelFields index={index} />}

      {channelType === AlertChannelType.Slack && (
        <Field>
          <FieldLabel htmlFor={`${channelPath}-webhookUrl`}>Webhook URL</FieldLabel>
          <FieldContent>
            <ChannelSecretInput
              id={`${channelPath}-webhookUrl`}
              placeholder={
                isExisting && channel?.hasWebhookUrl
                  ? KEEP_PLACEHOLDER
                  : "https://hooks.slack.com/..."
              }
              isError={Boolean(channelErrors?.webhookUrl)}
              registration={register(`${channelPath}.webhookUrl`)}
            />
            <FieldError errors={[channelErrors?.webhookUrl]} />
          </FieldContent>
        </Field>
      )}

      {channelType === AlertChannelType.MicrosoftTeams && (
        <Field>
          <FieldLabel htmlFor={`${channelPath}-webhookUrl`}>Webhook URL</FieldLabel>
          <FieldContent>
            <ChannelSecretInput
              id={`${channelPath}-webhookUrl`}
              placeholder={isExisting && channel?.hasWebhookUrl ? KEEP_PLACEHOLDER : "https://..."}
              isError={Boolean(channelErrors?.webhookUrl)}
              registration={register(`${channelPath}.webhookUrl`)}
            />
            <FieldError errors={[channelErrors?.webhookUrl]} />
          </FieldContent>
        </Field>
      )}

      {channelType === AlertChannelType.Webhook && (
        <>
          <Field>
            <FieldLabel htmlFor={`${channelPath}-url`}>URL</FieldLabel>
            <FieldContent>
              <Input
                id={`${channelPath}-url`}
                placeholder="https://example.com/webhook"
                isError={Boolean(channelErrors?.url)}
                {...register(`${channelPath}.url`)}
              />
              <FieldError errors={[channelErrors?.url]} />
            </FieldContent>
          </Field>
          <WebhookAuthenticationField index={index} />
          <WebhookSigningSecretField index={index} />
          <WebhookHeadersField index={index} />
        </>
      )}

      {channelType === AlertChannelType.PagerDuty && (
        <Field>
          <FieldLabel htmlFor={`${channelPath}-integrationKey`}>Integration key</FieldLabel>
          <FieldContent>
            <ChannelSecretInput
              id={`${channelPath}-integrationKey`}
              placeholder={
                isExisting && channel?.hasIntegrationKey
                  ? KEEP_PLACEHOLDER
                  : "32-character integration key"
              }
              isError={Boolean(channelErrors?.integrationKey)}
              registration={register(`${channelPath}.integrationKey`)}
            />
            <FieldError errors={[channelErrors?.integrationKey]} />
          </FieldContent>
        </Field>
      )}

      {channelType === AlertChannelType.IncidentIo && (
        <>
          <Field>
            <FieldLabel htmlFor={`${channelPath}-url`}>URL</FieldLabel>
            <FieldContent>
              <Input
                id={`${channelPath}-url`}
                placeholder="https://api.incident.io/v2/alert_events/http/..."
                isError={Boolean(channelErrors?.url)}
                {...register(`${channelPath}.url`)}
              />
              <FieldError errors={[channelErrors?.url]} />
            </FieldContent>
          </Field>
          <Field>
            <FieldLabel htmlFor={`${channelPath}-token`}>Token</FieldLabel>
            <FieldContent>
              <ChannelSecretInput
                id={`${channelPath}-token`}
                placeholder={
                  isExisting && channel?.hasToken && !isWebhookUrlChanged(channel ?? {})
                    ? KEEP_PLACEHOLDER
                    : "Alert source token"
                }
                isError={Boolean(channelErrors?.token)}
                registration={register(`${channelPath}.token`)}
              />
              <FieldError errors={[channelErrors?.token]} />
            </FieldContent>
          </Field>
        </>
      )}
    </div>
  );
};
