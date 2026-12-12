import { ReactNode, useEffect, useRef, useState } from "react";
import { useFormContext, useWatch } from "react-hook-form";
import { CheckIcon, CircleAlertIcon, CircleXIcon, InfoIcon, TriangleAlertIcon } from "lucide-react";

import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Field,
  FieldContent,
  FieldLabel,
  Spinner
} from "@app/components/v3";
import {
  ProjectPermissionAgentVaultVariableActions,
  ProjectPermissionSub,
  useProjectPermission
} from "@app/context";
import { AgentVaultOauthStatus, useRefreshAgentVaultVariables } from "@app/hooks/api/agentVault";
import {
  TAgentVaultOauthVariableSignInStart,
  TAgentVaultVariable
} from "@app/hooks/api/agentVault/types";

import { OAuthSettingsFields, useOAuthSettingsLayout } from "./OAuthSettingsFields";
import {
  applySignInPrefill,
  isOAuthClientSecretRequired,
  isOAuthVariableSignInChanged,
  OAUTH_CLIENT_SECRET_REQUIRED_MESSAGE,
  TOAuthVariableFormValues,
  TVariableFormValues
} from "./oauthVariableForm";
import { Scopes, Status } from "./service-sheet/OAuthStatus";
import {
  defaultOAuthRedirectUri,
  hostOf,
  OAUTH_STATUS_LABELS
} from "./service-sheet/serviceSchema";
import { useOAuthAuthorize } from "./service-sheet/useOAuthAuthorize";

type TNotice = "registration" | "manual";

type Props = {
  /** The variable as last saved, or null before the first save. */
  variable: TAgentVaultVariable | null;
  /** Validates the form at once, marking each problem on its field, and returns its values or null. */
  getValidValues: () => TVariableFormValues | null;
  /** Saves what the form holds, creating the variable the first time, and returns the saved variable. */
  persist: (values: TVariableFormValues) => Promise<TAgentVaultVariable>;
  projectId: string;
  onSignInChange: (isSigningIn: boolean) => void;
  /** A sign-in finished here, so the variable as last saved is now connected. */
  onAuthorized: () => void;
  /** Hands the sign-in action to the form's footer, which starts it: the window has to open in the same click. */
  registerAuthorize: (authorize: () => void) => void;
  /** Whether a sign-in can start here: the caller may edit variables, the server is set, and no app hosts the callback. */
  onCanAuthorizeChange: (canStart: boolean) => void;
  /** A sign-in started elsewhere that needs more settings before it can go ahead. */
  initialSignInStart?: TAgentVaultOauthVariableSignInStart | null;
};

export const OAuthVariableFields = ({
  variable,
  getValidValues,
  persist,
  projectId,
  onSignInChange,
  onAuthorized,
  registerAuthorize,
  onCanAuthorizeChange,
  initialSignInStart
}: Props) => {
  const { control, setValue, getValues, resetField, setError } =
    useFormContext<TVariableFormValues>();
  const formValues = useWatch({ control }) as TVariableFormValues;
  const { serverUrl, authorizationEndpoint, redirectUri } = formValues;
  const { permission } = useProjectPermission();
  // Starting a sign-in writes the variable's tokens, which the API allows only to whoever can edit variables.
  const canAuthorize = permission.can(
    ProjectPermissionAgentVaultVariableActions.Edit,
    ProjectPermissionSub.AgentVaultVariables
  );
  const layout = useOAuthSettingsLayout("");
  const [notice, setNotice] = useState<TNotice | null>(null);
  const [authorizedScopes, setAuthorizedScopes] = useState<string[] | null>(null);
  const sentSecretRef = useRef("");
  const refreshVariables = useRefreshAgentVaultVariables(projectId);

  const {
    state,
    redirectUri: startRedirectUri,
    authorizeVariable,
    cancel
  } = useOAuthAuthorize({
    onAuthorized: (authorization) => {
      setNotice(null);
      setAuthorizedScopes(authorization.scopes);
      // The sign-in saved the secret it was sent, so the field goes back to keeping the saved one.
      if (sentSecretRef.current && getValues("clientSecret") === sentSecretRef.current) {
        resetField("clientSecret", { defaultValue: "" });
      }
      onAuthorized();
      refreshVariables();
    }
  });
  const isWaiting = state.status === "starting" || state.status === "pending";

  useEffect(() => {
    onSignInChange(isWaiting);
  }, [isWaiting, onSignInChange]);
  useEffect(() => () => onSignInChange(false), [onSignInChange]);

  const applyNotReady = (start: TAgentVaultOauthVariableSignInStart) => {
    if (start.manualSetupRequired) {
      if (start.prefill) {
        Object.entries(applySignInPrefill(getValues(), start.prefill)).forEach(([field, value]) =>
          setValue(field as keyof TOAuthVariableFormValues, value, { shouldDirty: true })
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

  // Applied once, on open: the answer belongs to the sign-in that opened the dialog.
  const initialStartRef = useRef(initialSignInStart);
  useEffect(() => {
    if (initialStartRef.current) applyNotReady(initialStartRef.current);
  }, []);

  // Checked here rather than on submit: the sign-in window has to open synchronously in this click.
  const handleAuthorize = () => {
    const values = getValidValues();
    if (!values) return;
    if (variable?.oauth && isOAuthClientSecretRequired(variable.oauth, values)) {
      setError(
        "clientSecret",
        { message: OAUTH_CLIENT_SECRET_REQUIRED_MESSAGE },
        { shouldFocus: true }
      );
      return;
    }
    setAuthorizedScopes(null);
    const clientSecret = values.clientId.trim() ? values.clientSecret : "";
    sentSecretRef.current = clientSecret;
    authorizeVariable(async () => {
      const saved = await persist(values);
      return { variableId: saved.id, ...(clientSecret ? { clientSecret } : {}) };
    }, applyNotReady);
  };

  useEffect(() => {
    registerAuthorize(handleAuthorize);
  });

  const host = hostOf(serverUrl.trim() || authorizationEndpoint.trim());
  const oauth = variable?.oauth ?? null;
  const connection = oauth?.connection ?? null;
  // A sign-in from here would return to the app that hosts the callback, not to Infisical.
  const isAppRedirect = Boolean(redirectUri.trim());
  const canStartSignIn =
    canAuthorize && !isAppRedirect && Boolean(serverUrl.trim() || authorizationEndpoint.trim());
  useEffect(() => {
    onCanAuthorizeChange(canStartSignIn);
  }, [canStartSignIn, onCanAuthorizeChange]);
  // The API takes a client secret only with a sign-in, which can't start here for an app's redirect URI.
  const typedSecret = formValues.clientSecret;
  useEffect(() => {
    if (isAppRedirect && typedSecret) setValue("clientSecret", "", { shouldDirty: true });
  }, [isAppRedirect, typedSecret, setValue]);
  const registerUri = redirectUri.trim() || startRedirectUri || defaultOAuthRedirectUri();
  const hasStoredSecret =
    Boolean(oauth?.clientId) &&
    (authorizedScopes !== null || oauth?.status !== AgentVaultOauthStatus.NotConnected) &&
    !(oauth && isOAuthVariableSignInChanged(oauth, formValues));

  const renderStatus = (): { head: ReactNode; details?: ReactNode } | null => {
    if (state.status === "failed") {
      return {
        head: (
          <Status icon={<CircleXIcon />} tone="danger" title="Couldn't Authorize">
            {state.message}
          </Status>
        )
      };
    }
    if (authorizedScopes !== null) {
      return {
        head: <Status icon={<CheckIcon />} title={connection ? "Reauthorized" : "Authorized"} />,
        details: <Scopes granted={authorizedScopes} requested={[]} />
      };
    }
    if (!oauth || !connection) return null;
    const requested = connection.requiredScopes.filter(
      (scope) => !connection.grantedScopes.includes(scope)
    );
    let head: ReactNode;
    if (oauth.status === AgentVaultOauthStatus.NeedsReauthorization) {
      head = (
        <Status
          icon={<CircleXIcon />}
          tone="danger"
          title={OAUTH_STATUS_LABELS[AgentVaultOauthStatus.NeedsReauthorization]}
        >
          {connection.lastError ?? `${host} no longer accepts this authorization.`}
        </Status>
      );
    } else if (oauth.status === AgentVaultOauthStatus.NeedsAdditionalScopes) {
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
      details: <Scopes granted={connection.grantedScopes} requested={requested} />
    };
  };

  let authorizeAction: ReactNode = null;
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
      <OAuthSettingsFields
        prefix=""
        layout={layout}
        isWaiting={isWaiting}
        registerUri={registerUri}
        hasStoredSecret={hasStoredSecret}
        serverUrlPlaceholder="https://mcp.example.com/mcp"
        serverUrlDescription="The server to sign in to. Infisical finds its sign-in endpoints from it."
      />

      <Field>
        <FieldLabel>Authorization</FieldLabel>
        <FieldContent>
          <div className="flex flex-col gap-3">
            {notice === "registration" && !isWaiting && (
              <Alert variant="warning">
                <TriangleAlertIcon />
                <AlertTitle>{host} needs your own OAuth app</AlertTitle>
                <AlertDescription>
                  It doesn&apos;t let Infisical register a client. Enter your OAuth app&apos;s
                  client ID and secret, then authorize again.
                </AlertDescription>
              </Alert>
            )}
            {notice === "manual" && !isWaiting && (
              <Alert variant="warning">
                <TriangleAlertIcon />
                <AlertTitle>Check {host}&apos;s sign-in endpoints</AlertTitle>
                <AlertDescription>
                  Infisical couldn&apos;t confirm them, so they are filled in under Advanced OAuth
                  Options for you to check. Enter your OAuth app&apos;s client ID, then authorize
                  again.
                </AlertDescription>
              </Alert>
            )}
            <div className="flex items-start justify-between gap-4">
              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                {status ? (
                  <>
                    {status.head}
                    {status.details && <div className="pl-5">{status.details}</div>}
                  </>
                ) : (
                  <Status title={OAUTH_STATUS_LABELS[AgentVaultOauthStatus.NotConnected]}>
                    {isWaiting
                      ? "Continue in the window that opened."
                      : "Services that use it can't connect until it is authorized."}
                  </Status>
                )}
                {connection?.lastError &&
                  oauth?.status === AgentVaultOauthStatus.NeedsAdditionalScopes &&
                  authorizedScopes === null && (
                    <span className="flex items-center gap-1.5 pl-5 text-xs text-muted">
                      <InfoIcon className="size-3 shrink-0" />
                      {connection.lastError}
                    </span>
                  )}
              </div>
              {authorizeAction}
            </div>
          </div>
        </FieldContent>
      </Field>
    </>
  );
};
