import { Controller, useForm, useWatch } from "react-hook-form";

import {
  Button,
  Card,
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
import {
  getInfraWorkingDirectoryError,
  INFRA_STACK_COPY,
  INFRA_TRIGGER_MODE_DISPLAY,
  infraManagerActions,
  InfraTriggerMode,
  TInfraSettings,
  useInfraBranches,
  useInfraProject
} from "@app/hooks/api/infraManager";

import { runInfraAction } from "../../components/runInfraAction";
import { useInfraStackRef } from "../../components/useInfraScope";

type TForm = Pick<TInfraSettings, "workingDirectory" | "branch" | "triggerMode" | "triggerPaths">;

export const StackSourceSection = () => {
  const ref = useInfraStackRef();
  const { settings } = useInfraProject(ref.projectId, ref.stackId);
  const { vcs } = settings;
  const branches = useInfraBranches(vcs?.connectionId ?? "", vcs?.repository ?? "");
  const {
    control,
    handleSubmit,
    reset,
    formState: { isDirty }
  } = useForm<TForm>({
    defaultValues: {
      workingDirectory: settings.workingDirectory,
      branch: settings.branch,
      triggerMode: settings.triggerMode,
      triggerPaths: settings.triggerPaths
    }
  });
  const triggerMode = useWatch({ control, name: "triggerMode" });

  const onSubmit = async (form: TForm) => {
    const data = { ...form, workingDirectory: form.workingDirectory.trim() };
    const isSaved = await runInfraAction(
      infraManagerActions.updateSettings(ref, data),
      "Source settings saved",
      "Couldn't save source settings"
    );
    if (isSaved) reset(data);
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)}>
      <Card>
        <CardHeader>
          <CardTitle>Source</CardTitle>
          <CardDescription>
            {vcs
              ? `Where this stack's configuration lives in ${vcs.repository}, and which pushes start a run.`
              : "Where this stack's configuration lives once the project has a repository connected."}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <FieldGroup>
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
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
                        The folder in the repository that holds this stack&apos;s configuration.
                        Leave empty to use the repository root.
                      </FieldDescription>
                      <FieldError>{fieldState.error?.message}</FieldError>
                    </FieldContent>
                  </Field>
                )}
              />
              <Controller
                control={control}
                name="branch"
                render={({ field }) => (
                  <Field>
                    <FieldLabel>Branch (optional)</FieldLabel>
                    <FieldContent>
                      <Combobox
                        value={field.value ? { name: field.value } : null}
                        isDisabled={!vcs}
                        onValueChange={(option) => field.onChange(option?.name ?? "")}
                        options={[
                          ...new Set([
                            ...(field.value ? [field.value] : []),
                            ...(branches.data ?? [])
                          ])
                        ].map((name) => ({ name }))}
                        isLoading={Boolean(vcs) && branches.isPending}
                        placeholder={vcs?.branch ?? "Connect a repository first"}
                        getOptionLabel={(option) => option.name}
                        getOptionValue={(option) => option.name}
                        modal
                      />
                      <FieldDescription>
                        {INFRA_STACK_COPY.branchHint(vcs?.branch ?? "")}
                      </FieldDescription>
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
          </FieldGroup>
        </CardContent>
        <CardFooter className="justify-end">
          <Button type="submit" variant="project" isDisabled={!isDirty}>
            Save
          </Button>
        </CardFooter>
      </Card>
    </form>
  );
};
