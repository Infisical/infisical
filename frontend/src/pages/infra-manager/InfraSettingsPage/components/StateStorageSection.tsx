import { Controller, useForm, useWatch } from "react-hook-form";
import { CloudIcon } from "lucide-react";

import { createNotification } from "@app/components/notifications";
import { AwsRegionSelect } from "@app/components/secret-syncs/forms/SecretSyncDestinationFields/shared";
import {
  Alert,
  AlertDescription,
  AlertTitle,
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
  Input,
  ProviderIcon,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@app/components/v3";
import { useProject } from "@app/context";
import { APP_CONNECTION_MAP } from "@app/helpers/appConnections";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import {
  infraManagerActions,
  InfraStateBackendType,
  TInfraStateBackend,
  useInfraWorkspace
} from "@app/hooks/api/infraManager";

import { InfraConnectionPicker } from "../../components/InfraConnectionPicker";

const AWS_CONNECTION = APP_CONNECTION_MAP[AppConnection.AWS];

export const StateStorageSection = () => {
  const { projectId } = useProject();
  const { settings, stateVersions } = useInfraWorkspace(projectId);
  const {
    control,
    handleSubmit,
    setValue,
    reset,
    formState: { isDirty }
  } = useForm<TInfraStateBackend>({ defaultValues: settings.stateBackend });
  const type = useWatch({ control, name: "type" });
  const connectionId = useWatch({ control, name: "connectionId" });
  const connectionName = useWatch({ control, name: "connectionName" });
  const isS3 = type === InfraStateBackendType.S3;
  const isSwitching = type !== settings.stateBackend.type && stateVersions.length > 0;

  const onSubmit = (data: TInfraStateBackend) => {
    const next = { ...data, retainVersions: Number(data.retainVersions) };
    infraManagerActions.updateSettings(projectId, { stateBackend: next });
    reset(next);
    createNotification({ text: "State storage settings saved", type: "success" });
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)}>
      <Card>
        <CardHeader>
          <CardTitle>State Storage</CardTitle>
          <CardDescription>
            Where state versions are kept. State is encrypted before it is written, wherever it is
            stored.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <FieldGroup>
            <Controller
              control={control}
              name="type"
              render={({ field }) => (
                <Field>
                  <FieldLabel htmlFor="infra-state-storage">Storage</FieldLabel>
                  <Select value={field.value} onValueChange={field.onChange}>
                    <SelectTrigger id="infra-state-storage" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent position="popper">
                      <SelectItem
                        value={InfraStateBackendType.Managed}
                        description={
                          <span className="pl-6">Stored by Infisical. Nothing to set up.</span>
                        }
                      >
                        <span className="flex items-center gap-2">
                          <CloudIcon />
                          Infisical
                        </span>
                      </SelectItem>
                      <SelectItem
                        value={InfraStateBackendType.S3}
                        description={
                          <span className="pl-6">
                            Your own S3 bucket, reached through an AWS connection.
                          </span>
                        }
                      >
                        <span className="flex items-center gap-2">
                          <ProviderIcon
                            alt={`${AWS_CONNECTION.name} connection`}
                            icon={AWS_CONNECTION.image}
                            className="w-4"
                          />
                          Your S3 Bucket
                        </span>
                      </SelectItem>
                    </SelectContent>
                  </Select>
                </Field>
              )}
            />

            {isSwitching && (
              <Alert variant="warning">
                <AlertTitle>Existing state versions are copied when you save</AlertTitle>
                <AlertDescription>
                  <p>
                    State is locked while {stateVersions.length} versions move to the new location.
                    Runs can&apos;t start until the copy finishes.
                  </p>
                </AlertDescription>
              </Alert>
            )}

            {isS3 && (
              <>
                <Controller
                  control={control}
                  name="connectionId"
                  rules={{ required: "Select a connection" }}
                  render={({ fieldState }) => (
                    <Field>
                      <FieldLabel>AWS Connection</FieldLabel>
                      <FieldContent>
                        <InfraConnectionPicker
                          app={AppConnection.AWS}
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
                        <FieldDescription>
                          Its credentials read and write state objects in the bucket.
                        </FieldDescription>
                        <FieldError>{fieldState.error?.message}</FieldError>
                      </FieldContent>
                    </Field>
                  )}
                />
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  <Controller
                    control={control}
                    name="bucket"
                    rules={{ required: "Enter a bucket name" }}
                    render={({ field, fieldState }) => (
                      <Field>
                        <FieldLabel htmlFor="infra-state-bucket">Bucket</FieldLabel>
                        <FieldContent>
                          <Input
                            {...field}
                            id="infra-state-bucket"
                            placeholder="acme-terraform-state"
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
                    name="region"
                    render={({ field }) => (
                      <Field>
                        <FieldLabel id="infra-state-region-label" htmlFor="infra-state-region">
                          Region
                        </FieldLabel>
                        <FieldContent>
                          <AwsRegionSelect
                            id="infra-state-region"
                            value={field.value}
                            onChange={(value) => field.onChange(value ?? "")}
                            aria-labelledby="infra-state-region-label"
                          />
                        </FieldContent>
                      </Field>
                    )}
                  />
                </div>
                <Controller
                  control={control}
                  name="keyPrefix"
                  render={({ field }) => (
                    <Field>
                      <FieldLabel htmlFor="infra-state-prefix">Key Prefix (optional)</FieldLabel>
                      <FieldContent>
                        <Input
                          {...field}
                          id="infra-state-prefix"
                          placeholder="infisical/prod-core"
                          autoComplete="off"
                          spellCheck={false}
                        />
                        <FieldDescription>
                          State objects are written under this prefix, so several projects can share
                          a bucket.
                        </FieldDescription>
                      </FieldContent>
                    </Field>
                  )}
                />
              </>
            )}

            <Controller
              control={control}
              name="retainVersions"
              rules={{
                validate: (value) =>
                  (Number.isInteger(Number(value)) && Number(value) >= 1 && Number(value) <= 500) ||
                  "Enter a whole number from 1 to 500"
              }}
              render={({ field, fieldState }) => (
                <Field>
                  <FieldLabel htmlFor="infra-state-retain">State Versions to Keep</FieldLabel>
                  <FieldContent>
                    <Input
                      {...field}
                      id="infra-state-retain"
                      type="number"
                      min={1}
                      max={500}
                      isError={Boolean(fieldState.error)}
                    />
                    <FieldDescription>
                      Older versions are deleted after each apply. You can only roll back to a
                      version that is still kept.
                    </FieldDescription>
                    <FieldError>{fieldState.error?.message}</FieldError>
                  </FieldContent>
                </Field>
              )}
            />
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
