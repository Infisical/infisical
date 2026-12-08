import { Controller, useFormContext } from "react-hook-form";
import { Button } from "@infisical/cipher/ui/button";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { Select } from "@infisical/cipher/ui/select";

import {
  elasticSearchCreateFormSchema,
  elasticSearchEditFormSchema,
  getElasticSearchCreateDefaultValues,
  getElasticSearchCreatePayload,
  getElasticSearchEditDefaultValues,
  getElasticSearchEditPayload,
  type TElasticSearchFormValues
} from "@app/components/dynamic-secrets/DynamicSecretProviderForm/providerDefinitions/elasticSearchContract";
import type { TDynamicSecretProviderField } from "@app/components/dynamic-secrets/DynamicSecretProviderForm/types";
import { DynamicSecretProviders } from "@app/hooks/api/dynamicSecret/types";

import {
  fieldError,
  ProviderFields,
  ProviderGroup,
  SslRejectUnauthorizedField,
  usernameTemplateFieldDefinition
} from "../fields";
import { defineFlowProvider } from "../types";

const AUTH_TYPE_OPTIONS = [
  { value: "user", label: "Username/Password" },
  { value: "api-key", label: "API Key" }
];

const hostPortFields = [
  {
    name: "inputs.host",
    type: "text",
    label: "Host",
    placeholder: "elasticsearch.example.com",
    layout: "half"
  },
  { name: "inputs.port", type: "number", label: "Port", layout: "half" }
] satisfies readonly TDynamicSecretProviderField<TElasticSearchFormValues>[];

const advancedFields = [
  {
    name: "inputs.ca",
    type: "textarea",
    label: "CA (SSL)",
    placeholder: "-----BEGIN CERTIFICATE----- ...",
    isOptional: true,
    rows: 3
  },
  usernameTemplateFieldDefinition
] satisfies readonly TDynamicSecretProviderField<TElasticSearchFormValues>[];

function ElasticSearchFields() {
  const { control, setValue, watch } = useFormContext<TElasticSearchFormValues>();
  const authType = watch("inputs.auth.type");
  const roles = watch("inputs.roles") ?? [];
  const isUser = authType === "user";

  const setAuthType = (type: string) => {
    if (!type || type === authType) return;
    setValue(
      "inputs.auth",
      type === "user"
        ? { type, username: "", password: "" }
        : { type: "api-key", apiKey: "", apiKeyId: "" },
      { shouldDirty: true }
    );
  };

  return (
    <>
      <ProviderGroup id="elasticsearch-connection" presentation="panel">
        <ProviderFields fields={hostPortFields} />
        <div className="grid grid-cols-3 items-start gap-3">
          <Controller
            control={control}
            name="inputs.auth.type"
            render={({ field, fieldState: { error } }) => (
              <Field wide label="Authentication Method" error={fieldError(error)}>
                <Select
                  value={field.value}
                  invalid={Boolean(error)}
                  options={AUTH_TYPE_OPTIONS}
                  onValueChange={setAuthType}
                />
              </Field>
            )}
          />
          <Controller
            key={`identity-${authType}`}
            control={control}
            name={isUser ? "inputs.auth.username" : "inputs.auth.apiKeyId"}
            render={({ field, fieldState: { error } }) => (
              <Field wide label={isUser ? "Username" : "API Key ID"} error={fieldError(error)}>
                <Input
                  {...field}
                  value={field.value ?? ""}
                  placeholder={isUser ? "elastic" : "Enter API key ID"}
                  autoComplete="off"
                  invalid={Boolean(error)}
                />
              </Field>
            )}
          />
          <Controller
            key={`secret-${authType}`}
            control={control}
            name={isUser ? "inputs.auth.password" : "inputs.auth.apiKey"}
            render={({ field, fieldState: { error } }) => (
              <Field wide label={isUser ? "Password" : "API Key"} error={fieldError(error)}>
                <Input
                  {...field}
                  value={field.value ?? ""}
                  type="password"
                  placeholder={isUser ? "Enter password" : "Enter API key"}
                  autoComplete="new-password"
                  invalid={Boolean(error)}
                />
              </Field>
            )}
          />
        </div>
      </ProviderGroup>

      <ProviderGroup
        id="elasticsearch-roles"
        presentation="panel"
        surface
        title="Roles"
        description="Built-in roles, such as superuser or kibana_admin, or custom ones."
      >
        <Stack gap={12} align="start">
          {roles.map((_, index) => (
            <Controller
              // eslint-disable-next-line react/no-array-index-key -- roles are ordered scalars, so their identity is their index
              key={`elasticsearch-role-${index}`}
              control={control}
              name={`inputs.roles.${index}`}
              render={({ field, fieldState: { error } }) => (
                <Field wide label="Role" error={fieldError(error)}>
                  <Inline gap={8} align="start" wrap={false}>
                    <div className="min-w-0 flex-1">
                      <Input {...field} placeholder="superuser" invalid={Boolean(error)} />
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="icon"
                      icon="trash"
                      iconOnly
                      aria-label={`Remove role ${index + 1}`}
                      disabledReason={
                        roles.length === 1 ? "At least one role is required" : undefined
                      }
                      onClick={() =>
                        setValue(
                          "inputs.roles",
                          roles.filter((__, itemIndex) => itemIndex !== index),
                          { shouldDirty: true }
                        )
                      }
                    />
                  </Inline>
                </Field>
              )}
            />
          ))}
          <Button
            variant="outline"
            type="button"
            size="sm"
            icon="plus"
            onClick={() => setValue("inputs.roles", [...roles, ""], { shouldDirty: true })}
          >
            Add Role
          </Button>
        </Stack>
      </ProviderGroup>

      <ProviderGroup id="elasticsearch-advanced" presentation="collapse" title="Advanced">
        <ProviderFields fields={advancedFields} />
        <SslRejectUnauthorizedField<TElasticSearchFormValues> />
      </ProviderGroup>
    </>
  );
}

export const elasticSearchFlowProvider = defineFlowProvider({
  provider: DynamicSecretProviders.ElasticSearch,
  label: "Elasticsearch",
  schema: elasticSearchCreateFormSchema,
  getDefaultValues: getElasticSearchCreateDefaultValues,
  toPayload: getElasticSearchCreatePayload,
  Renderer: ElasticSearchFields,
  submitLabel: "Submit",
  edit: {
    schema: elasticSearchEditFormSchema,
    getDefaultValues: getElasticSearchEditDefaultValues,
    toPayload: getElasticSearchEditPayload,
    submitLabel: "Save",
    successMessage: "Successfully updated dynamic secret"
  }
});
