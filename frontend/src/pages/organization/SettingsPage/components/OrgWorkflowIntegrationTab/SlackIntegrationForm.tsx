import { useEffect } from "react";
import { Controller, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import axios from "axios";
import { ChevronLeft, TriangleAlert } from "lucide-react";
import { z } from "zod";

import { createNotification } from "@app/components/notifications";
import { OrgPermissionCan } from "@app/components/permissions";
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
  Button,
  DialogClose,
  DialogFooter,
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
  FieldTitle,
  Input,
  Toggle
} from "@app/components/v3";
import { OrgPermissionActions, OrgPermissionSubjects, useOrganization } from "@app/context";
import { useScopeVariant, useToggle } from "@app/hooks";
import {
  fetchSlackInstallUrl,
  fetchSlackReinstallUrl,
  useGetSlackIntegrationById,
  useUpdateSlackIntegration
} from "@app/hooks/api";
import { SlackSlashCommandReadiness } from "@app/hooks/api/workflowIntegrations/types";
import { slugSchema } from "@app/lib/schemas";

type Props = {
  id?: string;
  onClose: () => void;
  onBack?: () => void;
};

const slackFormSchema = z.object({
  slug: slugSchema({ min: 1, field: "Alias" }),
  description: z.string().optional(),
  slashCommandsEnabled: z.boolean().optional()
});

type TSlackFormData = z.infer<typeof slackFormSchema>;

export const SlackIntegrationForm = ({ id, onClose, onBack }: Props) => {
  const scopeVariant = useScopeVariant();
  const {
    control,
    handleSubmit,
    reset,
    formState: { isSubmitting, isDirty }
  } = useForm<TSlackFormData>({
    resolver: zodResolver(slackFormSchema)
  });

  const [isConnectLoading, setIsConnectLoading] = useToggle(false);
  const { currentOrg } = useOrganization();
  const { data: slackIntegration } = useGetSlackIntegrationById(id);
  const { mutateAsync: updateSlackIntegration } = useUpdateSlackIntegration();

  useEffect(() => {
    if (slackIntegration) {
      reset({
        slug: slackIntegration.slug,
        description: slackIntegration.description ?? "",
        slashCommandsEnabled: slackIntegration.slashCommandsEnabled
      });
    }
  }, [slackIntegration]);

  const reconnect = async () => {
    if (!id) return;
    setIsConnectLoading.on();
    try {
      window.location.assign(
        await fetchSlackReinstallUrl({
          id,
          returnTo: `${window.location.pathname}${window.location.search}`
        })
      );
    } catch {
      setIsConnectLoading.off();
      createNotification({
        type: "error",
        text: "Couldn't start reconnecting Slack"
      });
    }
  };

  const readiness = slackIntegration?.slashCommandsReadiness;
  const canUseSlashCommands =
    readiness === SlackSlashCommandReadiness.Ready || slackIntegration?.slashCommandsEnabled;

  const triggerSlackInstall = async (slug: string, description?: string) => {
    setIsConnectLoading.on();
    try {
      const slackInstallUrl = await fetchSlackInstallUrl({
        slug,
        description
      });
      if (slackInstallUrl) {
        window.location.assign(slackInstallUrl);
      }
    } catch (err) {
      if (axios.isAxiosError(err)) {
        createNotification({
          text: (err.response?.data as { message: string })?.message,
          type: "error"
        });
      }
    } finally {
      setIsConnectLoading.off();
    }
  };

  const handleSlackFormSubmit = async ({
    slug,
    description,
    slashCommandsEnabled
  }: TSlackFormData) => {
    if (id && slackIntegration) {
      if (!currentOrg) {
        return;
      }

      await updateSlackIntegration({
        id,
        orgId: currentOrg?.id,
        slug,
        description,
        slashCommandsEnabled:
          slashCommandsEnabled === slackIntegration.slashCommandsEnabled
            ? undefined
            : slashCommandsEnabled
      });

      onClose();
      createNotification({
        text: "Updated Slack integration",
        type: "success"
      });
    } else {
      await triggerSlackInstall(slug, description);
    }
  };

  return (
    <form
      onSubmit={handleSubmit(handleSlackFormSubmit)}
      className="flex flex-col gap-4"
      autoComplete="off"
    >
      <Controller
        control={control}
        name="slug"
        render={({ field, fieldState: { error } }) => (
          <Field>
            <FieldLabel htmlFor="slack-integration-alias">
              Alias <span className="text-danger">*</span>
            </FieldLabel>
            <Input id="slack-integration-alias" isError={Boolean(error)} {...field} />
            <FieldError>{error?.message}</FieldError>
          </Field>
        )}
      />
      <Controller
        control={control}
        name="description"
        render={({ field, fieldState: { error } }) => (
          <Field>
            <FieldLabel htmlFor="slack-integration-description">Description</FieldLabel>
            <Input id="slack-integration-description" isError={Boolean(error)} {...field} />
            <FieldError>{error?.message}</FieldError>
          </Field>
        )}
      />
      {slackIntegration && (
        <Field>
          <FieldLabel htmlFor="slack-integration-workspace">Connected Slack workspace</FieldLabel>
          <Input id="slack-integration-workspace" value={slackIntegration?.teamName} readOnly />
        </Field>
      )}
      {slackIntegration && (
        <Controller
          control={control}
          name="slashCommandsEnabled"
          render={({ field }) => (
            <Field orientation="horizontal">
              <FieldContent>
                <FieldTitle>Slash Commands</FieldTitle>
                <FieldDescription>
                  Members can request PAM account access with /infisical pam in this workspace.
                </FieldDescription>
              </FieldContent>
              <Toggle
                id="slack-integration-slash-commands"
                variant={scopeVariant}
                checked={Boolean(field.value)}
                onCheckedChange={field.onChange}
                disabled={!canUseSlashCommands}
                aria-label="Slash commands"
              />
            </Field>
          )}
        />
      )}
      {slackIntegration && readiness === SlackSlashCommandReadiness.NeedsReconnect && (
        <Alert variant="warning">
          <TriangleAlert />
          <AlertTitle>Reconnect Slack to use slash commands</AlertTitle>
          <AlertDescription>
            <span>Slack needs a new permission. Existing alerts keep working.</span>
            <AlertAction>
              <OrgPermissionCan I={OrgPermissionActions.Create} an={OrgPermissionSubjects.Settings}>
                {(isAllowed) => (
                  <Button
                    type="button"
                    variant="warning"
                    size="sm"
                    isPending={isConnectLoading}
                    isDisabled={isDirty || !isAllowed}
                    onClick={reconnect}
                  >
                    Reconnect
                  </Button>
                )}
              </OrgPermissionCan>
            </AlertAction>
          </AlertDescription>
        </Alert>
      )}
      {slackIntegration && readiness === SlackSlashCommandReadiness.InstanceNotConfigured && (
        <Alert variant="warning">
          <TriangleAlert />
          <AlertTitle>Slash commands aren&apos;t set up on this instance</AlertTitle>
          <AlertDescription>
            An instance admin has to add the /infisical command to the Slack app under Server
            Console &gt; Integrations &gt; Slack.
          </AlertDescription>
        </Alert>
      )}
      <DialogFooter>
        {onBack && (
          <Button type="button" variant="ghost" className="mr-auto" onClick={onBack}>
            <ChevronLeft />
            Back
          </Button>
        )}
        <DialogClose asChild>
          <Button type="button" variant="ghost">
            Cancel
          </Button>
        </DialogClose>
        <Button
          type="submit"
          variant={scopeVariant}
          isPending={isSubmitting || isConnectLoading}
          isDisabled={!isDirty || isConnectLoading || isSubmitting}
        >
          {slackIntegration ? "Save" : "Connect Slack"}
        </Button>
      </DialogFooter>
    </form>
  );
};
