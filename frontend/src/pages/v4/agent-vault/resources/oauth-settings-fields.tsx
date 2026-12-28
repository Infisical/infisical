import { type ReactNode } from "react";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger
} from "@infisical/cipher/ui/accordion";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, InlineGrow, Stack } from "@infisical/cipher/ui/layout";
import { Select } from "@infisical/cipher/ui/select";
import { CopyButton } from "@infisical/cipher/ui/sensitive-editor";
import { SmallText } from "@infisical/cipher/ui/text";

import {
  hasCommaSeparatedScope,
  OAUTH_AUTH_METHOD_LABELS,
  type TOAuthVariableFormValues
} from "@app/components/agent-vault/oauthVariableForm";
import { AgentVaultOauthClientAuthMethod } from "@app/hooks/api/agentVault/enums";

export const OAUTH_SETTINGS_ADVANCED = "advanced";
const AUTOMATIC = "automatic";
const OWN_APP = "own";

export type TOAuthSettingsErrors = Partial<Record<keyof TOAuthVariableFormValues, string>>;

export const OAUTH_SETTINGS_ADVANCED_FIELDS: (keyof TOAuthVariableFormValues)[] = [
  "authorizationEndpoint",
  "tokenEndpoint",
  "issuer",
  "tokenEndpointAuthMethod",
  "clientName",
  "redirectUri"
];

/** The client fields automatic setup leaves empty. */
export const AUTOMATIC_SETUP_CLEARED: Partial<TOAuthVariableFormValues> = {
  clientId: "",
  clientSecret: "",
  tokenEndpointAuthMethod: ""
};

/** The provider, client and scopes an OAuth sign-in uses, shared by OAuth variables and a service's own sign-in. */
export const OAuthSettingsFields = ({
  values,
  errors,
  onChange,
  isOwnApp,
  onOwnAppChange,
  advanced,
  onAdvancedChange,
  disabled,
  registerUri,
  hasStoredSecret,
  serverUrlPlaceholder,
  serverUrlDescription,
  showServerUrl = true,
  showRedirectUri = true
}: {
  values: TOAuthVariableFormValues;
  errors: TOAuthSettingsErrors;
  onChange: <K extends keyof TOAuthVariableFormValues>(
    field: K,
    value: TOAuthVariableFormValues[K]
  ) => void;
  isOwnApp: boolean;
  onOwnAppChange: (isOwnApp: boolean) => void;
  advanced: string;
  onAdvancedChange: (value: string) => void;
  disabled: boolean;
  registerUri: string;
  hasStoredSecret: boolean;
  serverUrlPlaceholder?: string;
  serverUrlDescription?: ReactNode;
  // An MCP service discovers from its own server URL.
  showServerUrl?: boolean;
  // A sign-in each member makes always finishes on Infisical's callback page.
  showRedirectUri?: boolean;
}) => {
  const hasManualEndpoint = Boolean(
    values.authorizationEndpoint.trim() || values.tokenEndpoint.trim()
  );
  const isAppRedirect = Boolean(values.redirectUri.trim());
  return (
    <>
      {showServerUrl && (
        <Field
          label="Server URL"
          name="serverUrl"
          description={serverUrlDescription}
          error={errors.serverUrl}
        >
          <Input
            value={values.serverUrl}
            placeholder={serverUrlPlaceholder}
            autoComplete="off"
            spellCheck={false}
            invalid={Boolean(errors.serverUrl)}
            disabled={disabled}
            onChange={(event) => onChange("serverUrl", event.target.value)}
          />
        </Field>
      )}
      <Field
        label="Scopes"
        name="scopes"
        optional
        description={
          hasCommaSeparatedScope(values.scopes)
            ? "Separate scopes with spaces, not commas."
            : "Separate scopes with spaces. Leave empty to use the server's default scopes."
        }
        error={errors.scopes}
      >
        <Input
          value={values.scopes}
          placeholder="read write"
          autoComplete="off"
          spellCheck={false}
          invalid={Boolean(errors.scopes)}
          disabled={disabled}
          onChange={(event) => onChange("scopes", event.target.value)}
        />
      </Field>
      <Field
        label="OAuth app"
        description={
          hasManualEndpoint
            ? "Clear the authorization and token URLs to use automatic setup."
            : undefined
        }
      >
        <Select
          label="OAuth app"
          value={isOwnApp ? OWN_APP : AUTOMATIC}
          disabled={disabled}
          options={[
            { value: AUTOMATIC, label: "Automatic setup", disabled: hasManualEndpoint },
            { value: OWN_APP, label: "Your own OAuth app" }
          ]}
          onChange={(value) => onOwnAppChange(value === OWN_APP)}
        />
      </Field>
      {isOwnApp && (
        <>
          <Field label="Redirect URI" description="Add this as a redirect URI in your OAuth app.">
            <Inline gap={8}>
              <InlineGrow>
                <Input mono readOnly value={registerUri} aria-label="Redirect URI" />
              </InlineGrow>
              <CopyButton value={registerUri} label="Copy redirect URI" iconOnly />
            </Inline>
          </Field>
          <Inline gap={12} align="start" wrap>
            <InlineGrow>
              <Field label="Client ID" name="clientId" error={errors.clientId}>
                <Input
                  mono
                  maxLength={2048}
                  autoComplete="off"
                  spellCheck={false}
                  value={values.clientId}
                  invalid={Boolean(errors.clientId)}
                  disabled={disabled}
                  onChange={(event) => onChange("clientId", event.target.value)}
                />
              </Field>
            </InlineGrow>
            <InlineGrow>
              <Field label="Client secret" name="clientSecret" optional error={errors.clientSecret}>
                <Input
                  type="password"
                  maxLength={4096}
                  autoComplete="new-password"
                  placeholder={hasStoredSecret ? "Leave blank to keep the saved secret" : undefined}
                  value={values.clientSecret}
                  invalid={Boolean(errors.clientSecret)}
                  disabledReason={
                    isAppRedirect
                      ? "Send the client secret when you start the sign-in through the API."
                      : undefined
                  }
                  disabled={disabled}
                  onChange={(event) => onChange("clientSecret", event.target.value)}
                />
              </Field>
            </InlineGrow>
          </Inline>
        </>
      )}
      <Accordion type="single" collapsible value={advanced} onValueChange={onAdvancedChange}>
        <AccordionItem value={OAUTH_SETTINGS_ADVANCED}>
          <AccordionTrigger>Advanced OAuth options</AccordionTrigger>
          <AccordionContent>
            <Stack gap={16}>
              <SmallText muted>
                Set the authorization and token URLs only for a server Infisical can&apos;t
                discover. Both are then required, with a client ID and at least one scope.
              </SmallText>
              <Field
                label="Authorization URL"
                name="authorizationEndpoint"
                error={errors.authorizationEndpoint}
              >
                <Input
                  value={values.authorizationEndpoint}
                  placeholder="https://auth.example.com/authorize"
                  autoComplete="off"
                  spellCheck={false}
                  invalid={Boolean(errors.authorizationEndpoint)}
                  disabled={disabled}
                  onChange={(event) => onChange("authorizationEndpoint", event.target.value)}
                />
              </Field>
              <Field label="Token URL" name="tokenEndpoint" error={errors.tokenEndpoint}>
                <Input
                  value={values.tokenEndpoint}
                  placeholder="https://auth.example.com/token"
                  autoComplete="off"
                  spellCheck={false}
                  invalid={Boolean(errors.tokenEndpoint)}
                  disabled={disabled}
                  onChange={(event) => onChange("tokenEndpoint", event.target.value)}
                />
              </Field>
              <Field
                label="Issuer"
                name="issuer"
                optional
                description="Defaults to the authorization URL's origin."
                error={errors.issuer}
              >
                <Input
                  value={values.issuer}
                  placeholder="https://auth.example.com"
                  autoComplete="off"
                  spellCheck={false}
                  invalid={Boolean(errors.issuer)}
                  disabled={disabled}
                  onChange={(event) => onChange("issuer", event.target.value)}
                />
              </Field>
              {isOwnApp ? (
                <Field
                  label="Token auth method"
                  name="tokenEndpointAuthMethod"
                  description="How the client authenticates to the token URL."
                  error={errors.tokenEndpointAuthMethod}
                >
                  <Select
                    label="Token auth method"
                    value={values.tokenEndpointAuthMethod || AUTOMATIC}
                    invalid={Boolean(errors.tokenEndpointAuthMethod)}
                    disabled={disabled}
                    options={[
                      { value: AUTOMATIC, label: "Automatic" },
                      ...Object.values(AgentVaultOauthClientAuthMethod).map((method) => ({
                        value: method,
                        label: OAUTH_AUTH_METHOD_LABELS[method]
                      }))
                    ]}
                    onChange={(value) =>
                      onChange(
                        "tokenEndpointAuthMethod",
                        value === AUTOMATIC ? "" : (value as AgentVaultOauthClientAuthMethod)
                      )
                    }
                  />
                </Field>
              ) : (
                <Field
                  label="Client name"
                  name="clientName"
                  optional
                  description="The name the server shows when it asks to approve the sign-in. Defaults to the project's name."
                  error={errors.clientName}
                >
                  <Input
                    value={values.clientName}
                    maxLength={128}
                    autoComplete="off"
                    invalid={Boolean(errors.clientName)}
                    disabled={disabled}
                    onChange={(event) => onChange("clientName", event.target.value)}
                  />
                </Field>
              )}
              {showRedirectUri && (
                <Field
                  label="Custom redirect URI"
                  name="redirectUri"
                  optional
                  description="Only for a sign-in your own app finishes. It can't then be started from here."
                  error={errors.redirectUri}
                >
                  <Input
                    value={values.redirectUri}
                    placeholder="https://app.example.com/oauth/callback"
                    autoComplete="off"
                    spellCheck={false}
                    invalid={Boolean(errors.redirectUri)}
                    disabled={disabled}
                    onChange={(event) => onChange("redirectUri", event.target.value)}
                  />
                </Field>
              )}
            </Stack>
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    </>
  );
};
