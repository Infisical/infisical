import { Controller, useForm, useWatch } from "react-hook-form";

import {
  Badge,
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Combobox,
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel
} from "@app/components/v3";
import { useProject } from "@app/context";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import {
  infraManagerActions,
  InfraVcsProvider,
  TInfraVcsSettings,
  useInfraBranches,
  useInfraRepositories,
  useInfraProject
} from "@app/hooks/api/infraManager";

import { InfraConnectionPicker } from "../../components/InfraConnectionPicker";
import { runInfraAction } from "../../components/runInfraAction";
import { ToggleRow } from "./SettingRow";

const EMPTY: TInfraVcsSettings = {
  provider: InfraVcsProvider.GitHub,
  connectionId: "",
  connectionName: "",
  repository: "",
  branch: "main",
  speculativePlansEnabled: true,
  postPlanComments: true
};

// A saved value stays selectable while the list loads or after the installation lost access to it.
const withSaved = (names: string[] | undefined, saved: string) =>
  [...new Set([...(saved ? [saved] : []), ...(names ?? [])])].map((name) => ({ name }));

const loadErrorText = (error: unknown) =>
  error
    ? "Couldn't load the list from GitHub. Check that the GitHub App is still installed."
    : undefined;

type TForm = TInfraVcsSettings;

type Props = {
  // The connection the GitHub authorization flow just created, selected when the page reopens.
  createdConnection: { id: string; name: string } | null;
};

export const VersionControlSection = ({ createdConnection }: Props) => {
  const { projectId } = useProject();
  const { settings } = useInfraProject(projectId, null);
  const saved: TForm = settings.vcs ?? EMPTY;
  const isPreselected = Boolean(createdConnection && createdConnection.id !== saved.connectionId);
  const {
    control,
    handleSubmit,
    setValue,
    reset,
    formState: { isDirty }
  } = useForm<TForm>({
    defaultValues:
      isPreselected && createdConnection
        ? {
            ...saved,
            connectionId: createdConnection.id,
            connectionName: createdConnection.name,
            repository: "",
            branch: ""
          }
        : saved
  });
  const connectionId = useWatch({ control, name: "connectionId" });
  const connectionName = useWatch({ control, name: "connectionName" });
  const repository = useWatch({ control, name: "repository" });
  const repositories = useInfraRepositories(connectionId);
  const branches = useInfraBranches(connectionId, repository);
  const speculativePlansEnabled = useWatch({ control, name: "speculativePlansEnabled" });

  const onSubmit = async (data: TForm) => {
    const isSaved = await runInfraAction(
      infraManagerActions.updateSettings({ projectId, stackId: null }, { vcs: data }),
      "Version control settings saved",
      "Couldn't save version control settings"
    );
    if (isSaved) reset(data);
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)}>
      <Card>
        <CardHeader>
          <CardTitle>
            Version Control
            <Badge variant={settings.vcs ? "success" : "neutral"}>
              {settings.vcs ? "Connected" : "Not connected"}
            </Badge>
          </CardTitle>
          <CardDescription>
            Connect the repository that holds this project&apos;s configuration so pushes start runs
            and pull requests get a plan. Each stack picks its own folder, and can track another
            branch.
          </CardDescription>
          {settings.vcs && (
            <CardAction>
              <Button
                type="button"
                variant="outline"
                onClick={async () => {
                  const isDisconnected = await runInfraAction(
                    infraManagerActions.updateSettings({ projectId, stackId: null }, { vcs: null }),
                    "Repository disconnected",
                    "Couldn't disconnect the repository"
                  );
                  if (isDisconnected) reset(EMPTY);
                }}
              >
                Disconnect
              </Button>
            </CardAction>
          )}
        </CardHeader>
        <CardContent>
          <FieldGroup>
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <Controller
                control={control}
                name="connectionId"
                rules={{ required: "Select a connection" }}
                render={({ fieldState }) => (
                  <Field>
                    <FieldLabel>GitHub Connection</FieldLabel>
                    <FieldContent>
                      <InfraConnectionPicker
                        app={AppConnection.GitHubIac}
                        value={connectionId ? { id: connectionId, name: connectionName } : null}
                        onChange={(connection) => {
                          if (connection.id !== connectionId) {
                            setValue("repository", "", { shouldDirty: true });
                            setValue("branch", "", { shouldDirty: true });
                          }
                          setValue("connectionId", connection.id, {
                            shouldDirty: true,
                            shouldValidate: true
                          });
                          setValue("connectionName", connection.name, { shouldDirty: true });
                        }}
                        isError={Boolean(fieldState.error)}
                      />
                      <FieldError>{fieldState.error?.message}</FieldError>
                    </FieldContent>
                  </Field>
                )}
              />
              <Controller
                control={control}
                name="repository"
                rules={{ required: "Select a repository" }}
                render={({ field, fieldState }) => (
                  <Field>
                    <FieldLabel>Repository</FieldLabel>
                    <FieldContent>
                      <Combobox
                        value={field.value ? { name: field.value } : null}
                        isClearable={false}
                        isDisabled={!connectionId}
                        onValueChange={(option) => {
                          if (option.name === field.value) return;
                          field.onChange(option.name);
                          setValue("branch", "", { shouldDirty: true });
                        }}
                        options={withSaved(repositories.data, field.value)}
                        isLoading={repositories.isPending}
                        isError={Boolean(fieldState.error)}
                        placeholder={
                          connectionId ? "Select a repository..." : "Select a connection first"
                        }
                        getOptionLabel={(option) => option.name}
                        getOptionValue={(option) => option.name}
                        modal
                      />
                      <FieldDescription>
                        The repositories the GitHub App installation can access.
                      </FieldDescription>
                      <FieldError>
                        {fieldState.error?.message ?? loadErrorText(repositories.error)}
                      </FieldError>
                    </FieldContent>
                  </Field>
                )}
              />
              <Controller
                control={control}
                name="branch"
                rules={{ required: "Select a branch" }}
                render={({ field, fieldState }) => (
                  <Field>
                    <FieldLabel>Default Branch</FieldLabel>
                    <FieldContent>
                      <Combobox
                        value={field.value ? { name: field.value } : null}
                        isClearable={false}
                        isDisabled={!repository}
                        onValueChange={(option) => field.onChange(option.name)}
                        options={withSaved(branches.data, field.value)}
                        isLoading={branches.isPending}
                        isError={Boolean(fieldState.error)}
                        placeholder={
                          repository ? "Select a branch..." : "Select a repository first"
                        }
                        getOptionLabel={(option) => option.name}
                        getOptionValue={(option) => option.name}
                        modal
                      />
                      <FieldError>
                        {fieldState.error?.message ?? loadErrorText(branches.error)}
                      </FieldError>
                    </FieldContent>
                  </Field>
                )}
              />
            </div>

            <Controller
              control={control}
              name="speculativePlansEnabled"
              render={({ field }) => (
                <ToggleRow
                  id="infra-vcs-speculative"
                  label="Speculative Plans on Pull Requests"
                  description="Plan every pull request that targets a stack's branch. These plans can't be applied and don't lock state."
                  isChecked={field.value}
                  onChange={field.onChange}
                />
              )}
            />
            {speculativePlansEnabled && (
              <Controller
                control={control}
                name="postPlanComments"
                render={({ field }) => (
                  <ToggleRow
                    id="infra-vcs-comments"
                    label="Comment the Plan on the Pull Request"
                    description="Post a summary of what would change, with a link to the full plan."
                    isChecked={field.value}
                    onChange={field.onChange}
                  />
                )}
              />
            )}
          </FieldGroup>
        </CardContent>
        <CardFooter className="justify-end">
          <Button type="submit" variant="project" isDisabled={!isDirty && !isPreselected}>
            {settings.vcs ? "Save" : "Connect Repository"}
          </Button>
        </CardFooter>
      </Card>
    </form>
  );
};
