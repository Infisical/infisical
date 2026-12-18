import { type KeyboardEvent, useState } from "react";
import { Controller, useFormContext } from "react-hook-form";
import { Button } from "@infisical/cipher/ui/button";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { Select } from "@infisical/cipher/ui/select";
import { CopyValue, SecretValue } from "@infisical/cipher/ui/sensitive-editor";
import { Skeleton } from "@infisical/cipher/ui/skeleton";

import {
  getSshCreateDefaultValues,
  getSshCreatePayload,
  getSshEditDefaultValues,
  getSshEditPayload,
  sshCreateFormSchema,
  sshEditFormSchema,
  TSshFormValues
} from "@app/components/dynamic-secrets/DynamicSecretProviderForm/providerDefinitions/sshContract";
import { sshCertKeyAlgorithms } from "@app/hooks/api/dynamicSecret/constants";
import { DynamicSecretProviders } from "@app/hooks/api/dynamicSecret/types";

import { useV4Adapter } from "../../../../../../data/adapters";
import { fieldError, ProviderGroup } from "../fields";
import { defineFlowProvider, type DynamicSecretRendererProps } from "../types";

function SshCaSetup({ dynamicSecretId }: { dynamicSecretId: string }) {
  const adapter = useV4Adapter("secrets");
  const caPublicKey = adapter.useSshCaPublicKey({ dynamicSecretId });
  const setupCommand = adapter.useSshCaSetupCommand(dynamicSecretId);
  let publicKey = <Skeleton height={32} />;
  if (caPublicKey.data)
    publicKey = <CopyValue value={caPublicKey.data} label="Copy CA public key" />;
  return (
    <>
      <Field
        wide
        label="Setup Command"
        description="Run on each host to trust certificates from this dynamic secret. Contains your access token."
      >
        <SecretValue value={setupCommand} label="Setup command" />
      </Field>
      <Field
        wide
        label="CA Public Key"
        error={caPublicKey.error ? "Couldn't load the CA public key." : undefined}
      >
        {caPublicKey.error ? null : publicKey}
      </Field>
    </>
  );
}

function SshFields({
  mode,
  dynamicSecretId
}: Pick<DynamicSecretRendererProps, "mode" | "dynamicSecretId">) {
  const { control, setValue, watch } = useFormContext<TSshFormValues>();
  const [principal, setPrincipal] = useState("");
  const principals = watch("inputs.principals");
  const addPrincipal = () => {
    const value = principal.trim();
    if (value && !principals.includes(value)) {
      setValue("inputs.principals", [...principals, value], {
        shouldValidate: true,
        shouldDirty: true
      });
    }
    setPrincipal("");
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      addPrincipal();
    }
  };

  return (
    <ProviderGroup id="ssh-configuration">
      <Controller
        control={control}
        name="inputs.principals"
        render={({ fieldState: { error } }) => (
          <Stack gap={8}>
            <Field
              wide
              label="Allowed Principals"
              description="Usernames certificates can be issued for."
              error={fieldError(error)}
            >
              <Inline gap={8}>
                <div className="flex-1">
                  <Input
                    value={principal}
                    onChange={(event) => setPrincipal(event.target.value)}
                    onKeyDown={handleKeyDown}
                    placeholder="Enter principal name..."
                    invalid={Boolean(error)}
                  />
                </div>
                <Button
                  type="button"
                  variant="outline"
                  icon="plus"
                  onClick={addPrincipal}
                  disabledReason={principal.trim() ? undefined : "Enter a principal first"}
                >
                  Add
                </Button>
              </Inline>
            </Field>
            {principals.map((value, index) => (
              <Inline key={value} gap={8}>
                <div className="flex-1">
                  <Input value={value} readOnly aria-label={`Principal ${value}`} />
                </div>
                <Button
                  type="button"
                  variant="outline"
                  icon="trash"
                  iconOnly
                  aria-label={`Remove principal ${value}`}
                  onClick={() =>
                    setValue(
                      "inputs.principals",
                      principals.filter((_, itemIndex) => itemIndex !== index),
                      { shouldValidate: true, shouldDirty: true }
                    )
                  }
                >
                  Remove principal {value}
                </Button>
              </Inline>
            ))}
          </Stack>
        )}
      />
      {(
        [
          {
            name: "inputs.keyAlgorithm",
            label: "Key Algorithm"
          },
          {
            name: "inputs.caKeyAlgorithm",
            label: "CA Key Algorithm",
            description: "Changing this requires configuring hosts again."
          }
        ] as const
      ).map((definition) => (
        <Controller
          key={definition.name}
          control={control}
          name={definition.name}
          render={({ field, fieldState: { error } }) => (
            <Field
              wide
              label={definition.label}
              description={"description" in definition ? definition.description : undefined}
              error={fieldError(error)}
            >
              <Select
                value={field.value}
                invalid={Boolean(error)}
                options={sshCertKeyAlgorithms}
                onValueChange={(value) => {
                  if (!value || value === field.value) return;
                  field.onChange(value);
                }}
              />
            </Field>
          )}
        />
      ))}
      {mode === "edit" && dynamicSecretId && (
        <ProviderGroup
          id="ssh-setup"
          presentation="collapse"
          title="Certificate-Based Authentication"
        >
          <SshCaSetup dynamicSecretId={dynamicSecretId} />
        </ProviderGroup>
      )}
    </ProviderGroup>
  );
}

export const sshFlowProvider = defineFlowProvider({
  provider: DynamicSecretProviders.Ssh,
  label: "SSH",
  schema: sshCreateFormSchema,
  getDefaultValues: getSshCreateDefaultValues,
  toPayload: getSshCreatePayload,
  Renderer: SshFields,
  submitLabel: "Submit",
  edit: {
    schema: sshEditFormSchema,
    getDefaultValues: getSshEditDefaultValues,
    toPayload: getSshEditPayload,
    submitLabel: "Submit",
    successMessage: "Successfully updated dynamic secret"
  }
});
