import { type ReactNode, useEffect, useRef, useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import { Button } from "@infisical/cipher/ui/button";
import { Field } from "@infisical/cipher/ui/field";
import { Item } from "@infisical/cipher/ui/item";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { Switch } from "@infisical/cipher/ui/switch";
import { SmallText, StatusText } from "@infisical/cipher/ui/text";
import { Tooltip } from "@infisical/cipher/ui/tooltip";

import {
  applySignInPrefill,
  buildOAuthVariableSettings,
  isOAuthVariableSignInChanged,
  oauthVariableFormIssues,
  type TOAuthVariableFormValues
} from "@app/components/agent-vault/oauthVariableForm";
import {
  defaultOAuthRedirectUri,
  hostOf,
  isMemberProvidedOAuthService,
  isOAuthAuthorizationMissing,
  isMemberSwitchBackToSaved,
  newOAuthAuthorizationId,
  OAUTH_OWN_APP_REQUIRED_ERROR,
  OAUTH_SIGN_IN_FAILED_REJECTION,
  oauthAuthorizedSettingsOf,
  oauthFormSettingsOf,
  oauthSettingsAfterMemberSwitch,
  storedOAuthCredential
} from "@app/components/agent-vault/service-sheet/serviceSchema";
import {
  AgentVaultOauthStatus,
  AgentVaultServiceType,
  AgentVaultVariableReferenceField
} from "@app/hooks/api/agentVault/enums";
import type {
  TAgentVaultOauthVariableSignInStart,
  TAgentVaultService
} from "@app/hooks/api/agentVault/types";

import { OAUTH_STATUS_TEXT } from "./agent-vault-utils";
import { useOAuthAuthorize } from "./oauth";
import {
  AUTOMATIC_SETUP_CLEARED,
  OAUTH_SETTINGS_ADVANCED,
  OAUTH_SETTINGS_ADVANCED_FIELDS,
  OAuthSettingsFields,
  type TOAuthSettingsErrors
} from "./oauth-settings-fields";
import type { TServiceFormApi } from "./service-form";

type TNotice = "registration" | "manual";
type TTone = "ok" | "warn" | "bad";

const STATUS_ICON = { ok: "check-c", warn: "alert", bad: "alert-c" } as const;

const scopeText = (scopes: string[]) => (scopes.length ? scopes.join(", ") : "None");

const SETTINGS_PREFIX = "oauthSettings.";

/**
 * An HTTP or MCP service's OAuth sign-in: the provider, client and scopes, and either an authorization that a save
 * then keeps, or a sign-in each member makes with them. The service can be saved before it is authorized.
 */
export const ServiceOAuthSignIn = ({
  projectId,
  service,
  api,
  onWaitingChange
}: {
  projectId: string;
  service?: TAgentVaultService;
  api: TServiceFormApi;
  onWaitingChange: (isWaiting: boolean) => void;
}) => {
  const { form, patch, err, setErrors } = api;
  const isMcp = form.serviceType === AgentVaultServiceType.Mcp;
  const mcpServerUrl = isMcp ? form.serverUrl.trim() : "";
  const isMemberProvided = form.memberProvidedFields.includes(
    AgentVaultVariableReferenceField.CredentialValue
  );
  const settings = form.oauthSettings;
  const errors = Object.fromEntries(
    (Object.keys(settings) as (keyof TOAuthVariableFormValues)[]).map((field) => [
      field,
      err(`${SETTINGS_PREFIX}${field}`)
    ])
  ) as TOAuthSettingsErrors;
  const hasManualEndpoint = Boolean(
    settings.authorizationEndpoint.trim() || settings.tokenEndpoint.trim()
  );
  const [isOwnAppChosen, setIsOwnApp] = useState(() => Boolean(settings.clientId.trim()));
  // A save the provider refused for want of a client of the admin's own.
  const isOwnAppRequiredBySave = Boolean(err(OAUTH_OWN_APP_REQUIRED_ERROR));
  const isOwnApp = isOwnAppChosen || hasManualEndpoint || isOwnAppRequiredBySave;
  const [advanced, setAdvanced] = useState(() =>
    settings.authorizationEndpoint ||
    settings.tokenEndpoint ||
    settings.redirectUri ||
    settings.tokenEndpointAuthMethod
      ? OAUTH_SETTINGS_ADVANCED
      : ""
  );
  const hasAdvancedError = OAUTH_SETTINGS_ADVANCED_FIELDS.some((field) => Boolean(errors[field]));
  useEffect(() => {
    if (hasAdvancedError) setAdvanced(OAUTH_SETTINGS_ADVANCED);
  }, [hasAdvancedError]);
  const [notice, setNotice] = useState<TNotice | null>(null);
  // What the sign-in was started with, so an edit made while it is open doesn't count as authorized.
  const startedWith = useRef("");

  const stored = storedOAuthCredential(service, mcpServerUrl);
  const storedSettings = stored?.settings ?? null;
  const isStoredConnected = Boolean(stored && stored.status !== AgentVaultOauthStatus.NotConnected);
  const isSignInChanged = Boolean(
    storedSettings && isOAuthVariableSignInChanged(storedSettings, settings)
  );
  const isNewlyAuthorized = Boolean(newOAuthAuthorizationId(form));
  const isServerUrlChanged = isOAuthAuthorizationMissing(form, service);

  const setSettings = (values: Partial<TOAuthVariableFormValues>) => {
    patch({ oauthSettings: { ...settings, ...values } });
    setErrors((current) => {
      const next = { ...current };
      Object.keys(values).forEach((field) => {
        next[`${SETTINGS_PREFIX}${field}`] = undefined;
      });
      return next;
    });
  };

  const {
    state,
    isWaiting,
    redirectUri: startRedirectUri,
    isOAuthAdvertised,
    authorizeWithSettings,
    cancel
  } = useOAuthAuthorize({
    onAuthorized: (authorization) => {
      setNotice(null);
      patch({
        oauthAuthorizationRejection: "",
        oauthAuthorizedSettings: startedWith.current,
        oauthScopes: authorization.scopes,
        oauthAuthorizationId: authorization.id
      });
    },
    onFailed: () => patch({ oauthAuthorizationRejection: OAUTH_SIGN_IN_FAILED_REJECTION })
  });

  useEffect(() => {
    onWaitingChange(isWaiting);
  }, [isWaiting, onWaitingChange]);
  useEffect(() => () => onWaitingChange(false), [onWaitingChange]);

  const changeMemberProvided = (isOn: boolean) => {
    cancel();
    setNotice(null);
    const nextSettings = oauthSettingsAfterMemberSwitch(service, isOn, settings);
    patch({
      memberProvidedFields: isOn ? [AgentVaultVariableReferenceField.CredentialValue] : [],
      oauthAuthorizationId: "",
      oauthAuthorizationRejection: "",
      oauthSettings: nextSettings
    });
    if (isMemberSwitchBackToSaved(service, isOn))
      setIsOwnApp(Boolean(nextSettings.clientId.trim()));
    setErrors({});
  };

  const applyNotReady = (start: TAgentVaultOauthVariableSignInStart) => {
    if (start.manualSetupRequired) {
      if (start.prefill) setSettings(applySignInPrefill(settings, start.prefill));
      setIsOwnApp(true);
      setAdvanced(OAUTH_SETTINGS_ADVANCED);
      setNotice("manual");
      return;
    }
    if (start.registrationRequired) {
      setIsOwnApp(true);
      setNotice("registration");
    }
  };

  // The popup has to open synchronously in this click, so the settings are checked here rather than on save.
  const handleAuthorize = () => {
    const issues = oauthVariableFormIssues(settings, { serverUrlOfService: isMcp });
    if (issues.length) {
      setErrors((current) => ({
        ...current,
        ...Object.fromEntries(
          issues.map(({ field, message }) => [`${SETTINGS_PREFIX}${field}`, message])
        )
      }));
      return;
    }
    const clientSecret = settings.clientId.trim() ? settings.clientSecret : "";
    startedWith.current = oauthAuthorizedSettingsOf(form);
    patch({ oauthAuthorizationId: "" });
    authorizeWithSettings(
      {
        projectId,
        serviceType: isMcp ? AgentVaultServiceType.Mcp : AgentVaultServiceType.Http,
        settings: buildOAuthVariableSettings(settings),
        ...(isMcp ? { serverUrl: mcpServerUrl } : {}),
        ...(service ? { serviceId: service.id } : {}),
        ...(clientSecret ? { clientSecret } : {})
      },
      applyNotReady
    );
  };

  const host = hostOf(
    isMcp ? mcpServerUrl : settings.serverUrl.trim() || settings.authorizationEndpoint.trim()
  );
  const isAppRedirect = !isMemberProvided && Boolean(settings.redirectUri.trim());
  const hasProvider = isMcp
    ? Boolean(mcpServerUrl)
    : Boolean(settings.serverUrl.trim() || settings.authorizationEndpoint.trim());
  const canStartSignIn = !isAppRedirect && hasProvider;
  const registerUri =
    (isMemberProvided ? "" : settings.redirectUri.trim()) ||
    startRedirectUri ||
    defaultOAuthRedirectUri();
  const savedClientId = isMemberProvided
    ? oauthFormSettingsOf(isMemberProvidedOAuthService(service) ? service : null).clientId
    : (storedSettings?.clientId ?? "");
  const hasStoredSecret =
    Boolean(savedClientId) &&
    settings.clientId.trim() === savedClientId &&
    (isMemberProvided || !isSignInChanged);

  const status = ((): { title: string; tone?: TTone; detail: ReactNode } => {
    if (state.status === "failed")
      return {
        title: "Couldn't authorize",
        tone: "bad",
        detail:
          stored && isStoredConnected && isSignInChanged
            ? `${state.message} The sign-in settings changed, so saving signs the service out.`
            : state.message
      };
    if (isNewlyAuthorized)
      return {
        title: isStoredConnected ? "Reauthorized" : "Authorized",
        tone: "ok",
        detail: <SmallText muted>Scopes: {scopeText(form.oauthScopes)}</SmallText>
      };
    if (isWaiting)
      // The saved login keeps working until the new one replaces it.
      return {
        title:
          OAUTH_STATUS_TEXT[
            stored && isStoredConnected ? stored.status : AgentVaultOauthStatus.NotConnected
          ],
        detail: "Continue in the window that opened."
      };
    if (isServerUrlChanged)
      return {
        title: "Authorize again",
        tone: "warn",
        detail:
          "The server URL changed, so authorize the server again. Its sign-in is for the old URL."
      };
    if (isAppRedirect && !isStoredConnected)
      return {
        title: OAUTH_STATUS_TEXT[AgentVaultOauthStatus.NotConnected],
        detail: "Sign in from your app. Its redirect URI finishes the sign-in there."
      };
    if (stored && isStoredConnected && isSignInChanged)
      return {
        title: "Saving signs the service out",
        tone: "warn",
        detail:
          "The sign-in settings changed, so the current authorization stops working. Authorize again, or save and authorize later."
      };
    if (!stored || !isStoredConnected)
      return {
        title: OAUTH_STATUS_TEXT[AgentVaultOauthStatus.NotConnected],
        detail:
          "Sessions can't use this service until it is authorized. You can save it first and authorize it later."
      };
    const granted = new Set(stored.grantedScopes);
    const requested = stored.requiredScopes.filter((scope) => !granted.has(scope));
    const scopes = (
      <Stack gap={2}>
        <SmallText muted>Scopes: {scopeText(stored.grantedScopes)}</SmallText>
        {requested.length > 0 && <SmallText muted>Requested: {requested.join(", ")}</SmallText>}
      </Stack>
    );
    if (stored.status === AgentVaultOauthStatus.NeedsReauthorization)
      return {
        title: OAUTH_STATUS_TEXT[stored.status],
        tone: "bad",
        detail: stored.lastError ?? `${host} no longer accepts this authorization.`
      };
    if (stored.status === AgentVaultOauthStatus.NeedsAdditionalScopes)
      return {
        title: OAUTH_STATUS_TEXT[stored.status],
        tone: "warn",
        detail: (
          <Stack gap={2}>
            <SmallText muted>
              An agent requested scopes that aren&apos;t granted yet. Reauthorize to add them.
            </SmallText>
            {scopes}
          </Stack>
        )
      };
    return {
      title: OAUTH_STATUS_TEXT[stored.status],
      tone: "ok",
      detail: (
        <Stack gap={2}>
          {stored.lastError && (
            <Tooltip content={stored.lastError}>
              <SmallText muted tabIndex={0}>
                The last token refresh failed.
              </SmallText>
            </Tooltip>
          )}
          {scopes}
        </Stack>
      )
    };
  })();

  const isProblem =
    state.status === "failed" ||
    (!isNewlyAuthorized && stored?.status !== AgentVaultOauthStatus.Connected);
  let authorizeLabel = "Authorize";
  if (state.status === "failed") authorizeLabel = "Try again";
  else if (isNewlyAuthorized || (isStoredConnected && !isSignInChanged))
    authorizeLabel = "Reauthorize";

  let authorizeAction: ReactNode = null;
  if (isWaiting)
    authorizeAction = (
      <Inline gap={8}>
        <Button
          type="button"
          variant="outline"
          size="sm"
          loading
          loadingLabel="Waiting for sign-in"
        >
          {authorizeLabel}
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={cancel}>
          Cancel
        </Button>
      </Inline>
    );
  else if (!isAppRedirect)
    authorizeAction = (
      <Button
        type="button"
        variant={isProblem ? "primary" : "outline"}
        size="sm"
        disabledReason={(() => {
          if (canStartSignIn) return undefined;
          return isMcp
            ? "Enter the server URL on the Details step first."
            : "Enter the server URL, or the authorization and token URLs under Advanced OAuth options.";
        })()}
        onClick={handleAuthorize}
      >
        {authorizeLabel}
      </Button>
    );

  return (
    <>
      <Switch
        label="Each member connects their own account"
        description={
          isMemberProvided
            ? "A session uses the account of whoever started it, or of the user it was started on behalf of. Members connect from the Services page."
            : "Every session uses the account you authorize here."
        }
        checked={isMemberProvided}
        disabled={isWaiting}
        onChange={changeMemberProvided}
      />
      <OAuthSettingsFields
        values={settings}
        errors={errors}
        onChange={(field, value) => setSettings({ [field]: value })}
        isOwnApp={isOwnApp}
        onOwnAppChange={(own) => {
          setIsOwnApp(own);
          if (!own) setSettings(AUTOMATIC_SETUP_CLEARED);
        }}
        advanced={advanced}
        onAdvancedChange={setAdvanced}
        disabled={isWaiting}
        registerUri={registerUri}
        hasStoredSecret={hasStoredSecret}
        showServerUrl={!isMcp}
        showRedirectUri={!isMemberProvided}
        serverUrlPlaceholder="https://api.example.com"
        serverUrlDescription="The API's server or its sign-in provider. Infisical finds the sign-in endpoints from it."
      />
      {isMemberProvided && err("oauthAuthorizationId") && (
        <Alert tone="bad" title="Members can't sign in with these settings">
          {err("oauthAuthorizationId")}
        </Alert>
      )}
      {!isMemberProvided && (
        <Field label="Authorization" error={err("oauthAuthorizationId")}>
          <Stack gap={12}>
            {notice === "registration" && !isWaiting && isOAuthAdvertised && (
              <Alert tone="warn" title={`${host} needs your own OAuth app`}>
                It doesn&apos;t let Infisical register a client. Enter your OAuth app&apos;s client
                ID and secret, then authorize again.
              </Alert>
            )}
            {notice === "registration" && !isWaiting && !isOAuthAdvertised && (
              <Alert tone="warn" title={`${host} doesn't look like it uses OAuth`}>
                It answered, but sent no OAuth challenge and serves no OAuth metadata. Check the
                server URL. If the server does use OAuth, enter your OAuth app&apos;s client ID and
                secret, then authorize again.
              </Alert>
            )}
            {notice === "manual" && !isWaiting && (
              <Alert tone="warn" title={`Check ${host}'s sign-in endpoints`}>
                Infisical couldn&apos;t confirm them, so they are filled in under Advanced OAuth
                options for you to check. Enter your OAuth app&apos;s client ID, then authorize
                again.
              </Alert>
            )}
            <Item
              variant="outline"
              title={
                status.tone ? (
                  <StatusText tone={status.tone} icon={STATUS_ICON[status.tone]}>
                    {status.title}
                  </StatusText>
                ) : (
                  status.title
                )
              }
              description={status.detail}
              actions={authorizeAction}
            />
            {form.oauthAuthorizationRejection &&
              isStoredConnected &&
              !isSignInChanged &&
              !isWaiting && (
                <div>
                  <Button
                    type="button"
                    variant="link"
                    size="sm"
                    onClick={() => {
                      cancel();
                      patch({ oauthAuthorizationRejection: "" });
                      setErrors((current) => ({ ...current, oauthAuthorizationId: undefined }));
                    }}
                  >
                    Keep current login
                  </Button>
                </div>
              )}
          </Stack>
        </Field>
      )}
    </>
  );
};
