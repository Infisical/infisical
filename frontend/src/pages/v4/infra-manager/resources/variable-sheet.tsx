import { useState } from "react";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Stack } from "@infisical/cipher/ui/layout";
import { MultiStep } from "@infisical/cipher/ui/multi-step";
import { SecretInput } from "@infisical/cipher/ui/secret-input";
import { Select } from "@infisical/cipher/ui/select";
import { Switch } from "@infisical/cipher/ui/switch";
import { Textarea } from "@infisical/cipher/ui/textarea";

import {
  InfraVariableCategory,
  InfraVariableSource,
  type TInfraVariable
} from "@app/hooks/api/infraManager";

import { saved } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";

type Draft = {
  key: string;
  category: InfraVariableCategory;
  source: InfraVariableSource;
  value: string;
  sensitive: boolean;
  hcl: boolean;
  description: string;
  projectName: string;
  environment: string;
  secretPath: string;
  secretKey: string;
};

const draftOf = (variable?: TInfraVariable): Draft => ({
  key: variable?.key ?? "",
  category: variable?.category ?? InfraVariableCategory.Terraform,
  source: variable?.source ?? InfraVariableSource.Static,
  value: variable?.source === InfraVariableSource.Static ? variable.value : "",
  sensitive: variable?.sensitive ?? false,
  hcl: variable?.hcl ?? false,
  description: variable?.description ?? "",
  projectName: variable?.secretRef?.projectName ?? "",
  environment: variable?.secretRef?.environment ?? "",
  secretPath: variable?.secretRef?.secretPath ?? "/",
  secretKey: variable?.secretRef?.secretKey ?? ""
});

const SECRET_FIELDS = ["projectName", "environment", "secretPath", "secretKey"] as const;

export const VariableSheet = ({
  projectId,
  variable,
  takenKeys,
  onOpenChange
}: {
  projectId: string;
  variable?: TInfraVariable;
  takenKeys: readonly string[];
  onOpenChange: (open: boolean) => void;
}) => {
  const { actions } = useV4Adapter("infraManager");
  const [draft, setDraft] = useState(() => draftOf(variable));
  const set = (patch: Partial<Draft>) => setDraft((current) => ({ ...current, ...patch }));
  const isLinked = draft.source === InfraVariableSource.InfisicalSecret;
  const isTerraform = draft.category === InfraVariableCategory.Terraform;

  const validate = () => {
    const fields: Record<string, string> = {};
    const key = draft.key.trim();
    if (!key) fields.key = "Required";
    else if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
      fields.key = "Use letters, numbers and underscores, starting with a letter or underscore.";
    else if (takenKeys.includes(`${draft.category}:${key}`))
      fields.key = `A variable named '${key}' already exists.`;
    if (isLinked)
      SECRET_FIELDS.forEach((name) => {
        if (!draft[name].trim()) fields[name] = "Required";
      });
    return Object.keys(fields).length ? { fields } : true;
  };

  return (
    <MultiStep
      variant="sheet"
      completeVariant="accent"
      open
      onOpenChange={onOpenChange}
      title={variable ? `Edit ${variable.key}` : "Add variable"}
      completeLabel={variable ? "Save" : "Add variable"}
      onComplete={() => {
        const key = draft.key.trim();
        actions.upsertVariable(projectId, {
          id: variable?.id,
          key,
          category: draft.category,
          source: draft.source,
          value: isLinked ? "" : draft.value,
          sensitive: isLinked || draft.sensitive,
          hcl: isTerraform && !isLinked && draft.hcl,
          description: draft.description.trim(),
          secretRef: isLinked
            ? {
                projectName: draft.projectName.trim(),
                environment: draft.environment.trim(),
                secretPath: draft.secretPath.trim(),
                secretKey: draft.secretKey.trim()
              }
            : undefined
        });
        saved(`Variable ${key} ${variable ? "updated" : "added"}`);
        onOpenChange(false);
      }}
      steps={[
        {
          title: "Variable",
          validate,
          content: (
            <Stack gap={16}>
              <Field label="Category">
                <Select
                  aria-label="Category"
                  value={draft.category}
                  onChange={(value) => set({ category: value as InfraVariableCategory })}
                  options={[
                    {
                      value: InfraVariableCategory.Terraform,
                      label: "Terraform variable",
                      description: "Passed to the configuration as an input variable."
                    },
                    {
                      value: InfraVariableCategory.Environment,
                      label: "Environment variable",
                      description: "Set in the run's shell on the executor gateway."
                    }
                  ]}
                />
              </Field>
              <Field label="Key" name="key">
                <Input
                  mono
                  value={draft.key}
                  maxLength={128}
                  autoComplete="off"
                  placeholder={isTerraform ? "instance_type" : "AWS_REGION"}
                  onChange={(event) => set({ key: event.target.value })}
                />
              </Field>
              <Field label="Value source">
                <Select
                  aria-label="Value source"
                  value={draft.source}
                  onChange={(value) => set({ source: value as InfraVariableSource })}
                  options={[
                    {
                      value: InfraVariableSource.Static,
                      label: "Static value",
                      description: "A value stored with this project."
                    },
                    {
                      value: InfraVariableSource.InfisicalSecret,
                      label: "Infisical secret",
                      description: "Read from a Secret Manager project when each run starts."
                    }
                  ]}
                />
              </Field>
              {isLinked ? (
                <>
                  <Field label="Secret Manager project" name="projectName">
                    <Input
                      value={draft.projectName}
                      placeholder="platform-secrets"
                      onChange={(event) => set({ projectName: event.target.value })}
                    />
                  </Field>
                  <Field label="Environment" name="environment">
                    <Input
                      mono
                      value={draft.environment}
                      placeholder="prod"
                      onChange={(event) => set({ environment: event.target.value })}
                    />
                  </Field>
                  <Field label="Secret path" name="secretPath">
                    <Input
                      mono
                      value={draft.secretPath}
                      placeholder="/infrastructure"
                      onChange={(event) => set({ secretPath: event.target.value })}
                    />
                  </Field>
                  <Field label="Secret key" name="secretKey">
                    <Input
                      mono
                      value={draft.secretKey}
                      placeholder="DATABASE_PASSWORD"
                      onChange={(event) => set({ secretKey: event.target.value })}
                    />
                  </Field>
                </>
              ) : (
                <>
                  <Field label="Value">
                    {draft.sensitive ? (
                      <SecretInput
                        aria-label="Value"
                        value={draft.value}
                        onChange={(value) => set({ value })}
                      />
                    ) : (
                      <Textarea
                        mono
                        rows={3}
                        value={draft.value}
                        onChange={(event) => set({ value: event.target.value })}
                      />
                    )}
                  </Field>
                  <Switch
                    layout="row"
                    label="Sensitive"
                    description="Hides the value in the dashboard and in run logs."
                    checked={draft.sensitive}
                    onCheckedChange={(sensitive) => set({ sensitive })}
                  />
                  {isTerraform && (
                    <Switch
                      layout="row"
                      label="HCL"
                      description="Parses the value as HCL, for lists, maps and expressions."
                      checked={draft.hcl}
                      onCheckedChange={(hcl) => set({ hcl })}
                    />
                  )}
                </>
              )}
              <Field label="Description" optional>
                <Input
                  value={draft.description}
                  maxLength={200}
                  onChange={(event) => set({ description: event.target.value })}
                />
              </Field>
            </Stack>
          )
        }
      ]}
    />
  );
};
