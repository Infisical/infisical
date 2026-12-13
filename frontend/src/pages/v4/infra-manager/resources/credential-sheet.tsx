import { useState } from "react";
import { Checkbox } from "@infisical/cipher/ui/checkbox";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { MultiStep } from "@infisical/cipher/ui/multi-step";
import { Select } from "@infisical/cipher/ui/select";

import { AppConnection } from "@app/hooks/api/appConnections/enums";
import {
  INFRA_CREDENTIAL_PROVIDER_DISPLAY,
  InfraCredentialProvider,
  type TInfraDynamicCredential
} from "@app/hooks/api/infraManager";

import { saved } from "../../access/toast";
import { providerMedia } from "../../components/provider-label";
import { RegionCombobox } from "../../components/region-combobox";
import { useV4Adapter } from "../../data/adapters";
import { ConnectionField } from "./connection-field";

export const CREDENTIAL_CONNECTION_APP: Record<InfraCredentialProvider, AppConnection> = {
  [InfraCredentialProvider.Aws]: AppConnection.AWS,
  [InfraCredentialProvider.Gcp]: AppConnection.GCP,
  [InfraCredentialProvider.Azure]: AppConnection.AzureClientSecrets
};

type Phase = TInfraDynamicCredential["phases"][number];

export const CredentialSheet = ({
  projectId,
  credential,
  onOpenChange
}: {
  projectId: string;
  credential?: TInfraDynamicCredential;
  onOpenChange: (open: boolean) => void;
}) => {
  const { actions } = useV4Adapter("infraManager");
  const [draft, setDraft] = useState({
    name: credential?.name ?? "",
    provider: credential?.provider ?? InfraCredentialProvider.Aws,
    connection: { id: credential?.connectionId ?? "", name: credential?.connectionName ?? "" },
    principal: credential?.principal ?? "",
    region: credential?.region ?? "us-east-1",
    ttlMinutes: String(credential?.ttlMinutes ?? 60),
    phases: credential?.phases ?? (["plan", "apply"] as Phase[])
  });
  const set = (patch: Partial<typeof draft>) => setDraft((current) => ({ ...current, ...patch }));
  const display = INFRA_CREDENTIAL_PROVIDER_DISPLAY[draft.provider];
  const ttl = Number(draft.ttlMinutes);

  const validate = () => {
    const fields: Record<string, string> = {};
    if (!draft.name.trim()) fields.name = "Required";
    else if (!/^[a-z0-9-]+$/.test(draft.name.trim()))
      fields.name = "Use lowercase letters, numbers and hyphens only.";
    if (!draft.connection.id) fields.connection = "Select a connection";
    if (!draft.principal.trim()) fields.principal = "Required";
    if (!Number.isInteger(ttl) || ttl < 15 || ttl > 720)
      fields.ttlMinutes = "Enter a whole number from 15 to 720.";
    if (draft.phases.length === 0) fields.phases = "Pick at least one phase.";
    return Object.keys(fields).length ? { fields } : true;
  };

  return (
    <MultiStep
      variant="sheet"
      completeVariant="accent"
      open
      onOpenChange={onOpenChange}
      title={credential ? `Edit ${credential.name}` : "Add dynamic credential"}
      description="Short-lived cloud credentials issued to each run, so no long-lived keys are stored."
      completeLabel={credential ? "Save" : "Add credential"}
      onComplete={() => {
        actions.upsertCredential(projectId, {
          id: credential?.id,
          name: draft.name.trim(),
          provider: draft.provider,
          connectionId: draft.connection.id,
          connectionName: draft.connection.name,
          principal: draft.principal.trim(),
          region: draft.provider === InfraCredentialProvider.Aws ? draft.region : "",
          ttlMinutes: ttl,
          phases: draft.phases
        });
        saved(`Credential ${draft.name.trim()} ${credential ? "updated" : "added"}`);
        onOpenChange(false);
      }}
      steps={[
        {
          title: "Credential",
          validate,
          content: (
            <Stack gap={16}>
              <Field label="Name" name="name">
                <Input
                  value={draft.name}
                  maxLength={64}
                  autoComplete="off"
                  placeholder="aws-deployer"
                  onChange={(event) => set({ name: event.target.value })}
                />
              </Field>
              <Field label="Provider">
                <Select
                  aria-label="Provider"
                  value={draft.provider}
                  onChange={(value) =>
                    set({
                      provider: value as InfraCredentialProvider,
                      connection: { id: "", name: "" },
                      principal: ""
                    })
                  }
                  options={Object.values(InfraCredentialProvider).map((provider) => ({
                    value: provider,
                    label: INFRA_CREDENTIAL_PROVIDER_DISPLAY[provider].label,
                    media: providerMedia("app-connection", CREDENTIAL_CONNECTION_APP[provider])
                  }))}
                />
              </Field>
              <Field name="connection" group>
                <ConnectionField
                  key={draft.provider}
                  app={CREDENTIAL_CONNECTION_APP[draft.provider]}
                  value={draft.connection}
                  description="The connection Infisical uses to issue the credentials."
                  onChange={(connection) => set({ connection })}
                />
              </Field>
              <Field label={display.principalLabel} name="principal">
                <Input
                  mono
                  value={draft.principal}
                  placeholder={display.principalPlaceholder}
                  onChange={(event) => set({ principal: event.target.value })}
                />
              </Field>
              {draft.provider === InfraCredentialProvider.Aws && (
                <Field label="Region">
                  <RegionCombobox value={draft.region} onChange={(region) => set({ region })} />
                </Field>
              )}
              <Field
                label="Lifetime (minutes)"
                name="ttlMinutes"
                description="Credentials expire this long after a run phase starts."
              >
                <Input
                  inputMode="numeric"
                  value={draft.ttlMinutes}
                  onChange={(event) => set({ ttlMinutes: event.target.value })}
                />
              </Field>
              <Field label="Issue during" name="phases" group>
                <Inline gap={16}>
                  {(["plan", "apply"] as const).map((phase) => (
                    <Checkbox
                      key={phase}
                      label={phase === "plan" ? "Plan" : "Apply"}
                      checked={draft.phases.includes(phase)}
                      onCheckedChange={(checked) =>
                        set({
                          phases: checked
                            ? [...draft.phases, phase]
                            : draft.phases.filter((entry) => entry !== phase)
                        })
                      }
                    />
                  ))}
                </Inline>
              </Field>
            </Stack>
          )
        }
      ]}
    />
  );
};
