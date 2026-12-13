import { Controller, useForm, useWatch } from "react-hook-form";
import { useQuery } from "@tanstack/react-query";
import { ServerIcon } from "lucide-react";

import { createNotification } from "@app/components/notifications";
import {
  Button,
  Card,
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
  GatewayPicker,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@app/components/v3";
import { useProject } from "@app/context";
import { gatewayPoolsQueryKeys } from "@app/hooks/api/gateway-pools/queries";
import { gatewaysQueryKeys } from "@app/hooks/api/gateways/queries";
import {
  INFRA_ENGINE_DISPLAY,
  InfraEngine,
  infraManagerActions,
  TInfraSettings,
  useInfraWorkspace
} from "@app/hooks/api/infraManager";

import { ToggleRow } from "./SettingRow";

type TForm = Pick<
  TInfraSettings,
  | "engine"
  | "engineVersion"
  | "customImage"
  | "customCommand"
  | "workingDirectory"
  | "autoApply"
  | "autoApplyRunTriggers"
> & { gatewayId: string | null; gatewayPoolId: string | null };

export const ExecutionSection = () => {
  const { projectId } = useProject();
  const { settings } = useInfraWorkspace(projectId);
  const { data: gateways } = useQuery(gatewaysQueryKeys.listAll());
  const { data: pools } = useQuery(gatewayPoolsQueryKeys.list());

  const {
    control,
    handleSubmit,
    setValue,
    reset,
    formState: { isDirty }
  } = useForm<TForm>({
    defaultValues: {
      engine: settings.engine,
      engineVersion: settings.engineVersion,
      customImage: settings.customImage,
      customCommand: settings.customCommand,
      workingDirectory: settings.workingDirectory,
      autoApply: settings.autoApply,
      autoApplyRunTriggers: settings.autoApplyRunTriggers,
      gatewayId: settings.executor?.gatewayId ?? null,
      gatewayPoolId: settings.executor?.gatewayPoolId ?? null
    }
  });
  const engine = useWatch({ control, name: "engine" });
  const gatewayId = useWatch({ control, name: "gatewayId" });
  const gatewayPoolId = useWatch({ control, name: "gatewayPoolId" });
  const autoApply = useWatch({ control, name: "autoApply" });

  const onSubmit = (data: TForm) => {
    const { gatewayId: nextGatewayId, gatewayPoolId: nextPoolId, ...rest } = data;
    let executorName = settings.executor?.name ?? "";
    if (nextPoolId)
      executorName = pools?.find((pool) => pool.id === nextPoolId)?.name ?? executorName;
    else if (nextGatewayId && nextGatewayId !== settings.executor?.gatewayId) {
      executorName =
        gateways?.find((gateway) => gateway.id === nextGatewayId)?.name ?? executorName;
    }
    infraManagerActions.updateSettings(projectId, {
      ...rest,
      executor:
        nextGatewayId || nextPoolId
          ? { gatewayId: nextGatewayId, gatewayPoolId: nextPoolId, name: executorName }
          : null
    });
    reset(data);
    createNotification({ text: "Execution settings saved", type: "success" });
  };

  // The seeded demo gateway is not a real gateway, so the picker can't list it.
  const isSavedExecutorUnlisted =
    Boolean(settings.executor?.gatewayId) &&
    gatewayId === settings.executor?.gatewayId &&
    !gateways?.some((gateway) => gateway.id === gatewayId);

  return (
    <form onSubmit={handleSubmit(onSubmit)}>
      <Card>
        <CardHeader>
          <CardTitle>Execution</CardTitle>
          <CardDescription>
            Which engine plans and applies your configuration, and the gateway it runs on.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <FieldGroup>
            <Field>
              <FieldLabel>Gateway</FieldLabel>
              <FieldContent>
                {isSavedExecutorUnlisted && (
                  <div className="flex items-center gap-2 rounded-md border border-border px-3 py-2 text-sm">
                    <ServerIcon className="size-4 text-muted" />
                    {settings.executor?.name}
                    <span className="text-muted">(current)</span>
                  </div>
                )}
                <GatewayPicker
                  isRequired
                  allowIndividualGateways
                  placeholder={
                    isSavedExecutorUnlisted ? "Switch to another gateway..." : "Select a gateway..."
                  }
                  value={{
                    gatewayId: isSavedExecutorUnlisted ? null : gatewayId,
                    gatewayPoolId
                  }}
                  onChange={(value) => {
                    setValue("gatewayId", value.gatewayId, { shouldDirty: true });
                    setValue("gatewayPoolId", value.gatewayPoolId, { shouldDirty: true });
                  }}
                />
                <FieldDescription>
                  Runs execute on this gateway inside your network, so your cloud accounts and
                  private modules never need to be reachable from Infisical. Pick a gateway pool to
                  spread runs across several gateways.
                </FieldDescription>
              </FieldContent>
            </Field>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <Controller
                control={control}
                name="engine"
                render={({ field }) => (
                  <Field>
                    <FieldLabel htmlFor="infra-engine">Engine</FieldLabel>
                    <Select
                      value={field.value}
                      onValueChange={(value) => {
                        const next = value as InfraEngine;
                        field.onChange(next);
                        setValue("engineVersion", INFRA_ENGINE_DISPLAY[next].versions[0] ?? "", {
                          shouldDirty: true
                        });
                      }}
                    >
                      <SelectTrigger id="infra-engine" className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent position="popper">
                        {Object.values(InfraEngine).map((value) => (
                          <SelectItem
                            key={value}
                            value={value}
                            description={INFRA_ENGINE_DISPLAY[value].description}
                          >
                            {INFRA_ENGINE_DISPLAY[value].label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                )}
              />
              {engine !== InfraEngine.Custom && (
                <Controller
                  control={control}
                  name="engineVersion"
                  render={({ field }) => (
                    <Field>
                      <FieldLabel htmlFor="infra-engine-version">Version</FieldLabel>
                      <Select value={field.value} onValueChange={field.onChange}>
                        <SelectTrigger id="infra-engine-version" className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent position="popper">
                          {INFRA_ENGINE_DISPLAY[engine].versions.map((version, index) => (
                            <SelectItem key={version} value={version}>
                              {version}
                              {index === 0 ? " (latest)" : ""}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </Field>
                  )}
                />
              )}
            </div>

            {engine === InfraEngine.Custom && (
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <Controller
                  control={control}
                  name="customImage"
                  rules={{ required: "Enter a container image" }}
                  render={({ field, fieldState }) => (
                    <Field>
                      <FieldLabel htmlFor="infra-custom-image">Container Image</FieldLabel>
                      <FieldContent>
                        <Input
                          {...field}
                          id="infra-custom-image"
                          placeholder="ghcr.io/acme/terragrunt:0.67.4"
                          autoComplete="off"
                          spellCheck={false}
                          isError={Boolean(fieldState.error)}
                        />
                        <FieldDescription>
                          The gateway pulls this image for every run.
                        </FieldDescription>
                        <FieldError>{fieldState.error?.message}</FieldError>
                      </FieldContent>
                    </Field>
                  )}
                />
                <Controller
                  control={control}
                  name="customCommand"
                  rules={{ required: "Enter the command to run" }}
                  render={({ field, fieldState }) => (
                    <Field>
                      <FieldLabel htmlFor="infra-custom-command">Command</FieldLabel>
                      <FieldContent>
                        <Input
                          {...field}
                          id="infra-custom-command"
                          placeholder="terragrunt"
                          autoComplete="off"
                          spellCheck={false}
                          isError={Boolean(fieldState.error)}
                        />
                        <FieldDescription>
                          Called with the same arguments as Terraform, such as plan and apply.
                        </FieldDescription>
                        <FieldError>{fieldState.error?.message}</FieldError>
                      </FieldContent>
                    </Field>
                  )}
                />
              </div>
            )}

            <Controller
              control={control}
              name="workingDirectory"
              render={({ field }) => (
                <Field>
                  <FieldLabel htmlFor="infra-working-directory">Working Directory</FieldLabel>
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
                  </FieldContent>
                </Field>
              )}
            />

            <Controller
              control={control}
              name="autoApply"
              render={({ field }) => (
                <ToggleRow
                  id="infra-auto-apply"
                  label="Auto-Apply"
                  description="Apply a successful plan without waiting for someone to confirm it. Destroy runs always wait."
                  isChecked={field.value}
                  onChange={field.onChange}
                />
              )}
            />
            {autoApply && (
              <Controller
                control={control}
                name="autoApplyRunTriggers"
                render={({ field }) => (
                  <ToggleRow
                    id="infra-auto-apply-triggers"
                    label="Auto-Apply API Runs"
                    description="Also apply runs started through the API or CLI without confirmation."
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
            Save
          </Button>
        </CardFooter>
      </Card>
    </form>
  );
};
