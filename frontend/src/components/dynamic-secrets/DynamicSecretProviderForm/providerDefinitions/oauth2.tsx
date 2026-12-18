import { Controller, useFieldArray, useFormContext, useWatch } from "react-hook-form";
import { PlusIcon, Trash2Icon } from "lucide-react";

import { DYNAMIC_SECRET_OAUTH_CALLBACK_PATH } from "@app/components/dynamic-secrets/oauthConnection";
import { Button, Field, FieldError, FieldLabel, IconButton, Input } from "@app/components/v3";
import {
  DynamicSecretProviders,
  OAuth2ClientAuthMethod,
  OAuth2GrantType
} from "@app/hooks/api/dynamicSecret/types";

import { DynamicSecretProviderFields } from "../DynamicSecretProviderFields";
import { DynamicSecretProviderGroup } from "../DynamicSecretProviderGroup";
import {
  defineDynamicSecretProvider,
  TDynamicSecretProviderCommonFields,
  TDynamicSecretProviderField,
  TDynamicSecretProviderRendererProps
} from "../types";
import {
  getOAuth2CreateDefaultValues,
  getOAuth2CreatePayload,
  getOAuth2EditDefaultValues,
  getOAuth2EditPayload,
  OAUTH2_CUSTOM_RENDERER_REASONS,
  OAUTH2_MAX_EXTRA_PARAMS,
  oauth2CreateFormSchema,
  oauth2EditFormSchema,
  TOAuth2EditFormValues
} from "./oauth2Contract";

const getConnectionFields = (
  mode: TDynamicSecretProviderRendererProps["mode"],
  grantType: OAuth2GrantType
) => {
  const isAuthorizationCode = grantType === OAuth2GrantType.AuthorizationCode;
  let scopeDescription = "Space-separated scopes. Leave blank to use the client's default scopes.";
  if (isAuthorizationCode) {
    scopeDescription =
      mode === "edit"
        ? "Space-separated scopes users approve when they connect their account. If you change them, every connected user has to connect again before their next lease."
        : "Space-separated scopes users approve when they connect their account. Leave blank to use the provider's default scopes.";
  }

  return [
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
            description:
              "The authorization server's endpoint where users approve access when they connect their account."
          } as const
        ]
      : []),
    {
      name: "inputs.tokenUrl",
      type: "text",
      label: "Token URL",
      placeholder: "https://auth.example.com/oauth2/token",
      description: "The authorization server's OAuth 2.0 token endpoint."
    },
    {
      name: "inputs.revocationUrl",
      type: "text",
      label: "Revocation URL",
      placeholder: "https://auth.example.com/oauth2/revoke",
      description: isAuthorizationCode
        ? "The RFC 7009 endpoint Infisical calls to revoke a user's tokens when their connection is deleted."
        : "The RFC 7009 endpoint Infisical calls to revoke each lease's access token when the lease ends."
    },
    {
      name: "inputs.clientAuth.method",
      type: "select",
      label: "Client Authentication",
      description:
        "How Infisical sends the client credentials to the token and revocation endpoints.",
      options: [
        {
          label: "HTTP Basic Header",
          value: OAuth2ClientAuthMethod.ClientSecretBasic
        },
        {
          label: "Request Body",
          value: OAuth2ClientAuthMethod.ClientSecretPost
        }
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
      placeholder: mode === "edit" ? "••••••••" : "Enter OAuth 2.0 client secret",
      autoComplete: "new-password",
      layout: "half",
      ...(mode === "edit"
        ? { isOptional: true, description: "Leave blank to keep the current client secret." }
        : {})
    },
    {
      name: "inputs.scope",
      type: "text",
      label: "Scope",
      placeholder: "read:orders write:orders",
      isOptional: true,
      description: scopeDescription
    }
  ] satisfies readonly TDynamicSecretProviderField<TOAuth2EditFormValues>[];
};

const OAuth2Fields = ({ mode }: TDynamicSecretProviderRendererProps) => {
  const { control } = useFormContext<TOAuth2EditFormValues>();
  const extraParams = useFieldArray({ control, name: "inputs.extraParams" });
  const grantType = useWatch({ control, name: "inputs.grantType" });

  return (
    <>
      <DynamicSecretProviderGroup id="oauth2-configuration" presentation="panel">
        <DynamicSecretProviderFields<TOAuth2EditFormValues>
          fields={getConnectionFields(mode, grantType)}
        />
      </DynamicSecretProviderGroup>

      <DynamicSecretProviderGroup
        id="oauth2-extra-params"
        presentation="panel"
        surface
        title="Extra Parameters"
        description={
          grantType === OAuth2GrantType.AuthorizationCode
            ? "Additional form parameters sent with each token request, such as audience or resource."
            : "Additional form parameters sent with the token request, such as audience or resource."
        }
      >
        <div className="flex flex-col gap-3">
          {extraParams.fields.map(({ id }, index) => (
            <div
              key={id}
              className="grid grid-cols-1 items-start gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]"
            >
              {(["key", "value"] as const).map((part) => (
                <Controller
                  key={part}
                  control={control}
                  name={`inputs.extraParams.${index}.${part}`}
                  render={({ field, fieldState: { error } }) => {
                    const inputId = `oauth2-extra-param-${index}-${part}`;
                    const errorId = `${inputId}-error`;

                    return (
                      <Field data-invalid={Boolean(error)}>
                        <FieldLabel htmlFor={inputId}>
                          {part === "key" ? "Name" : "Value"}
                        </FieldLabel>
                        <Input
                          {...field}
                          id={inputId}
                          placeholder={part === "key" ? "audience" : "https://api.example.com"}
                          isError={Boolean(error)}
                          aria-describedby={error ? errorId : undefined}
                        />
                        {error?.message && <FieldError id={errorId}>{error.message}</FieldError>}
                      </Field>
                    );
                  }}
                />
              ))}
              <div className="flex flex-col gap-2">
                <FieldLabel className="pointer-events-none invisible select-none" aria-hidden>
                  &nbsp;
                </FieldLabel>
                <IconButton
                  type="button"
                  variant="outline"
                  aria-label={`Remove parameter ${index + 1}`}
                  onClick={() => extraParams.remove(index)}
                >
                  <Trash2Icon />
                </IconButton>
              </div>
            </div>
          ))}
          <Button
            type="button"
            size="sm"
            className="self-start"
            isDisabled={extraParams.fields.length >= OAUTH2_MAX_EXTRA_PARAMS}
            onClick={() => extraParams.append({ key: "", value: "" })}
          >
            <PlusIcon />
            Add Parameter
          </Button>
        </div>
      </DynamicSecretProviderGroup>
    </>
  );
};

const oauth2CommonFields: TDynamicSecretProviderCommonFields = {
  ttlDescription:
    "TTLs must fit within the token lifetime the authorization server sets. They aren't checked if the server doesn't report a lifetime."
};

export const oauth2DynamicSecretProvider = defineDynamicSecretProvider({
  provider: DynamicSecretProviders.OAuth2,
  label: "OAuth 2.0",
  customRenderer: {
    reasons: OAUTH2_CUSTOM_RENDERER_REASONS,
    Component: OAuth2Fields
  },
  create: {
    schema: oauth2CreateFormSchema,
    getDefaultValues: getOAuth2CreateDefaultValues,
    toPayload: getOAuth2CreatePayload,
    commonFields: oauth2CommonFields,
    submitLabel: "Submit"
  },
  edit: {
    schema: oauth2EditFormSchema,
    getDefaultValues: getOAuth2EditDefaultValues,
    toPayload: getOAuth2EditPayload,
    commonFields: oauth2CommonFields,
    submitLabel: "Submit",
    successMessage: "Successfully updated dynamic secret"
  }
});
