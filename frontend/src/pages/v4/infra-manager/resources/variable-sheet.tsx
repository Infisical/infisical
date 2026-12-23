import { useState } from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Stack } from "@infisical/cipher/ui/layout";
import { MultiStep } from "@infisical/cipher/ui/multi-step";
import { SecretInput } from "@infisical/cipher/ui/secret-input";
import { Select } from "@infisical/cipher/ui/select";
import { Switch } from "@infisical/cipher/ui/switch";
import { Textarea } from "@infisical/cipher/ui/textarea";

import {
  INFRA_UNMARK_SENSITIVE_ERROR,
  infraVariableKeyError,
  InfraVariableCategory,
  type TInfraVariable,
  type TInfraScope
} from "@app/hooks/api/infraManager";

import { useV4Adapter } from "../../data/adapters";
import { attempt } from "./shared";

type Draft = {
  key: string;
  category: InfraVariableCategory;
  value: string;
  sensitive: boolean;
  hcl: boolean;
  description: string;
};

const draftOf = (variable?: TInfraVariable): Draft => ({
  key: variable?.key ?? "",
  category: variable?.category ?? InfraVariableCategory.Terraform,
  value: variable?.value ?? "",
  sensitive: variable?.sensitive ?? false,
  hcl: variable?.hcl ?? false,
  description: variable?.description ?? ""
});

export const VariableSheet = ({
  scope,
  variable,
  canManageEnvironment,
  takenKeys,
  onOpenChange
}: {
  scope: TInfraScope;
  variable?: TInfraVariable;
  canManageEnvironment: boolean;
  takenKeys: readonly string[];
  onOpenChange: (open: boolean) => void;
}) => {
  const { actions } = useV4Adapter("infraManager");
  const [initial] = useState(() => draftOf(variable));
  const [draft, setDraft] = useState(initial);
  const [saved, setSaved] = useState(false);
  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty:
      !saved && (Object.keys(initial) as (keyof Draft)[]).some((k) => draft[k] !== initial[k]),
    onDiscard: () => onOpenChange(false)
  });
  const set = (patch: Partial<Draft>) => setDraft((current) => ({ ...current, ...patch }));
  const isTerraform = draft.category === InfraVariableCategory.Terraform;

  const validate = () => {
    const fields: Record<string, string> = {};
    const key = draft.key.trim();
    if (!key) fields.key = "Required";
    else if (infraVariableKeyError(draft.category, key))
      fields.key = infraVariableKeyError(draft.category, key) ?? "";
    else if (takenKeys.includes(`${draft.category}:${key}`))
      fields.key = `A variable named '${key}' already exists.`;
    if (variable?.sensitive && !draft.sensitive && draft.value === "")
      fields.value = INFRA_UNMARK_SENSITIVE_ERROR;
    return Object.keys(fields).length ? { fields } : true;
  };

  return (
    <>
      <MultiStep
        variant="sheet"
        completeVariant="accent"
        open
        onOpenChange={(open) => !open && requestDiscard()}
        title={variable ? `Edit ${variable.key}` : "Add variable"}
        completeLabel={variable ? "Save" : "Add variable"}
        onComplete={async () => {
          const key = draft.key.trim();
          const isSaved = await attempt(
            actions.upsertVariable(scope, {
              id: variable?.id,
              key,
              category: draft.category,
              value: draft.value,
              sensitive: draft.sensitive,
              hcl: isTerraform && draft.hcl,
              description: draft.description.trim()
            }),
            `Variable ${key} ${variable ? "updated" : "added"}`,
            "Couldn't save the variable"
          );
          if (!isSaved) return;
          setSaved(true);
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
                        description: canManageEnvironment
                          ? "Set in the run's shell on the executor gateway."
                          : "Your role can't set environment variables.",
                        disabled: !canManageEnvironment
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
                <Field label="Value" name="value">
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
      <DiscardChangesAlertDialog {...discardDialogProps} title="Discard this variable?" />
    </>
  );
};
