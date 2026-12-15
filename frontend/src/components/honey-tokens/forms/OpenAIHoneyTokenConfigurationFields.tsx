import { useState } from "react";
import { Controller, useFormContext, useWatch } from "react-hook-form";
import { InfoIcon } from "lucide-react";

import { AppConnectionOptionContent } from "@app/components/app-connections";
import { createNotification } from "@app/components/notifications";
import {
  Button,
  Combobox,
  DialogFooter,
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
  Input
} from "@app/components/v3";
import { useProject } from "@app/context";
import { useListAvailableAppConnections } from "@app/hooks/api/appConnections";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { HoneyTokenType } from "@app/hooks/api/honeyTokens/enums";
import { useCreateOpenAIHoneyTokenProject } from "@app/hooks/api/honeyTokens/mutations";
import { useListOpenAIHoneyTokenProjects } from "@app/hooks/api/honeyTokens/queries";
import { TOpenAIHoneyTokenProject } from "@app/hooks/api/honeyTokens/types";
import { useOrgConnectionCreation } from "@app/pages/organization/AppConnections/AppConnectionsPage/components/useOrgConnectionCreation";

import { THoneyTokenForm } from "./schemas";

const DEFAULT_PROJECT_NAME = "Infisical Honey Tokens";

type TOpenAIHoneyTokenForm = THoneyTokenForm & { type: HoneyTokenType.OpenAI };

const CreateOpenAIProjectForm = ({
  isPending,
  onCreate,
  onCancel
}: {
  isPending: boolean;
  onCreate: (name: string) => void;
  onCancel: () => void;
}) => {
  const [name, setName] = useState(DEFAULT_PROJECT_NAME);
  const trimmedName = name.trim();

  return (
    <div className="flex flex-col gap-4">
      <Field>
        <FieldLabel htmlFor="honey-token-openai-project-name">Project name</FieldLabel>
        <FieldContent>
          <Input
            id="honey-token-openai-project-name"
            value={name}
            maxLength={64}
            disabled={isPending}
            autoComplete="off"
            onChange={(event) => setName(event.target.value)}
          />
          <FieldDescription>
            Infisical adds the &quot;Infisical Honey Tokens&quot; prefix to a name without it,
            creates the project with the selected connection, and sets every rate limit in it to 0,
            so decoy keys there can&apos;t run models. OpenAI projects can&apos;t be deleted, only
            archived.
          </FieldDescription>
        </FieldContent>
      </Field>
      <DialogFooter>
        <Button variant="outline" isDisabled={isPending} onClick={onCancel}>
          Cancel
        </Button>
        <Button
          variant="project"
          isPending={isPending}
          isDisabled={isPending || !trimmedName}
          onClick={() => onCreate(trimmedName)}
        >
          Create Project
        </Button>
      </DialogFooter>
    </div>
  );
};

export const OpenAIHoneyTokenConfigurationFields = () => {
  const { control, setValue, getValues } = useFormContext<TOpenAIHoneyTokenForm>();
  const [connectionId, environment] = useWatch({
    control,
    name: ["connectionId", "environment"]
  });
  const { currentProject } = useProject();

  const { data: availableConnections = [], isPending } = useListAvailableAppConnections(
    AppConnection.OpenAI,
    currentProject.id
  );
  // Honey tokens run on organization connections only: a project connection is refused on create.
  const connections = availableConnections.filter((connection) => !connection.projectId);
  const connectionCreation = useOrgConnectionCreation(AppConnection.OpenAI, (connection) => {
    setValue("connectionId", connection.id, {
      shouldDirty: true,
      shouldTouch: true,
      shouldValidate: true
    });
    setValue("openaiProjectId", "");
  });

  const { data: projects = [], isPending: isProjectsPending } = useListOpenAIHoneyTokenProjects({
    projectId: currentProject.id,
    connectionId: connectionId ?? ""
  });
  const createProject = useCreateOpenAIHoneyTokenProject();

  const selectProject = (id: string) =>
    setValue("openaiProjectId", id, {
      shouldDirty: true,
      shouldTouch: true,
      shouldValidate: true
    });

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
                  if (connection.id !== value) setValue("openaiProjectId", "");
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
      <Controller
        control={control}
        name="openaiProjectId"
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
                value={projects.find((project) => project.id === value) ?? null}
                onValueChange={(project) => selectProject(project.id)}
                options={projects}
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
                        mode: "dialog",
                        title: "Create OpenAI Project",
                        description:
                          "A new project used only for honey tokens. It's selected once it is created.",
                        emptyLabel: "Create New OpenAI Project",
                        formatLabel: () => "Create New OpenAI Project",
                        isPending: createProject.isPending,
                        isDisabled: !environment?.slug,
                        renderForm: ({ complete, cancel }) => (
                          <CreateOpenAIProjectForm
                            isPending={createProject.isPending}
                            onCancel={cancel}
                            onCreate={(name) => {
                              createProject
                                .mutateAsync({
                                  projectId: currentProject.id,
                                  environment: environment.slug,
                                  secretPath: getValues("secretPath"),
                                  connectionId,
                                  name
                                })
                                .then(({ project }) => {
                                  selectProject(project.id);
                                  createNotification({
                                    text: `Created OpenAI project "${project.name}"`,
                                    type: "success"
                                  });
                                  complete();
                                })
                                // MutationCache shows why the request failed; the dialog stays open.
                                .catch(() => {});
                            }}
                          />
                        )
                      }
                    : undefined
                }
              />
              <FieldDescription>
                Only projects whose names start with &quot;Infisical Honey Tokens&quot; are listed,
                since a decoy key can read everything in its project.{" "}
                {!environment?.slug && "Select an environment to create a project."}
              </FieldDescription>
              {error && <FieldError>{error.message}</FieldError>}
            </FieldContent>
          </Field>
        )}
      />
    </>
  );
};
