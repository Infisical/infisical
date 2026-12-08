import { Controller, useFieldArray, useFormContext } from "react-hook-form";
import { Button } from "@infisical/cipher/ui/button";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Stack } from "@infisical/cipher/ui/layout";

import {
  getOAuth2CreateDefaultValues,
  getOAuth2CreatePayload,
  getOAuth2EditDefaultValues,
  getOAuth2EditPayload,
  OAUTH2_MAX_EXTRA_PARAMS,
  oauth2CreateFormSchema,
  oauth2EditFormSchema,
  TOAuth2CreateFormValues
} from "@app/components/dynamic-secrets/DynamicSecretProviderForm/providerDefinitions/oauth2Contract";
import type { TDynamicSecretProviderField } from "@app/components/dynamic-secrets/DynamicSecretProviderForm/types";
import { DynamicSecretProviders, OAuth2ClientAuthMethod } from "@app/hooks/api/dynamicSecret/types";

import { fieldError, ProviderFields, ProviderGroup } from "../fields";
import { defineFlowProvider, type DynamicSecretRendererProps } from "../types";

const connectionFields = [
  {
    name: "inputs.tokenUrl",
    type: "text",
    label: "Token URL",
    placeholder: "https://auth.example.com/oauth2/token"
  },
  {
    name: "inputs.revocationUrl",
    type: "text",
    label: "Revocation URL",
    placeholder: "https://auth.example.com/oauth2/revoke",
    description: "RFC 7009 endpoint called to revoke each lease's token when the lease ends."
  },
  {
    name: "inputs.clientAuth.method",
    type: "select",
    label: "Client Authentication",
    options: [
      { label: "HTTP Basic Header", value: OAuth2ClientAuthMethod.ClientSecretBasic },
      { label: "Request Body", value: OAuth2ClientAuthMethod.ClientSecretPost }
    ]
  },
  {
    name: "inputs.clientId",
    type: "text",
    label: "Client ID",
    placeholder: "Enter OAuth 2.0 client ID",
    layout: "half"
  },
  {
    name: "inputs.clientAuth.clientSecret",
    type: "secret",
    label: "Client Secret",
    placeholder: "Enter OAuth 2.0 client secret",
    autoComplete: "new-password",
    layout: "half"
  },
  {
    name: "inputs.scope",
    type: "text",
    label: "Scope",
    placeholder: "read:orders write:orders",
    isOptional: true,
    description: "Space-separated. Leave blank for the client's default scopes."
  }
] satisfies readonly TDynamicSecretProviderField<TOAuth2CreateFormValues>[];

const editConnectionFields = connectionFields.map((field) =>
  field.name === "inputs.clientAuth.clientSecret"
    ? {
        ...field,
        placeholder: "••••••••",
        isOptional: true,
        description: "Leave blank to keep the current client secret."
      }
    : field
);

function OAuth2Fields({ mode }: Pick<DynamicSecretRendererProps, "mode">) {
  const { control } = useFormContext<TOAuth2CreateFormValues>();
  const extraParams = useFieldArray({ control, name: "inputs.extraParams" });

  return (
    <>
      <ProviderGroup id="oauth2-configuration">
        <ProviderFields fields={mode === "edit" ? editConnectionFields : connectionFields} />
      </ProviderGroup>

      <ProviderGroup
        id="oauth2-extra-params"
        surface
        title="Extra Parameters"
        description="Sent with the token request, such as audience or resource."
      >
        <Stack gap={12} align="start">
          {extraParams.fields.map(({ id }, index) => (
            <div key={id} className="flex w-full items-end gap-3">
              <div className="grid flex-1 grid-cols-2 gap-3">
                {(["key", "value"] as const).map((part) => (
                  <Controller
                    key={part}
                    control={control}
                    name={`inputs.extraParams.${index}.${part}`}
                    render={({ field, fieldState: { error } }) => (
                      <Field
                        wide
                        label={part === "key" ? "Name" : "Value"}
                        error={fieldError(error)}
                      >
                        <Input
                          {...field}
                          placeholder={part === "key" ? "audience" : "https://api.example.com"}
                          invalid={Boolean(error)}
                        />
                      </Field>
                    )}
                  />
                ))}
              </div>
              <Button
                type="button"
                variant="outline"
                icon="trash"
                iconOnly
                aria-label={`Remove parameter ${index + 1}`}
                onClick={() => extraParams.remove(index)}
              >
                Remove parameter {index + 1}
              </Button>
            </div>
          ))}
          <Button
            variant="outline"
            type="button"
            size="sm"
            icon="plus"
            disabledReason={
              extraParams.fields.length >= OAUTH2_MAX_EXTRA_PARAMS
                ? `You can add up to ${OAUTH2_MAX_EXTRA_PARAMS} parameters`
                : undefined
            }
            onClick={() => extraParams.append({ key: "", value: "" })}
          >
            Add Parameter
          </Button>
        </Stack>
      </ProviderGroup>
    </>
  );
}

const commonFields = {
  ttlDescription:
    "TTLs must fit within the token lifetime the authorization server reports, if any."
};

export const oauth2FlowProvider = defineFlowProvider({
  provider: DynamicSecretProviders.OAuth2,
  label: "OAuth 2.0",
  schema: oauth2CreateFormSchema,
  getDefaultValues: getOAuth2CreateDefaultValues,
  toPayload: getOAuth2CreatePayload,
  Renderer: OAuth2Fields,
  commonFields,
  submitLabel: "Submit",
  edit: {
    schema: oauth2EditFormSchema,
    getDefaultValues: getOAuth2EditDefaultValues,
    toPayload: getOAuth2EditPayload,
    commonFields,
    submitLabel: "Submit",
    successMessage: "Successfully updated dynamic secret"
  }
});
