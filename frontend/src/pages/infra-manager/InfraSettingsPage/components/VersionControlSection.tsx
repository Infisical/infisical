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
  FieldLabel,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  TagsInput
} from "@app/components/v3";
import { useProject } from "@app/context";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import {
  INFRA_TRIGGER_MODE_DISPLAY,
  infraManagerActions,
  InfraTriggerMode,
  InfraVcsProvider,
  TInfraVcsSettings,
  useInfraBranches,
  useInfraRepositories,
  useInfraWorkspace,
  getInfraWorkingDirectoryError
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
  triggerMode: InfraTriggerMode.Always,
  triggerPaths: [],
  tagPattern: "",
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

type TForm = TInfraVcsSettings & { workingDirectory: string };

type Props = {
  // The connection the GitHub authorization flow just created, selected when the page reopens.
  createdConnection: { id: string; name: string } | null;
};

export const VersionControlSection = ({ createdConnection }: Props) => {
  const { projectId } = useProject();
  const { settings } = useInfraWorkspace(projectId);
  const saved: TForm = {
    ...(settings.vcs ?? EMPTY),
    workingDirectory: settings.workingDirectory
  };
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
  const triggerMode = useWatch({ control, name: "triggerMode" });
  const connectionId = useWatch({ control, name: "connectionId" });
  const connectionName = useWatch({ control, name: "connectionName" });
  const repository = useWatch({ control, name: "repository" });
  const repositories = useInfraRepositories(connectionId);
  const branches = useInfraBranches(connectionId, repository);
  const speculativePlansEnabled = useWatch({ control, name: "speculativePlansEnabled" });

  const onSubmit = async ({ workingDirectory, ...vcs }: TForm) => {
    const data = { ...vcs, workingDirectory: workingDirectory.trim() };
    const isSaved = await runInfraAction(
      infraManagerActions.updateSettings(projectId, {
        vcs,
        workingDirectory: data.workingDirectory
      }),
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
            Connect the repository that holds your configuration so pushes start runs and pull
            requests get a plan.
          </CardDescription>
          {settings.vcs && (
            <CardAction>
              <Button
                type="button"
                variant="outline"
                onClick={async () => {
                  const isDisconnected = await runInfraAction(
                    infraManagerActions.updateSettings(projectId, { vcs: null }),
                    "Repository disconnected",
                    "Couldn't disconnect the repository"
                  );
                  if (isDisconnected)
                    reset({ ...EMPTY, workingDirectory: settings.workingDirectory });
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
                    <FieldLabel>Branch</FieldLabel>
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
              name="workingDirectory"
              rules={{ validate: (value) => getInfraWorkingDirectoryError(value) ?? true }}
              render={({ field, fieldState }) => (
                <Field>
                  <FieldLabel htmlFor="infra-working-directory">
                    Working Directory (optional)
                  </FieldLabel>
                  <FieldContent>
                    <Input
                      {...field}
                      id="infra-working-directory"
                      placeholder="infra/environments/prod"
                      autoComplete="off"
                      spellCheck={false}
                    />
                    <FieldDescription>
                      The folder in your repository that holds this project&apos;s configuration.
                      Leave empty to use the repository root.
                    </FieldDescription>
                    <FieldError>{fieldState.error?.message}</FieldError>
                  </FieldContent>
                </Field>
              )}
            />

            <Controller
              control={control}
              name="triggerMode"
              render={({ field }) => (
                <Field>
                  <FieldLabel htmlFor="infra-vcs-trigger">Start a Run On</FieldLabel>
                  <FieldContent>
                    <Select value={field.value} onValueChange={field.onChange}>
                      <SelectTrigger id="infra-vcs-trigger" className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent position="popper">
                        {Object.values(InfraTriggerMode).map((value) => (
                          <SelectItem
                            key={value}
                            value={value}
                            description={INFRA_TRIGGER_MODE_DISPLAY[value].description}
                          >
                            {INFRA_TRIGGER_MODE_DISPLAY[value].label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </FieldContent>
                </Field>
              )}
            />
            {triggerMode === InfraTriggerMode.Paths && (
              <Controller
                control={control}
                name="triggerPaths"
                rules={{ validate: (paths) => paths.length > 0 || "Add at least one path" }}
                render={({ field, fieldState }) => (
                  <Field>
                    <FieldLabel>Watched Paths</FieldLabel>
                    <FieldContent>
                      <TagsInput
                        value={field.value}
                        onValueChange={field.onChange}
                        placeholder="infra/modules"
                        isError={Boolean(fieldState.error)}
                      />
                      <FieldDescription>
                        Files or directories relative to the repository root. A directory matches
                        everything under it. Press Enter after each one. The working directory is
                        not watched unless you add it.
                      </FieldDescription>
                      <FieldError>{fieldState.error?.message}</FieldError>
                    </FieldContent>
                  </Field>
                )}
              />
            )}

            <Controller
              control={control}
              name="speculativePlansEnabled"
              render={({ field }) => (
                <ToggleRow
                  id="infra-vcs-speculative"
                  label="Speculative Plans on Pull Requests"
                  description="Plan every pull request that targets the branch. These plans can't be applied and don't lock state."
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
