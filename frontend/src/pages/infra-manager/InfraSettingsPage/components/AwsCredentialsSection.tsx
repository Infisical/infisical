import { Controller, useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";

import {
  Badge,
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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton
} from "@app/components/v3";
import { AWS_REGIONS } from "@app/helpers/appConnections";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import {
  INFRA_AWS_COPY,
  INFRA_AWS_DEFAULTS,
  INFRA_AWS_SESSION_DURATIONS,
  infraAwsCredentialActions,
  TInfraAwsCredentials,
  TInfraScope,
  useInfraAvailableConnections,
  useInfraAwsCredentials
} from "@app/hooks/api/infraManager";

import { InfraConnectionPicker } from "../../components/InfraConnectionPicker";
import { InfraLoadError } from "../../components/InfraLoadError";
import { runInfraAction } from "../../components/runInfraAction";
import { useInfraScope } from "../../components/useInfraScope";
import { ToggleRow } from "./SettingRow";

const formSchema = z
  .object({
    isEnabled: z.boolean(),
    hasPlanConnection: z.boolean(),
    connectionId: z.string(),
    planConnectionId: z.string(),
    region: z.string(),
    sessionDurationSeconds: z.number()
  })
  .superRefine((form, ctx) => {
    if (!form.isEnabled) return;
    if (!form.connectionId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["connectionId"],
        message: INFRA_AWS_COPY.connectionRequired
      });
    }
    if (form.hasPlanConnection && !form.planConnectionId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["planConnectionId"],
        message: INFRA_AWS_COPY.connectionRequired
      });
    }
  });

type TForm = z.infer<typeof formSchema>;

const toForm = (saved: TInfraAwsCredentials | null): TForm => ({
  ...(saved ?? INFRA_AWS_DEFAULTS),
  isEnabled: Boolean(saved),
  hasPlanConnection: Boolean(saved?.planConnectionId)
});

// Fields hidden by a switched-off toggle keep their values, so they are left out of what counts as a change.
const comparable = (form: TForm) =>
  JSON.stringify(
    form.isEnabled
      ? { ...form, planConnectionId: form.hasPlanConnection ? form.planConnectionId : "" }
      : { isEnabled: false }
  );

type FormProps = {
  scope: TInfraScope;
  saved: TInfraAwsCredentials | null;
  hasProjectCredentials: boolean;
};

const AwsCredentialsForm = ({ scope, saved, hasProjectCredentials }: FormProps) => {
  const isStack = Boolean(scope.stackId);
  const initial = toForm(saved);
  const {
    control,
    handleSubmit,
    formState: { errors }
  } = useForm<TForm>({ resolver: zodResolver(formSchema), defaultValues: initial });
  const draft = useWatch({ control }) as TForm;
  const { data: connections } = useInfraAvailableConnections(AppConnection.AWS, scope.projectId);
  const named = (id: string) =>
    id
      ? { id, name: connections?.find((entry) => entry.id === id)?.name ?? "AWS connection" }
      : null;

  const onSubmit = async ({ isEnabled, hasPlanConnection, ...credentials }: TForm) => {
    await runInfraAction(
      isEnabled
        ? infraAwsCredentialActions.save(scope, {
            ...credentials,
            planConnectionId: hasPlanConnection ? credentials.planConnectionId : ""
          })
        : infraAwsCredentialActions.remove(scope),
      isEnabled ? "AWS credentials saved" : "AWS credentials removed",
      "Couldn't save AWS credentials"
    );
  };

  let status = saved ? "Configured" : "Not configured";
  if (isStack && !saved) status = hasProjectCredentials ? "Using the project's" : "Not configured";

  return (
    <form onSubmit={handleSubmit(onSubmit)}>
      <Card>
        <CardHeader>
          <CardTitle>
            AWS Credentials
            <Badge variant={saved || (isStack && hasProjectCredentials) ? "success" : "neutral"}>
              {status}
            </Badge>
          </CardTitle>
          <CardDescription>
            {isStack
              ? INFRA_AWS_COPY.stackDescription(hasProjectCredentials)
              : INFRA_AWS_COPY.projectDescription}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <FieldGroup>
            <Controller
              control={control}
              name="isEnabled"
              render={({ field }) => (
                <ToggleRow
                  id="infra-aws-enabled"
                  label={
                    isStack ? "Use This Stack's Own AWS Credentials" : "Give Runs AWS Credentials"
                  }
                  description={INFRA_AWS_COPY.projectToggleDescription}
                  isChecked={field.value}
                  onChange={field.onChange}
                />
              )}
            />
            {draft.isEnabled && (
              <>
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  <Field>
                    <FieldLabel>AWS Connection</FieldLabel>
                    <FieldContent>
                      <Controller
                        control={control}
                        name="connectionId"
                        render={({ field }) => (
                          <InfraConnectionPicker
                            app={AppConnection.AWS}
                            value={named(field.value)}
                            onChange={({ id }) => field.onChange(id)}
                            isError={Boolean(errors.connectionId)}
                          />
                        )}
                      />
                      <FieldDescription>{INFRA_AWS_COPY.connectionHint}</FieldDescription>
                      <FieldError>{errors.connectionId?.message}</FieldError>
                    </FieldContent>
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="infra-aws-region">Default Region</FieldLabel>
                    <FieldContent>
                      <Controller
                        control={control}
                        name="region"
                        render={({ field }) => (
                          <Select value={field.value} onValueChange={field.onChange}>
                            <SelectTrigger id="infra-aws-region" className="w-full">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent position="popper">
                              {AWS_REGIONS.map(({ name, slug }) => (
                                <SelectItem key={slug} value={slug} description={name}>
                                  {slug}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        )}
                      />
                      <FieldDescription>{INFRA_AWS_COPY.regionHint}</FieldDescription>
                    </FieldContent>
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="infra-aws-session">Session Length</FieldLabel>
                    <FieldContent>
                      <Controller
                        control={control}
                        name="sessionDurationSeconds"
                        render={({ field }) => (
                          <Select
                            value={String(field.value)}
                            onValueChange={(value) => field.onChange(Number(value))}
                          >
                            <SelectTrigger id="infra-aws-session" className="w-full">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent position="popper">
                              {INFRA_AWS_SESSION_DURATIONS.map(({ seconds, label }) => (
                                <SelectItem key={seconds} value={String(seconds)}>
                                  {label}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        )}
                      />
                      <FieldDescription>{INFRA_AWS_COPY.sessionHint}</FieldDescription>
                    </FieldContent>
                  </Field>
                </div>
                <Controller
                  control={control}
                  name="hasPlanConnection"
                  render={({ field }) => (
                    <ToggleRow
                      id="infra-aws-plan-connection"
                      label="Plan With a Separate Connection"
                      description={INFRA_AWS_COPY.planConnectionHint}
                      isChecked={field.value}
                      onChange={field.onChange}
                    />
                  )}
                />
                {draft.hasPlanConnection && (
                  <Field className="md:w-1/2">
                    <FieldLabel>Plan Connection</FieldLabel>
                    <FieldContent>
                      <Controller
                        control={control}
                        name="planConnectionId"
                        render={({ field }) => (
                          <InfraConnectionPicker
                            app={AppConnection.AWS}
                            value={named(field.value)}
                            onChange={({ id }) => field.onChange(id)}
                            isError={Boolean(errors.planConnectionId)}
                          />
                        )}
                      />
                      <FieldError>{errors.planConnectionId?.message}</FieldError>
                    </FieldContent>
                  </Field>
                )}
              </>
            )}
          </FieldGroup>
        </CardContent>
        <CardFooter className="justify-end">
          <Button
            type="submit"
            variant="project"
            isDisabled={comparable(draft) === comparable(initial)}
          >
            Save
          </Button>
        </CardFooter>
      </Card>
    </form>
  );
};

export const AwsCredentialsSection = () => {
  const scope = useInfraScope();
  const own = useInfraAwsCredentials(scope);
  const project = useInfraAwsCredentials({ projectId: scope.projectId, stackId: null });
  if (own.isPending || project.isPending) return <Skeleton className="h-48 w-full" />;
  if (own.error || project.error) {
    return (
      <InfraLoadError message="Couldn't load the AWS credentials settings. Reload the page." />
    );
  }
  return (
    <AwsCredentialsForm
      // The form reads its initial values once, so a save remounts it on what was saved.
      key={JSON.stringify(own.data)}
      scope={scope}
      saved={own.data ?? null}
      hasProjectCredentials={Boolean(project.data)}
    />
  );
};
