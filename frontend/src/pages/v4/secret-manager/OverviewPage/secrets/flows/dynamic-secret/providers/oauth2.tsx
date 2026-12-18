import { Controller, useFieldArray, useFormContext, useWatch } from "react-hook-form";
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
import { DYNAMIC_SECRET_OAUTH_CALLBACK_PATH } from "@app/components/dynamic-secrets/oauthConnection";
import {
  DynamicSecretProviders,
  OAuth2ClientAuthMethod,
  OAuth2GrantType
} from "@app/hooks/api/dynamicSecret/types";

import { fieldError, ProviderFields, ProviderGroup } from "../fields";
import { defineFlowProvider, type DynamicSecretRendererProps } from "../types";

const getConnectionFields = (
  mode: DynamicSecretRendererProps["mode"],
  grantType: OAuth2GrantType
): TDynamicSecretProviderField<TOAuth2CreateFormValues>[] => {
  const isAuthorizationCode = grantType === OAuth2GrantType.AuthorizationCode;
  let scopeDescription = "Space-separated. Leave blank for the client's default scopes.";
  if (isAuthorizationCode)
    scopeDescription =
      mode === "edit"
        ? "Space-separated scopes users approve when they connect. If you change them, every connected user has to connect again before their next lease."
        : "Space-separated scopes users approve when they connect. Leave blank for the provider's default scopes.";

  const fields: TDynamicSecretProviderField<TOAuth2CreateFormValues>[] = [
    {
      name: "inputs.grantType",
      type: "select",
      label: "Grant Type",
      description: isAuthorizationCode
        ? `Each user connects their own account once and gets tokens that act as them. In the OAuth app, register ${window.location.origin}${DYNAMIC_SECRET_OAUTH_CALLBACK_PATH} as a redirect URI and allow it to issue refresh tokens (some providers call this offline access).`
        : "Each lease requests a new access token for the client itself.",
      options: [
        { label: "Client Credentials", value: OAuth2GrantType.ClientCredentials },
        { label: "Authorization Code (User Tokens)", value: OAuth2GrantType.AuthorizationCode }
      ]
    },
    ...(isAuthorizationCode
      ? [
          {
            name: "inputs.authorizationUrl",
            type: "text",
            label: "Authorization URL",
            placeholder: "https://auth.example.com/oauth2/authorize",
            description: "Where users approve access when they connect their account."
          } as const
        ]
      : []),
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
      description: isAuthorizationCode
        ? "RFC 7009 endpoint called to revoke a user's tokens when their connection is deleted."
        : "RFC 7009 endpoint called to revoke each lease's token when the lease ends."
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
      description: scopeDescription
    }
  ];

  if (mode !== "edit") return fields;
  return fields.map((field) =>
    field.name === "inputs.clientAuth.clientSecret"
      ? {
          ...field,
          placeholder: "••••••••",
          isOptional: true,
          description: "Leave blank to keep the current client secret."
        }
      : field
  );
};

function OAuth2Fields({ mode }: Pick<DynamicSecretRendererProps, "mode">) {
  const { control } = useFormContext<TOAuth2CreateFormValues>();
  const extraParams = useFieldArray({ control, name: "inputs.extraParams" });
  const grantType = useWatch({ control, name: "inputs.grantType" });

  return (
    <>
      <ProviderGroup id="oauth2-configuration">
        <ProviderFields fields={getConnectionFields(mode, grantType)} />
      </ProviderGroup>

      <ProviderGroup
        id="oauth2-extra-params"
        surface
        title="Extra Parameters"
        description={
          grantType === OAuth2GrantType.AuthorizationCode
            ? "Sent with each token request, such as audience or resource."
            : "Sent with the token request, such as audience or resource."
        }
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
