import { useEffect } from "react";
import { Controller, useFieldArray, useFormContext } from "react-hook-form";
import { Button } from "@infisical/cipher/ui/button";
import { Field, FieldError } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Stack } from "@infisical/cipher/ui/layout";
import { Switch } from "@infisical/cipher/ui/switch";
import { Textarea } from "@infisical/cipher/ui/textarea";

import {
  getKubernetesCreateDefaultValues,
  getKubernetesCreatePayload,
  getKubernetesEditDefaultValues,
  getKubernetesEditPayload,
  getKubernetesVaultImportValues,
  KubernetesAuthMethod,
  kubernetesCreateFormSchema,
  kubernetesEditFormSchema,
  KubernetesRoleType,
  normalizeKubernetesGatewayValueForMode,
  type TKubernetesFormValues
} from "@app/components/dynamic-secrets/DynamicSecretProviderForm/providerDefinitions/kubernetesContract";
import { DEFAULT_DYNAMIC_SECRET_USERNAME_TEMPLATE } from "@app/components/dynamic-secrets/DynamicSecretProviderForm/schemas";
import type { TDynamicSecretProviderField } from "@app/components/dynamic-secrets/DynamicSecretProviderForm/types";
import {
  DynamicSecretProviders,
  KubernetesDynamicSecretCredentialType
} from "@app/hooks/api/dynamicSecret/types";
import type { VaultKubernetesRole } from "@app/hooks/api/migration/types";

import { GatewayPicker } from "../../../../../../networking/gateway-picker";
import { fieldError, ProviderFields, ProviderGroup } from "../fields";
import { defineFlowProvider, type DynamicSecretRendererProps } from "../types";
import { VaultRoleImport } from "../vault-role-import";

const authMethodField = [
  {
    name: "inputs.authMethod",
    type: "select",
    label: "Auth Method",
    description:
      "Token uses a direct API token. Gateway uses the service account of a Gateway in the cluster.",
    options: [
      { label: "Token (API)", value: KubernetesAuthMethod.Api },
      { label: "Gateway", value: KubernetesAuthMethod.Gateway }
    ]
  }
] satisfies readonly TDynamicSecretProviderField<TKubernetesFormValues>[];

const clusterUrlField = [
  {
    name: "inputs.url",
    type: "text",
    label: "Cluster URL",
    placeholder: "https://kubernetes.example.com:6443"
  }
] satisfies readonly TDynamicSecretProviderField<TKubernetesFormValues>[];

const clusterTokenField = [
  {
    name: "inputs.clusterToken",
    type: "secret",
    label: "Cluster Token",
    placeholder: "Enter service account token",
    autoComplete: "new-password"
  }
] satisfies readonly TDynamicSecretProviderField<TKubernetesFormValues>[];

const credentialTypeField = [
  {
    name: "inputs.credentialType",
    type: "select",
    label: "Credential Type",
    description:
      "Static generates tokens for a predefined service account. Dynamic creates a temporary service account and assigns a role.",
    options: [
      { label: "Static", value: KubernetesDynamicSecretCredentialType.Static },
      { label: "Dynamic", value: KubernetesDynamicSecretCredentialType.Dynamic }
    ]
  }
] satisfies readonly TDynamicSecretProviderField<TKubernetesFormValues>[];

const serviceAccountField = [
  {
    name: "inputs.serviceAccountName",
    type: "text",
    label: "Service Account Name",
    placeholder: "infisical-dynamic-secrets",
    autoComplete: "new-password",
    layout: "half"
  }
] satisfies readonly TDynamicSecretProviderField<TKubernetesFormValues>[];

const usernameTemplateField = [
  {
    name: "usernameTemplate",
    type: "text",
    label: "Username Template",
    placeholder: DEFAULT_DYNAMIC_SECRET_USERNAME_TEMPLATE,
    layout: "half"
  }
] satisfies readonly TDynamicSecretProviderField<TKubernetesFormValues>[];

const namespaceField = (isStatic: boolean) =>
  [
    {
      name: "inputs.namespace",
      type: "text",
      label: isStatic ? "Namespace" : "Allowed Namespace(s)",
      placeholder: isStatic ? "default" : "default,production",
      layout: "half"
    }
  ] satisfies readonly TDynamicSecretProviderField<TKubernetesFormValues>[];

const roleFields = [
  {
    name: "inputs.roleType",
    type: "select",
    label: "Role Type",
    layout: "half",
    options: [
      { label: "Cluster Role", value: KubernetesRoleType.ClusterRole },
      { label: "Role", value: KubernetesRoleType.Role }
    ]
  },
  {
    name: "inputs.role",
    type: "text",
    label: "Role",
    placeholder: "view",
    layout: "half"
  }
] satisfies readonly TDynamicSecretProviderField<TKubernetesFormValues>[];

function KubernetesFields({ mode, context }: Pick<DynamicSecretRendererProps, "mode" | "context">) {
  const { control, getValues, setValue, watch } = useFormContext<TKubernetesFormValues>();
  const audienceFields = useFieldArray({ control, name: "inputs.audiences" });
  const sslEnabled = watch("inputs.sslEnabled");
  const credentialType = watch("inputs.credentialType");
  const authMethod = watch("inputs.authMethod");
  const gatewayPoolId = watch("inputs.gatewayPoolId");
  const isStatic = credentialType === KubernetesDynamicSecretCredentialType.Static;

  useEffect(() => {
    if (
      credentialType === KubernetesDynamicSecretCredentialType.Dynamic &&
      !getValues("usernameTemplate")
    ) {
      setValue("usernameTemplate", DEFAULT_DYNAMIC_SECRET_USERNAME_TEMPLATE);
    }
  }, [credentialType, getValues, setValue]);

  const importRole = (role: VaultKubernetesRole) => {
    const imported = getKubernetesVaultImportValues(role);
    setValue("name", imported.name, { shouldDirty: true });
    setValue("inputs.url", imported.inputs.url, { shouldDirty: true });
    if (imported.inputs.ca) {
      setValue("inputs.ca", imported.inputs.ca, { shouldDirty: true });
      setValue("inputs.sslEnabled", true, { shouldDirty: true });
    }
    if (imported.inputs.credentialType)
      setValue("inputs.credentialType", imported.inputs.credentialType, { shouldDirty: true });
    if (imported.inputs.namespace !== undefined)
      setValue("inputs.namespace", imported.inputs.namespace, { shouldDirty: true });
    if (imported.inputs.serviceAccountName)
      setValue("inputs.serviceAccountName", imported.inputs.serviceAccountName, {
        shouldDirty: true
      });
    if (imported.inputs.role) {
      setValue("inputs.role", imported.inputs.role, { shouldDirty: true });
      setValue("inputs.roleType", imported.inputs.roleType, { shouldDirty: true });
    }
    if (imported.defaultTTL) setValue("defaultTTL", imported.defaultTTL, { shouldDirty: true });
    if (imported.maxTTL) setValue("maxTTL", imported.maxTTL, { shouldDirty: true });
    if (imported.inputs.audiences) audienceFields.replace(imported.inputs.audiences);
  };

  return (
    <>
      {mode === "create" && (
        <VaultRoleImport
          engine="kubernetes"
          projectId={context.projectSlug}
          onImport={importRole}
        />
      )}
      <ProviderGroup id="kubernetes-connection">
        <Controller
          control={control}
          name="inputs.gatewayId"
          render={({ field, fieldState: { error } }) => (
            <Field wide label="Gateway" error={fieldError(error)}>
              <GatewayPicker
                label="Gateway"
                invalid={Boolean(error)}
                value={{ gatewayId: field.value ?? null, gatewayPoolId: gatewayPoolId ?? null }}
                onChange={({ gatewayId: nextGatewayId, gatewayPoolId: nextGatewayPoolId }) => {
                  field.onChange(normalizeKubernetesGatewayValueForMode(mode, nextGatewayId));
                  setValue(
                    "inputs.gatewayPoolId",
                    normalizeKubernetesGatewayValueForMode(mode, nextGatewayPoolId),
                    { shouldDirty: true }
                  );
                }}
              />
            </Field>
          )}
        />

        <ProviderFields fields={authMethodField} />

        {authMethod === KubernetesAuthMethod.Api && (
          <>
            <ProviderFields fields={clusterUrlField} />
            <Controller
              control={control}
              name="inputs.sslEnabled"
              render={({ field }) => (
                <Switch
                  ref={field.ref}
                  layout="row"
                  label="Enable SSL"
                  description="Leave the CA blank to use the system CA."
                  checked={field.value}
                  onBlur={field.onBlur}
                  onCheckedChange={field.onChange}
                />
              )}
            />
            <Controller
              control={control}
              name="inputs.ca"
              render={({ field, fieldState: { error } }) => (
                <Field wide label="CA" optional error={fieldError(error)}>
                  <Textarea
                    ref={field.ref}
                    name={field.name}
                    value={field.value ?? ""}
                    placeholder="-----BEGIN CERTIFICATE----- ..."
                    disabled={!sslEnabled}
                    onBlur={field.onBlur}
                    onChange={field.onChange}
                  />
                </Field>
              )}
            />
            <Controller
              control={control}
              name="inputs.sslRejectUnauthorized"
              render={({ field, fieldState: { error } }) => (
                <Stack gap={4}>
                  <Switch
                    ref={field.ref}
                    layout="row"
                    label="SSL Reject Unauthorized"
                    description="Reject server certificates not signed by the supplied CA."
                    checked={field.value ?? true}
                    disabled={!sslEnabled}
                    onBlur={field.onBlur}
                    onCheckedChange={field.onChange}
                    aria-invalid={Boolean(error) || undefined}
                  />
                  {fieldError(error) && <FieldError>{fieldError(error)}</FieldError>}
                </Stack>
              )}
            />
            <ProviderFields fields={clusterTokenField} />
          </>
        )}

        <ProviderFields fields={credentialTypeField} />
        <ProviderFields
          fields={[
            ...(isStatic ? serviceAccountField : usernameTemplateField),
            ...namespaceField(isStatic)
          ]}
        />

        {!isStatic && <ProviderFields fields={roleFields} />}
      </ProviderGroup>

      <ProviderGroup id="kubernetes-audiences" surface title="Audiences">
        <Stack gap={12}>
          {audienceFields.fields.map((audience, index) => (
            <div key={audience.id} className="flex items-end gap-3">
              <Controller
                control={control}
                name={`inputs.audiences.${index}`}
                render={({ field, fieldState: { error } }) => (
                  <Field wide className="flex-1" label="Audience" error={fieldError(error)}>
                    <Input
                      ref={field.ref}
                      name={field.name}
                      value={field.value}
                      placeholder="Enter audience"
                      invalid={Boolean(error)}
                      onBlur={field.onBlur}
                      onChange={field.onChange}
                    />
                  </Field>
                )}
              />
              <Button
                type="button"
                variant="outline"
                size="icon"
                icon="trash"
                iconOnly
                aria-label={`Remove audience ${index + 1}`}
                onClick={() => audienceFields.remove(index)}
              >
                {`Remove audience ${index + 1}`}
              </Button>
            </div>
          ))}
          <div>
            <Button
              variant="outline"
              type="button"
              size="sm"
              icon="plus"
              onClick={() => audienceFields.append("")}
            >
              Add Audience
            </Button>
          </div>
        </Stack>
      </ProviderGroup>
    </>
  );
}

export const kubernetesFlowProvider = defineFlowProvider({
  provider: DynamicSecretProviders.Kubernetes,
  label: "Kubernetes",
  schema: kubernetesCreateFormSchema,
  getDefaultValues: getKubernetesCreateDefaultValues,
  toPayload: getKubernetesCreatePayload,
  Renderer: KubernetesFields,
  submitLabel: "Submit",
  edit: {
    schema: kubernetesEditFormSchema,
    getDefaultValues: getKubernetesEditDefaultValues,
    toPayload: getKubernetesEditPayload,
    submitLabel: "Submit",
    successMessage: "Successfully updated dynamic secret"
  }
});
