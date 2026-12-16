import { useEffect } from "react";
import { Controller, useFormContext, useWatch } from "react-hook-form";
import { InfoIcon } from "lucide-react";

import { AppConnectionOptionContent } from "@app/components/app-connections";
import {
  Button,
  Combobox,
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
  Input
} from "@app/components/v3";
import { useProject } from "@app/context";
import {
  DEFAULT_OPENAI_HONEY_TOKEN_PROJECT_NAME,
  OPENAI_HONEY_TOKEN_PROJECT_NAME_MAX_LENGTH,
  OpenAIHoneyTokenProjectMode
} from "@app/helpers/honeyTokens";
import { useListAvailableAppConnections } from "@app/hooks/api/appConnections";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { HoneyTokenType } from "@app/hooks/api/honeyTokens/enums";
import { useListOpenAIHoneyTokenProjects } from "@app/hooks/api/honeyTokens/queries";
import { TOpenAIHoneyTokenProject } from "@app/hooks/api/honeyTokens/types";
import { useOrgConnectionCreation } from "@app/pages/organization/AppConnections/AppConnectionsPage/components/useOrgConnectionCreation";

import { THoneyTokenForm } from "./schemas";

type TOpenAIHoneyTokenForm = THoneyTokenForm & { type: HoneyTokenType.OpenAI };

const UNSELECTED_PROJECT = { newOpenAIProjectName: DEFAULT_OPENAI_HONEY_TOKEN_PROJECT_NAME };

export const OpenAIHoneyTokenConfigurationFields = () => {
  const { control, setValue } = useFormContext<TOpenAIHoneyTokenForm>();
  const [connectionId, projectMode] = useWatch({
    control,
    name: ["connectionId", "openaiProject.openaiProjectMode"]
  });
  const { currentProject } = useProject();

  const { data: availableConnections = [], isPending } = useListAvailableAppConnections(
    AppConnection.OpenAI,
    currentProject.id
  );
  // Honey tokens run on organization connections only: a project connection is refused on create.
  const connections = availableConnections.filter((connection) => !connection.projectId);
  const clearProject = () => setValue("openaiProject", UNSELECTED_PROJECT);
  const connectionCreation = useOrgConnectionCreation(AppConnection.OpenAI, (connection) => {
    setValue("connectionId", connection.id, {
      shouldDirty: true,
      shouldTouch: true,
      shouldValidate: true
    });
    clearProject();
  });

  const { data: projects, isPending: isProjectsPending } = useListOpenAIHoneyTokenProjects({
    projectId: currentProject.id,
    connectionId: connectionId ?? ""
  });

  // A connection with no honey token projects yet can only start a new one.
  useEffect(() => {
    if (!connectionId || !projects || projectMode) return;
    setValue(
      "openaiProject.openaiProjectMode",
      projects.length ? OpenAIHoneyTokenProjectMode.Existing : OpenAIHoneyTokenProjectMode.New
    );
  }, [connectionId, projects, projectMode]);

  const setProjectMode = (mode: OpenAIHoneyTokenProjectMode, newProjectName?: string) =>
    setValue(
      "openaiProject",
      {
        openaiProjectMode: mode,
        newOpenAIProjectName: newProjectName || DEFAULT_OPENAI_HONEY_TOKEN_PROJECT_NAME
      },
      { shouldDirty: true, shouldTouch: true }
    );

  const isNewProject = projectMode === OpenAIHoneyTokenProjectMode.New;

  return (
    <>
      <Controller
        control={control}
        name="connectionId"
        render={({ field: { value, onChange }, fieldState: { error } }) => (
          <Field>
            <FieldLabel htmlFor="honey-token-openai-connection">OpenAI connection</FieldLabel>
            <FieldContent>
              <Combobox
                id="honey-token-openai-connection"
                isClearable={false}
                isLoading={isPending}
                isError={Boolean(error)}
                value={connections.find((connection) => connection.id === value) ?? null}
                onValueChange={(connection) => {
                  onChange(connection.id);
                  if (connection.id !== value) clearProject();
                }}
                options={connections}
                placeholder="Select an OpenAI connection..."
                getOptionLabel={(connection) => connection.name}
                getOptionValue={(connection) => connection.id}
                renderOption={(connection) => <AppConnectionOptionContent data={connection} />}
                creation={connectionCreation}
              />
              <FieldDescription>
                An organization connection with an OpenAI admin API key.
              </FieldDescription>
              {!isPending && !connections.length && !connectionCreation && (
                <p className="flex items-center gap-1.5 text-xs text-warning">
                  <InfoIcon className="size-3.5 shrink-0" />
                  You do not have access to any organization OpenAI Connections. Contact an admin to
                  create one.
                </p>
              )}
              {error && <FieldError>{error.message}</FieldError>}
            </FieldContent>
          </Field>
        )}
      />
      {isNewProject ? (
        <Controller
          control={control}
          name="openaiProject.newOpenAIProjectName"
          render={({ field, fieldState: { error } }) => (
            <Field>
              <FieldLabel htmlFor="honey-token-openai-new-project">New OpenAI project</FieldLabel>
              <FieldContent>
                <Input
                  {...field}
                  value={field.value ?? ""}
                  id="honey-token-openai-new-project"
                  maxLength={OPENAI_HONEY_TOKEN_PROJECT_NAME_MAX_LENGTH}
                  autoComplete="off"
                  isError={Boolean(error)}
                />
                <FieldDescription>
                  Infisical creates this project with the honey token and sets every rate limit in
                  it to 0, so decoy keys can&apos;t run models. OpenAI projects can&apos;t be
                  deleted, only archived.
                </FieldDescription>
                {Boolean(projects?.length) && (
                  <div>
                    <Button
                      variant="link"
                      size="xs"
                      onClick={() => setProjectMode(OpenAIHoneyTokenProjectMode.Existing)}
                    >
                      Use an existing project instead
                    </Button>
                  </div>
                )}
                {error && <FieldError>{error.message}</FieldError>}
              </FieldContent>
            </Field>
          )}
        />
      ) : (
        <Controller
          control={control}
          name="openaiProject.openaiProjectId"
          render={({ field: { value }, fieldState: { error } }) => (
            <Field>
              <FieldLabel htmlFor="honey-token-openai-project">OpenAI project</FieldLabel>
              <FieldContent>
                <Combobox<TOpenAIHoneyTokenProject>
                  id="honey-token-openai-project"
                  isClearable={false}
                  isDisabled={!connectionId}
                  isLoading={Boolean(connectionId) && isProjectsPending}
                  isError={Boolean(error)}
                  value={projects?.find((project) => project.id === value) ?? null}
                  onValueChange={(project) =>
                    setValue(
                      "openaiProject",
                      {
                        openaiProjectMode: OpenAIHoneyTokenProjectMode.Existing,
                        openaiProjectId: project.id
                      },
                      { shouldDirty: true, shouldTouch: true, shouldValidate: true }
                    )
                  }
                  options={projects ?? []}
                  placeholder={
                    connectionId ? "Select an OpenAI project..." : "Select a connection first"
                  }
                  getOptionLabel={(project) => project.name}
                  getOptionValue={(project) => project.id}
                  getOptionKeywords={(project) => [project.id]}
                  renderOption={(project) => (
                    <div className="min-w-0">
                      <p className="truncate">{project.name}</p>
                      <p className="truncate font-mono text-xs text-muted">{project.id}</p>
                    </div>
                  )}
                  creation={
                    connectionId
                      ? {
                          mode: "action",
                          emptyLabel: "Create New OpenAI Project",
                          formatLabel: () => "Create New OpenAI Project",
                          onAction: (query) =>
                            setProjectMode(OpenAIHoneyTokenProjectMode.New, query.trim())
                        }
                      : undefined
                  }
                />
                <FieldDescription>
                  Only projects that honey tokens already use with this connection are listed. To
                  use another, create a new project with this honey token.
                </FieldDescription>
                {error && <FieldError>{error.message}</FieldError>}
              </FieldContent>
            </Field>
          )}
        />
      )}
    </>
  );
};
