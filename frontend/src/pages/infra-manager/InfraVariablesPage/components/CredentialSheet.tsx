import { Controller, useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";

import { createNotification } from "@app/components/notifications";
import { AwsRegionSelect } from "@app/components/secret-syncs/forms/SecretSyncDestinationFields/shared";
import {
  Button,
  Checkbox,
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle
} from "@app/components/v3";
import { useProject } from "@app/context";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import {
  INFRA_CREDENTIAL_PROVIDER_DISPLAY,
  InfraCredentialProvider,
  infraManagerActions,
  TInfraDynamicCredential
} from "@app/hooks/api/infraManager";

import { InfraConnectionPicker } from "../../components/InfraConnectionPicker";

export const CREDENTIAL_CONNECTION_APP: Record<InfraCredentialProvider, AppConnection> = {
  [InfraCredentialProvider.Aws]: AppConnection.AWS,
  [InfraCredentialProvider.Gcp]: AppConnection.GCP,
  [InfraCredentialProvider.Azure]: AppConnection.AzureClientSecrets
};

const PHASES = [
  { value: "plan", label: "Plan" },
  { value: "apply", label: "Apply" }
] as const;

const schema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Enter a name")
    .regex(/^[a-z0-9-]+$/, "Use lowercase letters, numbers and hyphens only"),
  provider: z.nativeEnum(InfraCredentialProvider),
  connection: z.object({ id: z.string().min(1, "Select a connection"), name: z.string() }),
  principal: z.string().trim().min(1, "Required"),
  region: z.string(),
  ttlMinutes: z.coerce.number().int().min(15, "At least 15 minutes").max(720, "At most 12 hours"),
  phases: z.array(z.enum(["plan", "apply"])).min(1, "Pick at least one phase")
});
type TForm = z.infer<typeof schema>;

type Props = {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  credential: TInfraDynamicCredential | null;
};

const CredentialForm = ({ onOpenChange, credential }: Omit<Props, "isOpen">) => {
  const { projectId } = useProject();
  const { control, handleSubmit, setValue } = useForm<TForm>({
    resolver: zodResolver(schema),
    defaultValues: {
      name: credential?.name ?? "",
      provider: credential?.provider ?? InfraCredentialProvider.Aws,
      connection: { id: credential?.connectionId ?? "", name: credential?.connectionName ?? "" },
      principal: credential?.principal ?? "",
      region: credential?.region ?? "us-east-1",
      ttlMinutes: credential?.ttlMinutes ?? 60,
      phases: credential?.phases ?? ["plan", "apply"]
    }
  });
  const provider = useWatch({ control, name: "provider" });
  const display = INFRA_CREDENTIAL_PROVIDER_DISPLAY[provider];

  const onSubmit = (data: TForm) => {
    infraManagerActions.upsertCredential(projectId, {
      id: credential?.id,
      name: data.name,
      provider: data.provider,
      connectionId: data.connection.id,
      connectionName: data.connection.name,
      principal: data.principal,
      region: data.provider === InfraCredentialProvider.Aws ? data.region : "",
      ttlMinutes: data.ttlMinutes,
      phases: data.phases
    });
    createNotification({
      text: `Dynamic credential "${data.name}" ${credential ? "updated" : "added"}`,
      type: "success"
    });
    onOpenChange(false);
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="flex min-h-0 flex-1 flex-col">
      <SheetHeader>
        <SheetTitle>{credential ? "Edit Dynamic Credential" : "Add Dynamic Credential"}</SheetTitle>
        <SheetDescription>
          Infisical issues a short-lived cloud credential at the start of each run and revokes it
          when the run ends, so no long-lived keys are stored.
        </SheetDescription>
      </SheetHeader>
      <div className="flex min-h-0 thin-scrollbar flex-1 flex-col gap-5 overflow-y-auto p-4">
        <Controller
          control={control}
          name="name"
          render={({ field, fieldState }) => (
            <Field>
              <FieldLabel htmlFor="infra-credential-name">Name</FieldLabel>
              <FieldContent>
                <Input
                  {...field}
                  id="infra-credential-name"
                  placeholder="aws-prod-deployer"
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
          name="provider"
          render={({ field }) => (
            <Field>
              <FieldLabel htmlFor="infra-credential-provider">Provider</FieldLabel>
              <Select
                value={field.value}
                onValueChange={(value) => {
                  field.onChange(value);
                  setValue("connection", { id: "", name: "" });
                  setValue("principal", "");
                }}
              >
                <SelectTrigger id="infra-credential-provider" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent position="popper">
                  {Object.values(InfraCredentialProvider).map((value) => (
                    <SelectItem key={value} value={value}>
                      {INFRA_CREDENTIAL_PROVIDER_DISPLAY[value].label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          )}
        />
        <Controller
          control={control}
          name="connection"
          render={({ field, fieldState }) => (
            <Field>
              <FieldLabel>{display.label} Connection</FieldLabel>
              <FieldContent>
                <InfraConnectionPicker
                  key={provider}
                  app={CREDENTIAL_CONNECTION_APP[provider]}
                  value={field.value}
                  onChange={field.onChange}
                  isError={Boolean(fieldState.error)}
                />
                <FieldDescription>
                  The connection Infisical uses to issue the credential.
                </FieldDescription>
                <FieldError>
                  {(fieldState.error as { id?: { message?: string } } | undefined)?.id?.message}
                </FieldError>
              </FieldContent>
            </Field>
          )}
        />
        <Controller
          control={control}
          name="principal"
          render={({ field, fieldState }) => (
            <Field>
              <FieldLabel htmlFor="infra-credential-principal">{display.principalLabel}</FieldLabel>
              <FieldContent>
                <Input
                  {...field}
                  id="infra-credential-principal"
                  placeholder={display.principalPlaceholder}
                  autoComplete="off"
                  spellCheck={false}
                  isError={Boolean(fieldState.error)}
                />
                <FieldError>{fieldState.error?.message}</FieldError>
              </FieldContent>
            </Field>
          )}
        />
        {provider === InfraCredentialProvider.Aws && (
          <Controller
            control={control}
            name="region"
            render={({ field }) => (
              <Field>
                <FieldLabel id="infra-credential-region-label" htmlFor="infra-credential-region">
                  Region
                </FieldLabel>
                <FieldContent>
                  <AwsRegionSelect
                    id="infra-credential-region"
                    value={field.value}
                    onChange={(value) => field.onChange(value ?? "")}
                    aria-labelledby="infra-credential-region-label"
                  />
                </FieldContent>
              </Field>
            )}
          />
        )}
        <Controller
          control={control}
          name="ttlMinutes"
          render={({ field, fieldState }) => (
            <Field>
              <FieldLabel htmlFor="infra-credential-ttl">Lifetime (minutes)</FieldLabel>
              <FieldContent>
                <Input
                  {...field}
                  id="infra-credential-ttl"
                  type="number"
                  min={15}
                  max={720}
                  isError={Boolean(fieldState.error)}
                />
                <FieldDescription>
                  The credential expires after this long even if the run is still going.
                </FieldDescription>
                <FieldError>{fieldState.error?.message}</FieldError>
              </FieldContent>
            </Field>
          )}
        />
        <Controller
          control={control}
          name="phases"
          render={({ field, fieldState }) => (
            <Field>
              <FieldLabel>Issue During</FieldLabel>
              <FieldContent>
                <div className="flex items-center gap-6">
                  {PHASES.map((phase) => (
                    <div key={phase.value} className="flex items-center gap-2">
                      <Checkbox
                        id={`infra-credential-phase-${phase.value}`}
                        variant="project"
                        isChecked={field.value.includes(phase.value)}
                        onCheckedChange={(checked) =>
                          field.onChange(
                            checked
                              ? [...field.value, phase.value]
                              : field.value.filter((value) => value !== phase.value)
                          )
                        }
                      />
                      <Label htmlFor={`infra-credential-phase-${phase.value}`}>{phase.label}</Label>
                    </div>
                  ))}
                </div>
                <FieldError>{fieldState.error?.message}</FieldError>
              </FieldContent>
            </Field>
          )}
        />
      </div>
      <SheetFooter className="justify-end border-t">
        <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
          Cancel
        </Button>
        <Button type="submit" variant="project">
          {credential ? "Save" : "Add Credential"}
        </Button>
      </SheetFooter>
    </form>
  );
};

export const CredentialSheet = ({ isOpen, onOpenChange, credential }: Props) => (
  <Sheet open={isOpen} onOpenChange={onOpenChange}>
    <SheetContent>
      {isOpen && (
        <CredentialForm
          key={credential?.id ?? "new"}
          onOpenChange={onOpenChange}
          credential={credential}
        />
      )}
    </SheetContent>
  </Sheet>
);
