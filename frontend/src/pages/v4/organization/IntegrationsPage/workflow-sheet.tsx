import { useId, useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import { Alert } from "@infisical/cipher/ui/alert";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { Button } from "@infisical/cipher/ui/button";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Stack } from "@infisical/cipher/ui/layout";
import { DataList } from "@infisical/cipher/ui/list";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle
} from "@infisical/cipher/ui/sheet";
import { Switch } from "@infisical/cipher/ui/switch";
import { Textarea } from "@infisical/cipher/ui/textarea";
import { z } from "zod";

import {
  SlackIntegration,
  SlackSlashCommandReadiness,
  WorkflowIntegrationPlatform
} from "@app/hooks/api/workflowIntegrations/types";
import { slugSchema } from "@app/lib/schemas/slugSchema";

import { useOrgId } from "../../access/permissions";
import { failed, saved } from "../../access/toast";
import { FormSkeleton, RESTRICTED } from "../../access/ui";
import { ProviderLabel } from "../../components/provider-label";
import { useV4Adapter, useV4Mode } from "../../data/adapters";
import { PLATFORM_ICONS, PLATFORM_NAMES } from "./workflow-platforms";

const TEAMS_DOCS =
  "https://infisical.com/docs/documentation/platform/workflow-integrations/microsoft-teams-integration";

export type WorkflowSheetState =
  | { mode: "add"; platform: WorkflowIntegrationPlatform }
  | { mode: "edit"; platform: WorkflowIntegrationPlatform; id: string };

type Draft = {
  slug: string;
  description: string;
  tenantId: string;
  slashCommandsEnabled: boolean;
};

const aliasSchema = slugSchema({ min: 1, field: "Alias" });
const tenantSchema = z
  .string()
  .trim()
  .min(1, { message: "Tenant ID is required" })
  .uuid("Tenant ID must be a valid UUID");

const draftSchema = (needsTenant: boolean) =>
  z.object({
    slug: aliasSchema,
    description: z.string(),
    tenantId: needsTenant ? tenantSchema : z.string(),
    slashCommandsEnabled: z.boolean()
  });

const hex = (bytes: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");

const redirectToMicrosoft = ({
  clientId,
  tenantId,
  slug,
  description
}: {
  clientId: string;
  tenantId: string;
  slug: string;
  description: string;
}) => {
  const csrfToken = hex(32);
  localStorage.setItem("latestCSRFToken", csrfToken);
  const redirectUri = `${window.location.origin}/organization/settings/oauth/callback`;
  const url = new URL(`https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/authorize`);
  url.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    response_mode: "query",
    scope: "https://graph.microsoft.com/.default",
    state: JSON.stringify({ redirectUri, tenantId, slug, description, csrfToken, clientId }),
    prompt: "consent",
    admin_consent: "true"
  }).toString();
  window.location.assign(url.toString());
};

const useConnect = (platform: WorkflowIntegrationPlatform, onClose: () => void) => {
  const orgId = useOrgId();
  const mode = useV4Mode();
  const integrations = useV4Adapter("integrations");
  const createTeams = integrations.useCreateMicrosoftTeamsIntegration();
  const clientId = integrations.useMicrosoftTeamsClientId();
  const isTeams = platform === WorkflowIntegrationPlatform.MICROSOFT_TEAMS;
  const connect = async ({
    slug,
    description,
    tenantId
  }: Pick<Draft, "slug" | "description" | "tenantId">) => {
    if (!isTeams) {
      const url = await integrations.fetchSlackInstallUrl({ slug, description });
      if (url) {
        window.location.assign(url);
        return;
      }
      saved(`Slack integration ${slug} connected`);
      onClose();
      return;
    }
    if (mode === "demo") {
      await createTeams.mutateAsync({
        code: "demo-not-a-real-code",
        tenantId,
        slug,
        description,
        redirectUri: window.location.href,
        orgId
      });
      saved(`Microsoft Teams integration ${slug} connected`);
      onClose();
      return;
    }
    if (clientId.data?.clientId)
      redirectToMicrosoft({ clientId: clientId.data.clientId, tenantId, slug, description });
  };
  return { connect, teamsUnconfigured: isTeams && !clientId.isPending && !clientId.data?.clientId };
};

const blockedReason = ({
  isAdd,
  canEdit,
  dirty,
  teamsUnconfigured
}: {
  isAdd: boolean;
  canEdit: boolean;
  dirty: boolean;
  teamsUnconfigured: boolean;
}) => {
  if (!isAdd && !canEdit) return RESTRICTED;
  if (!isAdd && !dirty) return "No changes to save";
  if (teamsUnconfigured) return "Microsoft Teams isn't configured on this instance";
  return undefined;
};

const SlashCommandsReadinessAlert = ({
  id,
  slack,
  disabledReason
}: {
  id: string;
  slack: SlackIntegration;
  disabledReason?: string;
}) => {
  const integrations = useV4Adapter("integrations");
  const [reconnecting, setReconnecting] = useState(false);
  if (slack.slashCommandsReadiness === SlackSlashCommandReadiness.InstanceNotConfigured)
    return (
      <Alert tone="warn" title="Slash commands aren't set up on this instance">
        An instance admin has to add the /infisical command to the Slack app under Server Console
        &gt; Integrations &gt; Slack.
      </Alert>
    );
  if (slack.slashCommandsReadiness !== SlackSlashCommandReadiness.NeedsReconnect) return null;
  const reconnect = async () => {
    setReconnecting(true);
    try {
      const url = await integrations.fetchSlackReinstallUrl({
        id,
        returnTo: `${window.location.pathname}${window.location.search}`
      });
      if (url) window.location.assign(url);
      else setReconnecting(false);
    } catch (error) {
      setReconnecting(false);
      failed("Couldn't start reconnecting Slack", error);
    }
  };
  return (
    <Alert
      tone="warn"
      title="Reconnect Slack to use slash commands"
      actions={
        <Button
          size="sm"
          variant="outline"
          loading={reconnecting}
          disabledReason={disabledReason}
          onClick={reconnect}
        >
          Reconnect
        </Button>
      }
    >
      Slack needs a new permission. Existing alerts keep working.
    </Alert>
  );
};

const WorkflowForm = ({
  state,
  initial,
  connected,
  slack,
  canEdit,
  canReinstall = false,
  onClose
}: {
  state: WorkflowSheetState;
  initial: Draft;
  connected?: readonly [string, string];
  slack?: SlackIntegration;
  canEdit: boolean;
  canReinstall?: boolean;
  onClose: () => void;
}) => {
  const orgId = useOrgId();
  const integrations = useV4Adapter("integrations");
  const updateSlack = integrations.useUpdateSlackIntegration();
  const updateTeams = integrations.useUpdateMicrosoftTeamsIntegration();
  const isTeams = state.platform === WorkflowIntegrationPlatform.MICROSOFT_TEAMS;
  const isAdd = state.mode === "add";
  const formId = useId();
  const {
    control,
    handleSubmit,
    formState: { isDirty, isSubmitting }
  } = useForm<Draft>({
    resolver: zodResolver(draftSchema(isTeams && isAdd)),
    defaultValues: initial
  });
  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty,
    onDiscard: onClose
  });
  const name = PLATFORM_NAMES[state.platform];
  const { connect, teamsUnconfigured: unconfigured } = useConnect(state.platform, onClose);
  const teamsUnconfigured = isAdd && unconfigured;

  const submit = handleSubmit(async (draft) => {
    const slug = draft.slug.trim();
    const { description } = draft;
    try {
      if (state.mode === "add") {
        await connect({ slug, description, tenantId: draft.tenantId.trim() });
        return;
      }
      if (isTeams)
        await updateTeams.mutateAsync({
          id: state.id,
          orgId,
          slug,
          description
        });
      else
        await updateSlack.mutateAsync({
          id: state.id,
          orgId,
          slug,
          description,
          slashCommandsEnabled:
            draft.slashCommandsEnabled === initial.slashCommandsEnabled
              ? undefined
              : draft.slashCommandsEnabled
        });
      saved(`${name} integration ${slug} updated`);
      onClose();
    } catch (error) {
      failed(isAdd ? `Failed to connect ${name}` : `Failed to update ${name} integration`, error);
    }
  });

  const blocked = blockedReason({ isAdd, canEdit, dirty: isDirty, teamsUnconfigured });
  let reconnectBlockedReason: string | undefined;
  if (!canReinstall) reconnectBlockedReason = RESTRICTED;
  else if (isDirty) reconnectBlockedReason = "Save or discard your changes first";

  return (
    <>
      <Sheet open onOpenChange={(next) => !next && requestDiscard()}>
        <SheetContent pending={isSubmitting}>
          <SheetHeader>
            <SheetTitle
              badges={
                isTeams &&
                isAdd && (
                  <DocumentationLink href={TEAMS_DOCS} subject="Microsoft Teams integration" />
                )
              }
            >
              <ProviderLabel provider={{ name, image: PLATFORM_ICONS[state.platform] }}>
                {isAdd ? `Connect ${name}` : `Edit ${name} integration`}
              </ProviderLabel>
            </SheetTitle>
            {isTeams && isAdd && (
              <SheetDescription>
                Install the Infisical bot in your Microsoft Teams tenant before you connect it.
              </SheetDescription>
            )}
          </SheetHeader>
          <SheetBody>
            <form id={formId} noValidate autoComplete="off" onSubmit={submit}>
              <Stack gap={16}>
                {teamsUnconfigured && (
                  <Alert tone="warn" title="Microsoft Teams isn't configured">
                    The Microsoft Teams client ID isn&apos;t set on this instance. Ask your instance
                    admin to configure it.
                  </Alert>
                )}
                <Controller
                  control={control}
                  name="slug"
                  render={({ field, fieldState: { error } }) => (
                    <Field label="Alias" error={error?.message}>
                      <Input {...field} invalid={Boolean(error)} autoComplete="off" />
                    </Field>
                  )}
                />
                {isTeams && isAdd && (
                  <Controller
                    control={control}
                    name="tenantId"
                    render={({ field, fieldState: { error } }) => (
                      <Field label="Tenant ID" error={error?.message}>
                        <Input {...field} mono invalid={Boolean(error)} autoComplete="off" />
                      </Field>
                    )}
                  />
                )}
                <Controller
                  control={control}
                  name="description"
                  render={({ field }) => (
                    <Field label="Description" optional>
                      <Textarea {...field} rows={2} />
                    </Field>
                  )}
                />
                {connected && <DataList variant="props" items={[connected]} />}
                {slack && state.mode === "edit" && (
                  <>
                    <Controller
                      control={control}
                      name="slashCommandsEnabled"
                      render={({ field }) => (
                        <Switch
                          layout="row"
                          label="Slash commands"
                          description="Members can request PAM account access with /infisical pam in this workspace."
                          checked={field.value}
                          onCheckedChange={field.onChange}
                          disabledReason={
                            slack.slashCommandsReadiness === SlackSlashCommandReadiness.Ready ||
                            slack.slashCommandsEnabled
                              ? undefined
                              : "Slash commands aren't available for this integration yet"
                          }
                        />
                      )}
                    />
                    <SlashCommandsReadinessAlert
                      id={state.id}
                      slack={slack}
                      disabledReason={reconnectBlockedReason}
                    />
                  </>
                )}
              </Stack>
            </form>
          </SheetBody>
          <SheetFooter>
            <Button
              variant="ghost"
              onClick={requestDiscard}
              disabledReason={
                isSubmitting ? `Wait for the ${isAdd ? "connection" : "save"} to finish` : undefined
              }
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              type="submit"
              form={formId}
              loading={isSubmitting}
              disabledReason={blocked}
            >
              {isAdd ? `Connect ${name}` : "Save changes"}
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
      <DiscardChangesAlertDialog
        {...discardDialogProps}
        description={
          isAdd
            ? `This ${name} integration won't be connected.`
            : `Your changes to this ${name} integration will be lost.`
        }
      />
    </>
  );
};

const EditLoader = ({
  state,
  canEdit,
  canReinstall,
  onClose
}: {
  state: Extract<WorkflowSheetState, { mode: "edit" }>;
  canEdit: boolean;
  canReinstall: boolean;
  onClose: () => void;
}) => {
  const integrations = useV4Adapter("integrations");
  const isTeams = state.platform === WorkflowIntegrationPlatform.MICROSOFT_TEAMS;
  const slack = integrations.useSlackIntegration(isTeams ? undefined : state.id);
  const teams = integrations.useMicrosoftTeamsIntegration(isTeams ? state.id : undefined);
  const query = isTeams ? teams : slack;
  if (!query.data)
    return (
      <Sheet open onOpenChange={(next) => !next && onClose()}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>
              <ProviderLabel
                provider={{
                  name: PLATFORM_NAMES[state.platform],
                  image: PLATFORM_ICONS[state.platform]
                }}
              >
                Edit {PLATFORM_NAMES[state.platform]} integration
              </ProviderLabel>
            </SheetTitle>
          </SheetHeader>
          <SheetBody>
            {query.error ? (
              <Alert tone="bad" title="Couldn't load this integration" />
            ) : (
              <FormSkeleton label="Loading integration" fields={3} />
            )}
          </SheetBody>
        </SheetContent>
      </Sheet>
    );
  const connected =
    isTeams && teams.data
      ? (["Connected tenant", teams.data.tenantId] as const)
      : (["Connected workspace", slack.data?.teamName ?? ""] as const);
  return (
    <WorkflowForm
      state={state}
      initial={{
        slug: query.data.slug,
        description: query.data.description ?? "",
        tenantId: "",
        slashCommandsEnabled: slack.data?.slashCommandsEnabled ?? false
      }}
      connected={connected}
      slack={isTeams ? undefined : slack.data}
      canEdit={canEdit}
      canReinstall={canReinstall}
      onClose={onClose}
    />
  );
};

export const WorkflowSheet = ({
  state,
  canEdit,
  canReinstall,
  onClose
}: {
  state?: WorkflowSheetState;
  canEdit: boolean;
  canReinstall: boolean;
  onClose: () => void;
}) => {
  if (!state) return null;
  if (state.mode === "edit")
    return (
      <EditLoader
        key={state.id}
        state={state}
        canEdit={canEdit}
        canReinstall={canReinstall}
        onClose={onClose}
      />
    );
  return (
    <WorkflowForm
      key={state.platform}
      state={state}
      initial={{
        slug: "",
        description: "",
        tenantId: "",
        slashCommandsEnabled: false
      }}
      canEdit={canEdit}
      onClose={onClose}
    />
  );
};
