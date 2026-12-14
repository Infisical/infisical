import { useState } from "react";
import { Controller, useFormContext, useWatch } from "react-hook-form";
import { AlertTriangle, InfoIcon } from "lucide-react";

import { AppConnectionOptionContent } from "@app/components/app-connections";
import { createNotification } from "@app/components/notifications";
import {
  Alert,
  AlertDescription,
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
import {
  TOpenAIProject,
  useListOpenAIConnectionProjects
} from "@app/hooks/api/appConnections/openai";
import { HoneyTokenType } from "@app/hooks/api/honeyTokens/enums";
import { useCreateOpenAIHoneyTokenProject } from "@app/hooks/api/honeyTokens/mutations";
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
            Infisical creates this project with the selected connection and sets every rate limit in
            it to 0, so decoy keys there can&apos;t run models. OpenAI projects can&apos;t be
            deleted, only archived.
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
  const [connectionId, openaiProjectId, environment] = useWatch({
    control,
    name: ["connectionId", "openaiProjectId", "environment"]
  });
  const { currentProject } = useProject();
  // Projects created here hold no other keys and are being locked down already, so they need no warning. They
  // are kept here too because OpenAI's project list takes a few seconds to include a new project.
  const [createdProjects, setCreatedProjects] = useState<
    (TOpenAIProject & { connectionId: string })[]
  >([]);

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
  });

  const { data: listedProjects = [], isPending: isProjectsPending } =
    useListOpenAIConnectionProjects(connectionId ?? "", { enabled: Boolean(connectionId) });
  const createProject = useCreateOpenAIHoneyTokenProject();
  const projects = [
    ...listedProjects,
    ...createdProjects
      .filter((created) => created.connectionId === connectionId)
      .filter((created) => !listedProjects.some(({ id }) => id === created.id))
      .map(({ id, name }) => ({ id, name }))
  ];

  const selectProject = (id: string) =>
    setValue("openaiProjectId", id, {
      shouldDirty: true,
      shouldTouch: true,
      shouldValidate: true
    });

  const isCreatedProjectSelected = createdProjects.some(({ id }) => id === openaiProjectId);
  const isExistingProjectSelected = Boolean(openaiProjectId) && !isCreatedProjectSelected;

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
              <Combobox<TOpenAIProject>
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
                                  setCreatedProjects((current) => [
                                    ...current,
                                    { ...project, connectionId }
                                  ]);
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
              {!isCreatedProjectSelected && (
                <FieldDescription>
                  Pick a project nothing else uses, or create a new one.{" "}
                  {!environment?.slug && "Select an environment to create a project."}
                </FieldDescription>
              )}
              {error && <FieldError>{error.message}</FieldError>}
            </FieldContent>
          </Field>
        )}
      />
      {isExistingProjectSelected && (
        <Alert variant="warning">
          <AlertTriangle />
          <AlertDescription>
            Infisical sets every rate limit in this project to 0, so any app using a key from it
            stops working. Honey token creation is refused if the project holds API keys Infisical
            didn&apos;t create.
          </AlertDescription>
        </Alert>
      )}
    </>
  );
};
