import { ReactNode, useEffect, useId, useState } from "react";
import { Controller, FieldValues, get, useFormContext, useWatch } from "react-hook-form";

import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  CopyButton,
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@app/components/v3";
import { AgentVaultOauthClientAuthMethod } from "@app/hooks/api/agentVault";

import { ClientSecretInput } from "./ClientSecretInput";
import { OAuthAppSelect } from "./OAuthAppSelect";
import {
  hasCommaSeparatedScope,
  OAUTH_AUTH_METHOD_LABELS,
  TOAuthVariableFormValues
} from "./oauthVariableForm";

const ADVANCED_ITEM = "advanced";
const AUTOMATIC_AUTH_METHOD = "automatic";

/** Where the OAuth settings sit in the form: at its root, or under one key. */
export type TOAuthSettingsPrefix = "" | "oauthSettings.";

// The resource has no field: it is set only through the API.
type TField = Exclude<keyof TOAuthVariableFormValues, "resource">;

const ADVANCED_FIELDS: TField[] = [
  "authorizationEndpoint",
  "tokenEndpoint",
  "issuer",
  "tokenEndpointAuthMethod",
  "clientName",
  "redirectUri"
];

/**
 * Which of the settings fields show: the admin's own OAuth app, and the Advanced OAuth Options. A sign-in that finds it needs
 * either one opens it through the returned setters.
 */
export const useOAuthSettingsLayout = (prefix: TOAuthSettingsPrefix) => {
  const {
    control,
    getValues,
    setValue,
    formState: { errors }
  } = useFormContext<FieldValues>();
  const name = (field: TField) => `${prefix}${field}`;
  const [authorizationEndpoint, tokenEndpoint] = useWatch({
    control,
    name: [name("authorizationEndpoint"), name("tokenEndpoint")]
  }) as [string, string];

  const [isOwnAppChosen, setIsOwnApp] = useState(() =>
    Boolean((getValues(name("clientId")) as string).trim())
  );
  // Endpoints set by hand need a client ID, so its field shows as soon as one is typed, and stays once it was.
  const hasManualEndpoint = Boolean(authorizationEndpoint.trim() || tokenEndpoint.trim());
  const isOwnApp = isOwnAppChosen || hasManualEndpoint;
  useEffect(() => {
    if (hasManualEndpoint) setIsOwnApp(true);
  }, [hasManualEndpoint]);

  const [openItem, setOpenItem] = useState(() =>
    ["authorizationEndpoint", "tokenEndpoint", "redirectUri", "tokenEndpointAuthMethod"].some(
      (field) => getValues(name(field as TField))
    )
      ? ADVANCED_ITEM
      : ""
  );
  // Its fields unmount while it is closed, so an error on one would otherwise never show.
  const hasAdvancedError = ADVANCED_FIELDS.some((field) => Boolean(get(errors, name(field))));
  useEffect(() => {
    if (hasAdvancedError) setOpenItem(ADVANCED_ITEM);
  }, [hasAdvancedError]);

  const switchToAutomaticSetup = () => {
    setIsOwnApp(false);
    (["clientId", "clientSecret", "tokenEndpointAuthMethod"] as const).forEach((field) =>
      setValue(name(field), "", { shouldDirty: true })
    );
  };

  return {
    isOwnApp,
    hasManualEndpoint,
    setOwnApp: setIsOwnApp,
    openItem,
    setOpenItem,
    showOwnApp: () => setIsOwnApp(true),
    showAdvanced: () => setOpenItem(ADVANCED_ITEM),
    switchToAutomaticSetup
  };
};

type Props = {
  prefix: TOAuthSettingsPrefix;
  layout: ReturnType<typeof useOAuthSettingsLayout>;
  /** Hides the choice of app while a sign-in is under way. */
  isWaiting: boolean;
  /** The redirect URI to register in the admin's own OAuth app. */
  registerUri: string;
  hasStoredSecret: boolean;
  serverUrlPlaceholder?: string;
  serverUrlDescription?: ReactNode;
  /** Off for an MCP service, whose sign-in is for its own server URL. */
  showServerUrl?: boolean;
  /** Off while each member signs in: they always finish on Infisical's callback page. */
  showRedirectUri?: boolean;
};

/** The provider, client and scopes an OAuth sign-in uses, shared by OAuth variables and a service's own sign-in. */
export const OAuthSettingsFields = ({
  prefix,
  layout,
  isWaiting,
  registerUri,
  hasStoredSecret,
  serverUrlPlaceholder,
  serverUrlDescription,
  showServerUrl = true,
  showRedirectUri = true
}: Props) => {
  const {
    control,
    register,
    formState: { errors }
  } = useFormContext<FieldValues>();
  const name = (field: TField) => `${prefix}${field}`;
  const errorOf = (field: TField) =>
    (get(errors, name(field)) as { message?: string } | undefined)?.message;
  const [scopes, redirectUri] = useWatch({
    control,
    name: [name("scopes"), name("redirectUri")]
  }) as [string, string];
  const isAppRedirect = Boolean(redirectUri.trim());
  const { isOwnApp, hasManualEndpoint, openItem, setOpenItem } = layout;
  const ids: Record<TField | "registerUri", string> = {
    serverUrl: useId(),
    scopes: useId(),
    clientId: useId(),
    clientSecret: useId(),
    registerUri: useId(),
    authorizationEndpoint: useId(),
    tokenEndpoint: useId(),
    issuer: useId(),
    tokenEndpointAuthMethod: useId(),
    clientName: useId(),
    redirectUri: useId()
  };

  const textField = (
    field: TField,
    label: string,
    { placeholder, description }: { placeholder?: string; description?: ReactNode } = {}
  ) => (
    <Field>
      <FieldLabel htmlFor={ids[field]}>{label}</FieldLabel>
      <FieldContent>
        <Input
          {...register(name(field))}
          id={ids[field]}
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
          isError={Boolean(errorOf(field))}
        />
        {description && <FieldDescription>{description}</FieldDescription>}
        <FieldError>{errorOf(field)}</FieldError>
      </FieldContent>
    </Field>
  );

  return (
    <>
      {showServerUrl &&
        textField("serverUrl", "Server URL", {
          placeholder: serverUrlPlaceholder,
          description: serverUrlDescription
        })}

      <Field>
        <FieldLabel htmlFor={ids.scopes}>Scopes (optional)</FieldLabel>
        <FieldContent>
          <Input
            {...register(name("scopes"))}
            id={ids.scopes}
            placeholder="read write"
            autoComplete="off"
            spellCheck={false}
            isError={Boolean(errorOf("scopes"))}
          />
          {hasCommaSeparatedScope(scopes) ? (
            <FieldDescription className="text-warning">
              Separate scopes with spaces.
            </FieldDescription>
          ) : (
            <FieldDescription>
              Separate scopes with spaces. Leave empty to use the server&apos;s or provider&apos;s
              default scopes.
            </FieldDescription>
          )}
          <FieldError>{errorOf("scopes")}</FieldError>
        </FieldContent>
      </Field>

      {!isWaiting && (
        <OAuthAppSelect
          isOwnApp={isOwnApp}
          onChange={(own) => (own ? layout.showOwnApp() : layout.switchToAutomaticSetup())}
          isAutomaticDisabled={hasManualEndpoint}
        />
      )}

      {isOwnApp && (
        <div className="flex flex-col gap-4">
          <Field>
            <FieldLabel htmlFor={ids.registerUri}>Redirect URI</FieldLabel>
            <FieldContent>
              <InputGroup>
                <InputGroupInput id={ids.registerUri} readOnly value={registerUri} />
                <InputGroupAddon align="inline-end">
                  <CopyButton value={registerUri} ariaLabel="Copy redirect URI" />
                </InputGroupAddon>
              </InputGroup>
              <FieldDescription>Add this as a redirect URI in your OAuth app.</FieldDescription>
            </FieldContent>
          </Field>
          <div className="flex flex-col gap-4 md:flex-row md:gap-3">
            <Field className="flex-1">
              <FieldLabel htmlFor={ids.clientId}>Client ID</FieldLabel>
              <FieldContent>
                <Input
                  {...register(name("clientId"))}
                  id={ids.clientId}
                  maxLength={2048}
                  autoComplete="off"
                  spellCheck={false}
                  isError={Boolean(errorOf("clientId"))}
                />
                <FieldError>{errorOf("clientId")}</FieldError>
              </FieldContent>
            </Field>
            <Field className="flex-1">
              <FieldLabel htmlFor={ids.clientSecret}>Client Secret (optional)</FieldLabel>
              <FieldContent>
                {isAppRedirect ? (
                  <>
                    <Input id={ids.clientSecret} type="password" value="" disabled readOnly />
                    <FieldDescription>
                      Send the client secret when you start the sign-in through the API.
                    </FieldDescription>
                  </>
                ) : (
                  <Controller
                    control={control}
                    name={name("clientSecret")}
                    render={({ field }) => (
                      <ClientSecretInput
                        {...field}
                        id={ids.clientSecret}
                        maxLength={4096}
                        placeholder={
                          hasStoredSecret ? "Leave blank to keep the saved secret" : undefined
                        }
                        isError={Boolean(errorOf("clientSecret"))}
                      />
                    )}
                  />
                )}
                <FieldError>{errorOf("clientSecret")}</FieldError>
              </FieldContent>
            </Field>
          </div>
        </div>
      )}

      <Accordion
        type="single"
        collapsible
        variant="ghost"
        value={openItem}
        onValueChange={setOpenItem}
      >
        <AccordionItem value={ADVANCED_ITEM}>
          <AccordionTrigger>Advanced OAuth Options</AccordionTrigger>
          <AccordionContent>
            <div className="flex flex-col gap-4">
              <p className="text-xs text-muted">
                Set the authorization and token URLs only for a server Infisical can&apos;t
                discover. Both are then required, with a client ID and at least one scope.
              </p>
              {textField("authorizationEndpoint", "Authorization URL", {
                placeholder: "https://auth.example.com/authorize"
              })}
              {textField("tokenEndpoint", "Token URL", {
                placeholder: "https://auth.example.com/token"
              })}
              {textField("issuer", "Issuer (optional)", {
                placeholder: "https://auth.example.com",
                description: "Defaults to the authorization URL's origin."
              })}
              {isOwnApp ? (
                <Controller
                  control={control}
                  name={name("tokenEndpointAuthMethod")}
                  render={({ field, fieldState }) => (
                    <Field>
                      <FieldLabel id={ids.tokenEndpointAuthMethod}>Token Auth Method</FieldLabel>
                      <FieldContent>
                        <Select
                          value={(field.value as string) || AUTOMATIC_AUTH_METHOD}
                          onValueChange={(value) =>
                            field.onChange(value === AUTOMATIC_AUTH_METHOD ? "" : value)
                          }
                        >
                          <SelectTrigger
                            aria-labelledby={ids.tokenEndpointAuthMethod}
                            className="w-full"
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent position="popper">
                            <SelectItem value={AUTOMATIC_AUTH_METHOD}>Automatic</SelectItem>
                            {Object.values(AgentVaultOauthClientAuthMethod).map((method) => (
                              <SelectItem key={method} value={method}>
                                {OAUTH_AUTH_METHOD_LABELS[method]}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        <FieldDescription>
                          How the client authenticates to the token URL.
                        </FieldDescription>
                        <FieldError>{fieldState.error?.message}</FieldError>
                      </FieldContent>
                    </Field>
                  )}
                />
              ) : (
                <Field>
                  <FieldLabel htmlFor={ids.clientName}>Client Name (optional)</FieldLabel>
                  <FieldContent>
                    <Input
                      {...register(name("clientName"))}
                      id={ids.clientName}
                      maxLength={128}
                      autoComplete="off"
                      isError={Boolean(errorOf("clientName"))}
                    />
                    <FieldDescription>
                      The name the server shows when it asks to approve the sign-in. Defaults to the
                      project&apos;s name.
                    </FieldDescription>
                    <FieldError>{errorOf("clientName")}</FieldError>
                  </FieldContent>
                </Field>
              )}
              {showRedirectUri &&
                textField("redirectUri", "Custom Redirect URI (optional)", {
                  placeholder: "https://app.example.com/oauth/callback",
                  description:
                    "Only for a sign-in your own app finishes. It can't then be started from here."
                })}
            </div>
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    </>
  );
};
