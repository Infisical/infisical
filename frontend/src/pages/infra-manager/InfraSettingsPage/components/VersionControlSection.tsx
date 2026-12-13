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
  useInfraWorkspace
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
  tagPattern: "v*",
  speculativePlansEnabled: true,
  postPlanComments: true
};

export const VersionControlSection = () => {
  const { projectId } = useProject();
  const { settings } = useInfraWorkspace(projectId);
  const {
    control,
    handleSubmit,
    setValue,
    reset,
    formState: { isDirty }
  } = useForm<TInfraVcsSettings>({ defaultValues: settings.vcs ?? EMPTY });
  const triggerMode = useWatch({ control, name: "triggerMode" });
  const connectionId = useWatch({ control, name: "connectionId" });
  const connectionName = useWatch({ control, name: "connectionName" });
  const speculativePlansEnabled = useWatch({ control, name: "speculativePlansEnabled" });

  const onSubmit = async (data: TInfraVcsSettings) => {
    const isSaved = await runInfraAction(
      infraManagerActions.updateSettings(projectId, { vcs: data }),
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
                        app={AppConnection.GitHub}
                        value={connectionId ? { id: connectionId, name: connectionName } : null}
                        onChange={(connection) => {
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
                rules={{ required: "Enter a repository" }}
                render={({ field, fieldState }) => (
                  <Field>
                    <FieldLabel htmlFor="infra-vcs-repository">Repository</FieldLabel>
                    <FieldContent>
                      <Input
                        {...field}
                        id="infra-vcs-repository"
                        placeholder="acme/infrastructure"
                        autoComplete="off"
                        spellCheck={false}
                        isError={Boolean(fieldState.error)}
                      />
                      <FieldError>{fieldState.error?.message}</FieldError>
                    </FieldContent>
                  </Field>
                )}
              />
              <Controller
                control={control}
                name="branch"
                rules={{ required: "Enter a branch" }}
                render={({ field, fieldState }) => (
                  <Field>
                    <FieldLabel htmlFor="infra-vcs-branch">Branch</FieldLabel>
                    <FieldContent>
                      <Input
                        {...field}
                        id="infra-vcs-branch"
                        placeholder="main"
                        autoComplete="off"
                        spellCheck={false}
                        isError={Boolean(fieldState.error)}
                      />
                      <FieldError>{fieldState.error?.message}</FieldError>
                    </FieldContent>
                  </Field>
                )}
              />
            </div>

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
          <Button type="submit" variant="project" isDisabled={!isDirty}>
            {settings.vcs ? "Save" : "Connect Repository"}
          </Button>
        </CardFooter>
      </Card>
    </form>
  );
};
