import { ReactNode, useEffect, useId, useRef, useState } from "react";
import { useFormContext, useWatch } from "react-hook-form";
import {
  CheckIcon,
  CircleAlertIcon,
  CircleXIcon,
  ExternalLinkIcon,
  InfoIcon,
  TriangleAlertIcon
} from "lucide-react";
import { twMerge } from "tailwind-merge";

import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
  FieldTitle,
  Spinner,
  Toggle,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import {
  AgentVaultCredentialType,
  AgentVaultOauthStatus,
  AgentVaultServiceType,
  AgentVaultVariableReferenceField
} from "@app/hooks/api/agentVault";
import {
  TAgentVaultOauthVariableSignInStart,
  TAgentVaultService
} from "@app/hooks/api/agentVault/types";
import { AgentVaultDocsUrls } from "@app/pages/agent-vault/agent-vault-docs-urls";

import { OAuthSettingsFields, useOAuthSettingsLayout } from "../OAuthSettingsFields";
import {
  applySignInPrefill,
  buildOAuthVariableSettings,
  isOAuthVariableSignInChanged,
  oauthVariableFormIssues
} from "../oauthVariableForm";
import { OAuthSource, OAuthSourceSelect } from "./OAuthSourceSelect";
import { Scopes, Status } from "./OAuthStatus";
import { OAuthVariableField } from "./OAuthVariableField";
import {
  defaultOAuthRedirectUri,
  hostOf,
  isCredentialMemberProvided,
  isMemberSwitchBackToSaved,
  isOAuthAuthorizationMissing,
  newOAuthAuthorizationId,
  OAUTH_OWN_APP_REQUIRED_ERROR,
  OAUTH_SIGN_IN_FAILED_REJECTION,
  OAUTH_STATUS_LABELS,
  oauthAuthorizedSettingsOf,
  oauthSettingsAfterMemberSwitch,
  storedMemberOAuthSettings,
  storedOAuthCredential,
  TServiceForm
} from "./serviceSchema";
import { useOAuthAuthorize } from "./useOAuthAuthorize";

type TNotice = "registration" | "manual";

type Props = {
  projectId: string;
  service?: TAgentVaultService | null;
  onSignInChange?: (isSigningIn: boolean) => void;
};

/**
 * An HTTP or MCP service's OAuth credential: its own sign-in, the one each member makes, or an OAuth variable's. The
 * service can be saved before it is authorized.
 */
export const ServiceOAuthFields = ({ projectId, service, onSignInChange }: Props) => {
  const {
    control,
    setValue,
    getValues,
    setError,
    clearErrors,
    formState: { errors }
  } = useFormContext<TServiceForm>();
  const [
    serviceType,
    serverUrl,
    settings,
    authorizationId,
    authorizedSettings,
    scopes,
    memberProvidedFields,
    oauthUsesVariable,
    rejection = ""
  ] = useWatch({
    control,
    name: [
      "serviceType",
      "serverUrl",
      "oauthSettings",
      "oauthAuthorizationId",
      "oauthAuthorizedSettings",
      "oauthScopes",
      "memberProvidedFields",
      "oauthUsesVariable",
      "oauthAuthorizationRejection"
    ]
  });
  const isMcp = serviceType === AgentVaultServiceType.Mcp;
  const isMemberProvided = isCredentialMemberProvided({ memberProvidedFields });
  const layout = useOAuthSettingsLayout("oauthSettings.");
  const [notice, setNotice] = useState<TNotice | null>(null);
  const memberSwitchId = useId();
  // What the sign-in was started with, so an edit made while it is open doesn't count as authorized.
  const startedWithRef = useRef("");

  const formState = {
    serviceType,
    serverUrl,
    oauthAuthorizationId: authorizationId,
    oauthSettings: settings,
    oauthAuthorizedSettings: authorizedSettings
  };
  const isNewlyAuthorized = Boolean(newOAuthAuthorizationId(formState));
  const isServerUrlChanged = isOAuthAuthorizationMissing(
    {
      ...formState,
      memberProvidedFields,
      credentialType: AgentVaultCredentialType.OAuth,
      oauthUsesVariable
    },
    service
  );
  const stored = storedOAuthCredential(service, isMcp ? serverUrl : "");
  const storedSettings = stored?.settings ?? null;
  const isStoredConnected = Boolean(stored && stored.status !== AgentVaultOauthStatus.NotConnected);
  const isSignInChanged = Boolean(
    storedSettings && isOAuthVariableSignInChanged(storedSettings, settings)
  );

  const {
    state,
    isOAuthAdvertised,
    redirectUri: startRedirectUri,
    authorizeWithSettings,
    cancel
  } = useOAuthAuthorize({
    onAuthorized: (authorization) => {
      setNotice(null);
      setValue("oauthAuthorizationRejection", "");
      setValue("oauthAuthorizedSettings", startedWithRef.current, { shouldDirty: true });
      setValue("oauthScopes", authorization.scopes, { shouldDirty: true });
      setValue("oauthAuthorizationId", authorization.id, { shouldDirty: true });
      clearErrors("oauthAuthorizationId");
    },
    onFailed: () => setValue("oauthAuthorizationRejection", OAUTH_SIGN_IN_FAILED_REJECTION)
  });
  const isWaiting = state.status === "starting" || state.status === "pending";

  // Leaving the step unmounts these fields, which stops the poll and drops a sign-in still in progress, so the sheet
  // holds navigation until it finishes or is cancelled.
  useEffect(() => {
    onSignInChange?.(isWaiting);
  }, [isWaiting, onSignInChange]);
  useEffect(() => () => onSignInChange?.(false), [onSignInChange]);

  // A save, or loading the tools, learns that the provider needs the admin's own OAuth app the way a sign-in learns
  // it from registrationRequired.
  const isOwnAppRequiredBySave = errors.oauthAuthorizationId?.type === OAUTH_OWN_APP_REQUIRED_ERROR;
  useEffect(() => {
    if (isOwnAppRequiredBySave) layout.showOwnApp();
  }, [isOwnAppRequiredBySave]);

  const changeMemberProvided = (isOn: boolean) => {
    if (isOn) {
      // A sign-in made for the admin is never saved once members sign in for themselves.
      cancel();
      setNotice(null);
      setValue("oauthAuthorizationId", "");
      setValue("oauthAuthorizationRejection", "");
    }
    const nextSettings = oauthSettingsAfterMemberSwitch(service, isOn, settings);
    setValue("oauthSettings", nextSettings, { shouldDirty: true });
    if (isMemberSwitchBackToSaved(service, isOn))
      layout.setOwnApp(Boolean(nextSettings.clientId.trim()));
    setValue(
      "memberProvidedFields",
      isOn ? [AgentVaultVariableReferenceField.CredentialValue] : [],
      { shouldDirty: true }
    );
    clearErrors(["oauthAuthorizationId", "oauthSettings", "oauthVariableKey"]);
  };

  const selectOAuthSource = (source: OAuthSource) => {
    const usesVariable = source === OAuthSource.Variable;
    if (usesVariable === oauthUsesVariable) return;
    if (usesVariable) {
      cancel();
      setNotice(null);
    }
    setValue("oauthUsesVariable", usesVariable, { shouldDirty: true });
    clearErrors(["oauthAuthorizationId", "oauthVariableKey", "oauthSettings"]);
  };

  const applyNotReady = (start: TAgentVaultOauthVariableSignInStart) => {
    if (start.manualSetupRequired) {
      if (start.prefill) {
        Object.entries(applySignInPrefill(getValues("oauthSettings"), start.prefill)).forEach(
          ([field, value]) =>
            setValue(`oauthSettings.${field as keyof typeof settings}`, value, {
              shouldDirty: true
            })
        );
      }
      layout.showOwnApp();
      layout.showAdvanced();
      setNotice("manual");
      return;
    }
    if (start.registrationRequired) {
      layout.showOwnApp();
      setNotice("registration");
    }
  };

  // Checked here rather than left to the form: the form validates on save, and the sign-in window has to open
  // synchronously in this click.
  const handleAuthorize = () => {
    const values = getValues("oauthSettings");
    clearErrors("oauthSettings");
    const issues = oauthVariableFormIssues(values, { serverUrlOfService: isMcp });
    if (issues.length) {
      issues.forEach(({ field, message }, index) =>
        setError(`oauthSettings.${field}`, { message }, { shouldFocus: index === 0 })
      );
      return;
    }
    const trimmedServerUrl = getValues("serverUrl").trim();
    const clientSecret = values.clientId.trim() ? values.clientSecret : "";
    startedWithRef.current = oauthAuthorizedSettingsOf({
      serviceType,
      serverUrl: trimmedServerUrl,
      oauthSettings: values
    });
    // A failed or cancelled replacement must not leave the previous sign-in in the form to be saved.
    setValue("oauthAuthorizationId", "");
    authorizeWithSettings(
      {
        projectId,
        serviceType: isMcp ? AgentVaultServiceType.Mcp : AgentVaultServiceType.Http,
        // An MCP service signs in to its own server, which the settings then leave out.
        ...(isMcp ? { serverUrl: trimmedServerUrl } : {}),
        settings: buildOAuthVariableSettings(isMcp ? { ...values, serverUrl: "" } : values),
        ...(service ? { serviceId: service.id } : {}),
        ...(clientSecret ? { clientSecret } : {})
      },
      applyNotReady
    );
  };

  const host = isMcp
    ? hostOf(serverUrl.trim())
    : hostOf(settings.serverUrl.trim() || settings.authorizationEndpoint.trim());
  // A sign-in from here would return to the app that hosts the callback, not to Infisical.
  const isAppRedirect = Boolean(settings.redirectUri.trim());
  const canStartSignIn =
    !isAppRedirect &&
    Boolean(
      isMcp ? serverUrl.trim() : settings.serverUrl.trim() || settings.authorizationEndpoint.trim()
    );
  const registerUri = settings.redirectUri.trim() || startRedirectUri || defaultOAuthRedirectUri();
  const storedClientId =
    (isMemberProvided ? storedMemberOAuthSettings(service)?.clientId : storedSettings?.clientId) ??
    "";
  // The service's own sign-in drops the saved secret once its settings change.
  const hasStoredSecret =
    Boolean(storedClientId) &&
    settings.clientId.trim() === storedClientId &&
    (isMemberProvided || !isSignInChanged);

  const requested =
    stored && isStoredConnected
      ? stored.requiredScopes.filter((scope) => !stored.grantedScopes.includes(scope))
      : [];

  const renderStatus = (): { head: ReactNode; details?: ReactNode } => {
    if (state.status === "failed") {
      return {
        head: (
          <Status icon={<CircleXIcon />} tone="danger" title="Couldn't Authorize">
            {state.message}
            {stored && isStoredConnected && isSignInChanged && (
              <> The sign-in settings changed, so saving signs the service out.</>
            )}
          </Status>
        ),
        details:
          stored && isStoredConnected ? (
            <Scopes granted={stored.grantedScopes} requested={requested} />
          ) : undefined
      };
    }
    if (isNewlyAuthorized) {
      return {
        head: (
          <Status icon={<CheckIcon />} title={isStoredConnected ? "Reauthorized" : "Authorized"} />
        ),
        details: <Scopes granted={scopes} requested={[]} />
      };
    }
    if (isWaiting) {
      // The saved login keeps working until the new one replaces it.
      return {
        head: (
          <Status
            title={
              OAUTH_STATUS_LABELS[
                stored && isStoredConnected ? stored.status : AgentVaultOauthStatus.NotConnected
              ]
            }
          >
            Continue in the window that opened.
          </Status>
        )
      };
    }
    if (isServerUrlChanged) {
      return {
        head: (
          <Status icon={<TriangleAlertIcon />} tone="warning" title="Authorize Again">
            The server URL changed, so authorize the server again. Its sign-in is for the old URL.
          </Status>
        )
      };
    }
    if (isAppRedirect && !isStoredConnected) {
      return {
        head: (
          <Status title={OAUTH_STATUS_LABELS[AgentVaultOauthStatus.NotConnected]}>
            Sign in from your app. Its redirect URI finishes the sign-in there.
          </Status>
        )
      };
    }
    if (stored && isStoredConnected && isSignInChanged) {
      return {
        head: (
          <Status icon={<TriangleAlertIcon />} tone="warning" title="Saving Signs the Service Out">
            The sign-in settings changed, so the current authorization stops working. Authorize
            again, or save and authorize later.
          </Status>
        )
      };
    }
    if (!stored || !isStoredConnected) {
      return {
        head: (
          <Status title={OAUTH_STATUS_LABELS[AgentVaultOauthStatus.NotConnected]}>
            Sessions can&apos;t use this service until it is authorized. You can save it first and
            authorize it later.
          </Status>
        )
      };
    }
    let head: ReactNode;
    if (stored.status === AgentVaultOauthStatus.NeedsReauthorization) {
      head = (
        <Status
          icon={<CircleXIcon />}
          tone="danger"
          title={OAUTH_STATUS_LABELS[AgentVaultOauthStatus.NeedsReauthorization]}
        >
          {stored.lastError ?? `${host} no longer accepts this authorization.`}
        </Status>
      );
    } else if (stored.status === AgentVaultOauthStatus.NeedsAdditionalScopes) {
      head = (
        <Status
          icon={<CircleAlertIcon />}
          tone="warning"
          title={OAUTH_STATUS_LABELS[AgentVaultOauthStatus.NeedsAdditionalScopes]}
        >
          An agent requested scopes that aren&apos;t granted yet. Reauthorize to add them.
        </Status>
      );
    } else {
      head = (
        <Status icon={<CheckIcon />} title={OAUTH_STATUS_LABELS[AgentVaultOauthStatus.Connected]} />
      );
    }
    return {
      head,
      details: (
        <div className="flex flex-col gap-2">
          {stored.lastError && stored.status !== AgentVaultOauthStatus.NeedsReauthorization && (
            <Tooltip>
              <TooltipTrigger asChild>
                <span
                  // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
                  tabIndex={0}
                  className={twMerge(
                    "flex w-fit items-center gap-1.5 text-xs",
                    // Under a yellow status, Reauthorize already fixes this, so it shouldn't compete with it.
                    stored.status === AgentVaultOauthStatus.NeedsAdditionalScopes
                      ? "text-muted"
                      : "text-danger"
                  )}
                >
                  <InfoIcon className="size-3 shrink-0" />
                  The last token refresh failed.
                </span>
              </TooltipTrigger>
              <TooltipContent className="max-w-sm">{stored.lastError}</TooltipContent>
            </Tooltip>
          )}
          <Scopes granted={stored.grantedScopes} requested={requested} />
        </div>
      )
    };
  };

  const isProblem =
    state.status === "failed" ||
    isServerUrlChanged ||
    (!isNewlyAuthorized &&
      (!isStoredConnected || stored?.status !== AgentVaultOauthStatus.Connected));
  let authorizeLabel = "Authorize";
  if (state.status === "failed") authorizeLabel = "Try Again";
  else if (isNewlyAuthorized || (isStoredConnected && !isSignInChanged)) {
    authorizeLabel = "Reauthorize";
  }

  let authorizeAction: ReactNode = (
    <Button
      type="button"
      variant={isProblem ? "av" : "outline"}
      size="sm"
      className="shrink-0"
      onClick={handleAuthorize}
      isDisabled={!canStartSignIn}
    >
      {authorizeLabel}
    </Button>
  );
  if (isWaiting) {
    authorizeAction = (
      <div className="flex shrink-0 items-center gap-2">
        <Button type="button" variant="outline" size="sm" isDisabled>
          <Spinner size="xs" className="m-0 shrink-0" variant="av" />
          Waiting for sign-in...
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={cancel}>
          Cancel
        </Button>
      </div>
    );
  } else if (isAppRedirect) {
    authorizeAction = (
      <span className="max-w-xs shrink-0 text-right text-xs text-muted">
        Sign in from your app. Its redirect URI finishes the sign-in there.
      </span>
    );
  }

  const status = renderStatus();

  return (
    <>
      {!isMemberProvided && (
        <OAuthSourceSelect
          projectId={projectId}
          usesVariable={oauthUsesVariable}
          onChange={selectOAuthSource}
        />
      )}

      {/* An OAuth variable's sign-in is shared, so members can't each connect their own account through one. */}
      {!oauthUsesVariable && (
        <Field orientation="horizontal">
          <FieldContent>
            <FieldTitle>Each Member Connects Their Own Account</FieldTitle>
            <FieldDescription>
              A session uses the account of whoever started it, or of the user it was started on
              behalf of. Members connect from the access bundle page.{" "}
              <a
                href={
                  isMcp
                    ? AgentVaultDocsUrls.mcpMemberProvidedCredential
                    : AgentVaultDocsUrls.httpMemberOAuthSignIn
                }
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 underline underline-offset-2 hover:text-foreground"
              >
                Learn more
                <ExternalLinkIcon className="size-3" />
              </a>
            </FieldDescription>
          </FieldContent>
          <Toggle
            id={memberSwitchId}
            aria-label="Each member connects their own account"
            variant="av"
            checked={isMemberProvided}
            onCheckedChange={changeMemberProvided}
            disabled={isWaiting}
          />
        </Field>
      )}

      {oauthUsesVariable ? (
        <OAuthVariableField projectId={projectId} service={service} />
      ) : (
        <>
          <OAuthSettingsFields
            prefix="oauthSettings."
            layout={layout}
            isWaiting={isWaiting}
            registerUri={registerUri}
            hasStoredSecret={hasStoredSecret}
            showServerUrl={!isMcp}
            showRedirectUri={!isMemberProvided}
            serverUrlPlaceholder="https://api.example.com"
            serverUrlDescription="The API's server or its sign-in provider. Infisical finds the sign-in endpoints from it."
          />
          {isMemberProvided ? (
            <FieldError>{errors.oauthAuthorizationId?.message}</FieldError>
          ) : (
            <Field>
              <FieldLabel>Authorization</FieldLabel>
              <FieldContent>
                <div className="flex flex-col gap-3">
                  {notice === "registration" && !isWaiting && (
                    <Alert variant="warning">
                      <TriangleAlertIcon />
                      {isOAuthAdvertised ? (
                        <>
                          <AlertTitle>{host} needs your own OAuth app</AlertTitle>
                          <AlertDescription>
                            It doesn&apos;t let Infisical register a client. Enter your OAuth
                            app&apos;s client ID and secret, then authorize again.
                          </AlertDescription>
                        </>
                      ) : (
                        <>
                          <AlertTitle>{host} doesn&apos;t look like it uses OAuth</AlertTitle>
                          <AlertDescription>
                            It answered, but sent no OAuth challenge and serves no OAuth metadata.
                            Check the server URL. If the server does use OAuth, enter your OAuth
                            app&apos;s client ID and secret, then authorize again.
                          </AlertDescription>
                        </>
                      )}
                    </Alert>
                  )}
                  {notice === "manual" && !isWaiting && (
                    <Alert variant="warning">
                      <TriangleAlertIcon />
                      <AlertTitle>Check {host}&apos;s sign-in endpoints</AlertTitle>
                      <AlertDescription>
                        Infisical couldn&apos;t confirm them, so they are filled in under Advanced
                        OAuth Options for you to check. Enter your OAuth app&apos;s client ID, then
                        authorize again.
                      </AlertDescription>
                    </Alert>
                  )}
                  <div className="flex items-start justify-between gap-4">
                    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                      {status.head}
                      {/* Indented to the status text, past its icon, so the details read as part of it. */}
                      {status.details && <div className="pl-5">{status.details}</div>}
                    </div>
                    {authorizeAction}
                  </div>
                </div>
                <FieldError>{errors.oauthAuthorizationId?.message}</FieldError>
                {rejection && isStoredConnected && !isSignInChanged && !isWaiting && (
                  <div>
                    <Button
                      type="button"
                      variant="link"
                      size="sm"
                      onClick={() => {
                        cancel();
                        setValue("oauthAuthorizationRejection", "");
                        clearErrors("oauthAuthorizationId");
                      }}
                    >
                      Keep Current Login
                    </Button>
                  </div>
                )}
              </FieldContent>
            </Field>
          )}
        </>
      )}
    </>
  );
};
