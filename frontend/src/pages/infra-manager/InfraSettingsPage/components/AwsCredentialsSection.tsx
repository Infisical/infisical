import { useState } from "react";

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

type TDraft = TInfraAwsCredentials & { isEnabled: boolean; hasPlanConnection: boolean };

const toDraft = (saved: TInfraAwsCredentials | null): TDraft => ({
  ...(saved ?? INFRA_AWS_DEFAULTS),
  isEnabled: Boolean(saved),
  hasPlanConnection: Boolean(saved?.planConnectionId)
});

const comparable = (draft: TDraft) =>
  JSON.stringify(
    draft.isEnabled
      ? { ...draft, planConnectionId: draft.hasPlanConnection ? draft.planConnectionId : "" }
      : { isEnabled: false }
  );

type FormProps = {
  scope: TInfraScope;
  saved: TInfraAwsCredentials | null;
  hasProjectCredentials: boolean;
};

const AwsCredentialsForm = ({ scope, saved, hasProjectCredentials }: FormProps) => {
  const isStack = Boolean(scope.stackId);
  const initial = toDraft(saved);
  const [draft, setDraft] = useState(initial);
  const [isSubmitted, setIsSubmitted] = useState(false);
  const set = (patch: Partial<TDraft>) => setDraft((current) => ({ ...current, ...patch }));
  const { data: connections } = useInfraAvailableConnections(AppConnection.AWS, scope.projectId);
  const named = (id: string) =>
    id
      ? { id, name: connections?.find((entry) => entry.id === id)?.name ?? "AWS connection" }
      : null;

  const errors = draft.isEnabled
    ? {
        connection: draft.connectionId ? undefined : INFRA_AWS_COPY.connectionRequired,
        planConnection:
          draft.hasPlanConnection && !draft.planConnectionId
            ? INFRA_AWS_COPY.connectionRequired
            : undefined
      }
    : {};
  const shown: typeof errors = isSubmitted ? errors : {};

  const onSave = async () => {
    setIsSubmitted(true);
    if (Object.values(errors).some(Boolean)) return;
    const { isEnabled, hasPlanConnection, ...credentials } = draft;
    const isSaved = await runInfraAction(
      isEnabled
        ? infraAwsCredentialActions.save(scope, {
            ...credentials,
            planConnectionId: hasPlanConnection ? credentials.planConnectionId : ""
          })
        : infraAwsCredentialActions.remove(scope),
      isEnabled ? "AWS credentials saved" : "AWS credentials removed",
      "Couldn't save AWS credentials"
    );
    if (isSaved) setIsSubmitted(false);
  };

  let status = saved ? "Configured" : "Not configured";
  if (isStack && !saved) status = hasProjectCredentials ? "Using the project's" : "Not configured";

  return (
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
          <ToggleRow
            id="infra-aws-enabled"
            label={isStack ? "Use This Stack's Own AWS Credentials" : "Give Runs AWS Credentials"}
            description={INFRA_AWS_COPY.projectToggleDescription}
            isChecked={draft.isEnabled}
            onChange={(isEnabled) => set({ isEnabled })}
          />
          {draft.isEnabled && (
            <>
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <Field>
                  <FieldLabel>AWS Connection</FieldLabel>
                  <FieldContent>
                    <InfraConnectionPicker
                      app={AppConnection.AWS}
                      value={named(draft.connectionId)}
                      onChange={({ id }) => set({ connectionId: id })}
                      isError={Boolean(shown.connection)}
                    />
                    <FieldDescription>{INFRA_AWS_COPY.connectionHint}</FieldDescription>
                    <FieldError>{shown.connection}</FieldError>
                  </FieldContent>
                </Field>
                <Field>
                  <FieldLabel htmlFor="infra-aws-region">Default Region</FieldLabel>
                  <FieldContent>
                    <Select value={draft.region} onValueChange={(region) => set({ region })}>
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
                    <FieldDescription>{INFRA_AWS_COPY.regionHint}</FieldDescription>
                  </FieldContent>
                </Field>
                <Field>
                  <FieldLabel htmlFor="infra-aws-session">Session Length</FieldLabel>
                  <FieldContent>
                    <Select
                      value={String(draft.sessionDurationSeconds)}
                      onValueChange={(value) => set({ sessionDurationSeconds: Number(value) })}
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
                    <FieldDescription>{INFRA_AWS_COPY.sessionHint}</FieldDescription>
                  </FieldContent>
                </Field>
              </div>
              <ToggleRow
                id="infra-aws-plan-connection"
                label="Plan With a Separate Connection"
                description={INFRA_AWS_COPY.planConnectionHint}
                isChecked={draft.hasPlanConnection}
                onChange={(hasPlanConnection) => set({ hasPlanConnection })}
              />
              {draft.hasPlanConnection && (
                <Field className="md:w-1/2">
                  <FieldLabel>Plan Connection</FieldLabel>
                  <FieldContent>
                    <InfraConnectionPicker
                      app={AppConnection.AWS}
                      value={named(draft.planConnectionId)}
                      onChange={({ id }) => set({ planConnectionId: id })}
                      isError={Boolean(shown.planConnection)}
                    />
                    <FieldError>{shown.planConnection}</FieldError>
                  </FieldContent>
                </Field>
              )}
            </>
          )}
        </FieldGroup>
      </CardContent>
      <CardFooter className="justify-end">
        <Button
          variant="project"
          isDisabled={comparable(draft) === comparable(initial)}
          onClick={onSave}
        >
          Save
        </Button>
      </CardFooter>
    </Card>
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
