import { type ReactNode, useRef, useState } from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger
} from "@infisical/cipher/ui/accordion";
import { Alert } from "@infisical/cipher/ui/alert";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { Button } from "@infisical/cipher/ui/button";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Item } from "@infisical/cipher/ui/item";
import { Inline, InlineGrow, Stack } from "@infisical/cipher/ui/layout";
import { MultiStep, type MultiStepResult } from "@infisical/cipher/ui/multi-step";
import { Select } from "@infisical/cipher/ui/select";
import { CopyButton } from "@infisical/cipher/ui/sensitive-editor";
import { SmallText, StatusText } from "@infisical/cipher/ui/text";
import axios from "axios";

import {
  applySignInPrefill,
  BLANK_OAUTH_VARIABLE_FORM,
  buildOAuthVariableSettings,
  buildOAuthVariableSettingsUpdate,
  hasCommaSeparatedScope,
  isOAuthClientSecretRequired,
  isOAuthVariableSignInChanged,
  OAUTH_AUTH_METHOD_LABELS,
  OAUTH_CLIENT_SECRET_REQUIRED_MESSAGE,
  oauthVariableFormIssues,
  oauthVariableFormValuesOf,
  parseOAuthScopes,
  type TOAuthVariableFormValues
} from "@app/components/agent-vault/oauthVariableForm";
import {
  defaultOAuthRedirectUri,
  hostOf
} from "@app/components/agent-vault/service-sheet/serviceSchema";
import {
  ProjectPermissionAgentVaultVariableActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import {
  normalizeVariableKey,
  VARIABLE_KEY_MAX_LENGTH,
  VARIABLE_KEY_MESSAGE,
  VARIABLE_KEY_RE
} from "@app/helpers/agentVaultVariables";
import {
  AgentVaultOauthClientAuthMethod,
  AgentVaultOauthStatus,
  AgentVaultVariableScope,
  AgentVaultVariableType
} from "@app/hooks/api/agentVault/enums";
import type {
  TAgentVaultOauthVariableSignInStart,
  TAgentVaultVariable
} from "@app/hooks/api/agentVault/types";
import { ApiErrorTypes, type TApiErrors } from "@app/hooks/api/types";
import { useDebounce } from "@app/hooks/useDebounce";

import { useProjectPermission } from "../../access/permissions";
import { readableFailure, saved as savedToast } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import { OAUTH_STATUS_TEXT } from "./agent-vault-utils";
import { useOAuthAuthorize } from "./oauth";

type TDraft = TOAuthVariableFormValues & { key: string };
type TErrors = Partial<Record<keyof TDraft, string>>;
type TNotice = "registration" | "manual";
type TTone = "ok" | "warn" | "bad";

const ADVANCED = "advanced";
const AUTOMATIC = "automatic";
const OWN_APP = "own";
const STATUS_ICON = { ok: "check-c", warn: "alert", bad: "alert-c" } as const;
const ADVANCED_FIELDS: (keyof TDraft)[] = [
  "authorizationEndpoint",
  "tokenEndpoint",
  "issuer",
  "tokenEndpointAuthMethod",
  "clientName",
  "redirectUri"
];

export const OAUTH_VARIABLE_DESCRIPTION =
  "Sign in once and use the sign-in as the credential of any HTTP API or MCP server.";

const scopeText = (scopes: string[]) => (scopes.length ? scopes.join(", ") : "None");

const takenMessage = (key: string) => `A variable named '${key}' already exists.`;

const keyServerError = (error: unknown) => {
  const response = axios.isAxiosError(error)
    ? (error.response?.data as TApiErrors | undefined)
    : undefined;
  return response?.error === ApiErrorTypes.BadRequestError &&
    (response.details as { field?: string } | undefined)?.field === "key"
    ? response.message
    : undefined;
};

const initialState = (
  variable: TAgentVaultVariable | undefined,
  signInStart: TAgentVaultOauthVariableSignInStart | null | undefined
) => {
  const baseline: TDraft = {
    key: variable?.key ?? "",
    ...(variable ? oauthVariableFormValuesOf(variable.oauth) : BLANK_OAUTH_VARIABLE_FORM)
  };
  const draft =
    signInStart?.manualSetupRequired && signInStart.prefill
      ? { ...baseline, ...applySignInPrefill(baseline, signInStart.prefill) }
      : baseline;
  let notice: TNotice | null = null;
  if (signInStart?.manualSetupRequired) notice = "manual";
  else if (signInStart?.registrationRequired) notice = "registration";
  return {
    baseline,
    draft,
    notice,
    isOwnApp: Boolean(draft.clientId) || Boolean(notice),
    isAdvancedOpen:
      notice === "manual" ||
      Boolean(
        draft.authorizationEndpoint ||
        draft.tokenEndpoint ||
        draft.redirectUri ||
        draft.tokenEndpointAuthMethod
      )
  };
};

export const OAuthVariableSheet = ({
  projectId,
  variable,
  signInStart,
  onCreated,
  onOpenChange
}: {
  projectId: string;
  variable?: TAgentVaultVariable;
  signInStart?: TAgentVaultOauthVariableSignInStart | null;
  onCreated?: (variable: TAgentVaultVariable) => void;
  onOpenChange: (open: boolean) => void;
}) => {
  const resources = useV4Adapter("agentVaultResources");
  const create = resources.useCreateVariable(projectId);
  const update = resources.useUpdateVariable(projectId);
  const refreshVariables = useV4Adapter("agentVaultOauthVariables").useRefreshVariables(projectId);
  const { permission } = useProjectPermission(projectId);
  const canAuthorize = permission.can(
    ProjectPermissionAgentVaultVariableActions.Edit,
    ProjectPermissionSub.AgentVaultVariables
  );

  const [initial] = useState(() => initialState(variable, signInStart));
  const [draft, setDraft] = useState<TDraft>(initial.draft);
  const [baseline, setBaseline] = useState<TDraft>(initial.baseline);
  const [saved, setSaved] = useState<TAgentVaultVariable | null>(variable ?? null);
  const [errors, setErrors] = useState<TErrors>({});
  const [isOwnAppChosen, setIsOwnApp] = useState(initial.isOwnApp);
  const [advanced, setAdvanced] = useState(initial.isAdvancedOpen ? ADVANCED : "");
  const [notice, setNotice] = useState<TNotice | null>(initial.notice);
  const [authorizedScopes, setAuthorizedScopes] = useState<string[] | null>(null);
  const sentSecret = useRef("");
  const completed = useRef(false);

  const isDirty = JSON.stringify(draft) !== JSON.stringify(baseline);
  const isCreatedHere = !variable && Boolean(saved);
  const savedOAuth = saved?.oauth ?? null;
  const connection = savedOAuth?.connection ?? null;
  const usedByCount = saved?.usedByServices.length ?? 0;
  const hasManualEndpoint = Boolean(
    draft.authorizationEndpoint.trim() || draft.tokenEndpoint.trim()
  );
  const isOwnApp = isOwnAppChosen || hasManualEndpoint;
  const isAppRedirect = Boolean(draft.redirectUri.trim());
  const host = hostOf(draft.serverUrl.trim() || draft.authorizationEndpoint.trim());

  const [debouncedKey] = useDebounce(draft.key, 300);
  const lookupKey =
    debouncedKey === draft.key && VARIABLE_KEY_RE.test(draft.key) && draft.key !== saved?.key
      ? draft.key
      : null;
  const { existing } = resources.useVariableKeyStatus(projectId, lookupKey ? [lookupKey] : [], {
    isCached: false,
    scope: AgentVaultVariableScope.Global
  });
  const isTaken = Boolean(lookupKey && existing.has(lookupKey));

  const {
    state,
    isWaiting,
    redirectUri: startRedirectUri,
    authorizeVariable,
    cancel
  } = useOAuthAuthorize({
    onAuthorized: (authorization) => {
      setNotice(null);
      setAuthorizedScopes(authorization.scopes);
      setSaved((current) =>
        current?.oauth
          ? { ...current, oauth: { ...current.oauth, status: AgentVaultOauthStatus.Connected } }
          : current
      );
      if (sentSecret.current && draft.clientSecret === sentSecret.current) {
        setDraft((current) => ({ ...current, clientSecret: "" }));
        setBaseline((current) => ({ ...current, clientSecret: "" }));
      }
      refreshVariables();
    }
  });

  const set = <K extends keyof TDraft>(field: K, value: TDraft[K]) => {
    setDraft((current) => ({
      ...current,
      [field]: value,
      ...(field === "redirectUri" && String(value).trim() ? { clientSecret: "" } : {})
    }));
    setErrors((current) => ({ ...current, [field]: undefined }));
  };

  const validate = (): TErrors => {
    const next: TErrors = {};
    if (!draft.key) next.key = "Required";
    else if (draft.key.length > VARIABLE_KEY_MAX_LENGTH)
      next.key = `A key can be at most ${VARIABLE_KEY_MAX_LENGTH} characters.`;
    else if (!VARIABLE_KEY_RE.test(draft.key)) next.key = VARIABLE_KEY_MESSAGE;
    else if (isTaken) next.key = takenMessage(draft.key);
    oauthVariableFormIssues(draft).forEach(({ field, message }) => {
      next[field] ??= message;
    });
    setErrors(next);
    if (ADVANCED_FIELDS.some((field) => next[field])) setAdvanced(ADVANCED);
    return next;
  };

  const persist = async (values: TDraft) => {
    try {
      let result = saved;
      if (!result) {
        result = await create.mutateAsync({
          scope: AgentVaultVariableScope.Global,
          type: AgentVaultVariableType.OAuth,
          key: values.key,
          oauth: buildOAuthVariableSettings(values)
        });
      } else {
        const oauth = result.oauth
          ? buildOAuthVariableSettingsUpdate(result.oauth, values)
          : undefined;
        const key = values.key === result.key ? undefined : values.key;
        if (oauth || key) result = await update.mutateAsync({ variableId: result.id, key, oauth });
      }
      if (!variable) onCreated?.(result);
      setSaved(result);
      setBaseline(values);
      return result;
    } catch (error) {
      const message = keyServerError(error);
      if (message) setErrors((current) => ({ ...current, key: message }));
      throw error;
    }
  };

  const applyNotReady = (start: TAgentVaultOauthVariableSignInStart) => {
    if (start.manualSetupRequired) {
      const { prefill } = start;
      if (prefill) setDraft((current) => ({ ...current, ...applySignInPrefill(current, prefill) }));
      setIsOwnApp(true);
      setAdvanced(ADVANCED);
      setNotice("manual");
      return;
    }
    if (start.registrationRequired) {
      setIsOwnApp(true);
      setNotice("registration");
    }
  };

  const handleAuthorize = () => {
    if (Object.values(validate()).some(Boolean)) return;
    if (savedOAuth && isOAuthClientSecretRequired(savedOAuth, draft)) {
      setErrors({ clientSecret: OAUTH_CLIENT_SECRET_REQUIRED_MESSAGE });
      return;
    }
    setAuthorizedScopes(null);
    const values = draft;
    const clientSecret = values.clientId.trim() ? values.clientSecret : "";
    sentSecret.current = clientSecret;
    authorizeVariable(async () => {
      const result = await persist(values);
      return { variableId: result.id, ...(clientSecret ? { clientSecret } : {}) };
    }, applyNotReady);
  };

  const close = () => {
    completed.current = true;
    onOpenChange(false);
  };
  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty,
    onDiscard: close
  });

  const isConnected = savedOAuth?.status === AgentVaultOauthStatus.Connected;
  const isSignInEdit = Boolean(
    savedOAuth &&
    (isOAuthVariableSignInChanged(savedOAuth, draft) ||
      parseOAuthScopes(draft.scopes).join(" ") !== savedOAuth.scopes.join(" ") ||
      draft.clientSecret)
  );
  const isSignOutOnSave = Boolean(
    savedOAuth &&
    savedOAuth.status !== AgentVaultOauthStatus.NotConnected &&
    isOAuthVariableSignInChanged(savedOAuth, draft)
  );
  const canStartSignIn =
    canAuthorize &&
    !isAppRedirect &&
    Boolean(draft.serverUrl.trim() || draft.authorizationEndpoint.trim());
  const hasStoredSecret =
    Boolean(savedOAuth?.clientId) &&
    (authorizedScopes !== null || savedOAuth?.status !== AgentVaultOauthStatus.NotConnected) &&
    !(savedOAuth && isOAuthVariableSignInChanged(savedOAuth, draft));
  const registerUri = draft.redirectUri.trim() || startRedirectUri || defaultOAuthRedirectUri();

  let authorizeLabel = "Authorize";
  if (state.status === "failed") authorizeLabel = "Try again";
  else if (connection && isSignInEdit && isDirty) authorizeLabel = "Save and reauthorize";
  else if (connection || authorizedScopes) authorizeLabel = "Reauthorize";

  const isDone = isCreatedHere && !isDirty;
  let completeLabel = saved ? "Save" : "Create variable";
  if (isDone) completeLabel = "Done";
  let disabledReason: string | undefined;
  if (isWaiting) disabledReason = "Finish or cancel signing in first.";
  else if (draft.clientSecret) disabledReason = "Authorize to save the client secret.";
  else if (saved && !isCreatedHere && !isDirty) disabledReason = "No changes to save.";

  const status = ((): { title: string; tone: TTone; detail?: ReactNode } | null => {
    if (state.status === "failed")
      return { title: "Couldn't authorize", tone: "bad", detail: state.message };
    if (authorizedScopes)
      return {
        title: connection ? "Reauthorized" : "Authorized",
        tone: "ok",
        detail: <SmallText muted>Scopes: {scopeText(authorizedScopes)}</SmallText>
      };
    if (!savedOAuth || !connection) return null;
    const granted = new Set(connection.grantedScopes);
    const requested = connection.requiredScopes.filter((scope) => !granted.has(scope));
    const scopes = (
      <Stack gap={2}>
        <SmallText muted>Scopes: {scopeText(connection.grantedScopes)}</SmallText>
        {requested.length > 0 && <SmallText muted>Requested: {requested.join(", ")}</SmallText>}
      </Stack>
    );
    if (savedOAuth.status === AgentVaultOauthStatus.NeedsReauthorization)
      return {
        title: OAUTH_STATUS_TEXT[savedOAuth.status],
        tone: "bad",
        detail: connection.lastError ?? `${host} no longer accepts this authorization.`
      };
    if (savedOAuth.status === AgentVaultOauthStatus.NeedsAdditionalScopes)
      return {
        title: OAUTH_STATUS_TEXT[savedOAuth.status],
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
    return { title: OAUTH_STATUS_TEXT[savedOAuth.status], tone: "ok", detail: scopes };
  })();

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
  else if (canStartSignIn)
    authorizeAction = (
      <Button
        type="button"
        variant={isConnected && !isDirty && state.status !== "failed" ? "outline" : "primary"}
        size="sm"
        onClick={handleAuthorize}
      >
        {authorizeLabel}
      </Button>
    );

  let notConnectedDetail = "Services that use it can't connect until it is authorized.";
  if (isWaiting) notConnectedDetail = "Continue in the window that opened.";
  else if (isAppRedirect)
    notConnectedDetail = "Sign in from your app. Its redirect URI finishes the sign-in there.";
  else if (!canAuthorize) notConnectedDetail = "Authorizing it takes permission to edit variables.";

  let keyDescription = "Services choose it by this key as their OAuth credential.";
  if (variable && draft.key !== variable.key && usedByCount > 0)
    keyDescription =
      usedByCount === 1
        ? "The service that uses it keeps working under the new key."
        : `The ${usedByCount} services that use it keep working under the new key.`;

  let signOutWarning = "";
  if (isSignOutOnSave && saved) {
    signOutWarning = `Saving signs ${saved.key} out.`;
    if (usedByCount === 1)
      signOutWarning += " The service that uses it stops working until it is signed in again.";
    if (usedByCount > 1)
      signOutWarning += ` The ${usedByCount} services that use it stop working until it is signed in again.`;
  }

  const content = (
    <Stack gap={16}>
      <Field
        label="Key"
        name="key"
        description={keyDescription}
        error={errors.key ?? (isTaken ? takenMessage(draft.key) : undefined)}
      >
        <Input
          mono
          value={draft.key}
          maxLength={VARIABLE_KEY_MAX_LENGTH}
          placeholder="GOOGLE_DRIVE"
          invalid={Boolean(errors.key) || isTaken}
          disabled={isWaiting}
          onChange={(event) => set("key", normalizeVariableKey(event.target.value))}
        />
      </Field>
      <Field
        label="Server URL"
        name="serverUrl"
        description="The server to sign in to. Infisical finds its sign-in endpoints from it."
        error={errors.serverUrl}
      >
        <Input
          value={draft.serverUrl}
          placeholder="https://mcp.example.com/mcp"
          autoComplete="off"
          spellCheck={false}
          invalid={Boolean(errors.serverUrl)}
          disabled={isWaiting}
          onChange={(event) => set("serverUrl", event.target.value)}
        />
      </Field>
      <Field
        label="Scopes"
        name="scopes"
        optional
        description={
          hasCommaSeparatedScope(draft.scopes)
            ? "Separate scopes with spaces, not commas."
            : "Separate scopes with spaces. Leave empty to use the server's default scopes."
        }
        error={errors.scopes}
      >
        <Input
          value={draft.scopes}
          placeholder="read write"
          autoComplete="off"
          spellCheck={false}
          invalid={Boolean(errors.scopes)}
          disabled={isWaiting}
          onChange={(event) => set("scopes", event.target.value)}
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
          disabled={isWaiting}
          options={[
            { value: AUTOMATIC, label: "Automatic setup", disabled: hasManualEndpoint },
            { value: OWN_APP, label: "Your own OAuth app" }
          ]}
          onChange={(value) => {
            if (value === OWN_APP) {
              setIsOwnApp(true);
              return;
            }
            setIsOwnApp(false);
            setDraft((current) => ({
              ...current,
              clientId: "",
              clientSecret: "",
              tokenEndpointAuthMethod: ""
            }));
          }}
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
                  value={draft.clientId}
                  invalid={Boolean(errors.clientId)}
                  disabled={isWaiting}
                  onChange={(event) => set("clientId", event.target.value)}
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
                  value={draft.clientSecret}
                  invalid={Boolean(errors.clientSecret)}
                  disabledReason={
                    isAppRedirect
                      ? "Send the client secret when you start the sign-in through the API."
                      : undefined
                  }
                  disabled={isWaiting}
                  onChange={(event) => set("clientSecret", event.target.value)}
                />
              </Field>
            </InlineGrow>
          </Inline>
        </>
      )}
      <Accordion type="single" collapsible value={advanced} onValueChange={setAdvanced}>
        <AccordionItem value={ADVANCED}>
          <AccordionTrigger>Advanced options</AccordionTrigger>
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
                  value={draft.authorizationEndpoint}
                  placeholder="https://auth.example.com/authorize"
                  autoComplete="off"
                  spellCheck={false}
                  invalid={Boolean(errors.authorizationEndpoint)}
                  disabled={isWaiting}
                  onChange={(event) => set("authorizationEndpoint", event.target.value)}
                />
              </Field>
              <Field label="Token URL" name="tokenEndpoint" error={errors.tokenEndpoint}>
                <Input
                  value={draft.tokenEndpoint}
                  placeholder="https://auth.example.com/token"
                  autoComplete="off"
                  spellCheck={false}
                  invalid={Boolean(errors.tokenEndpoint)}
                  disabled={isWaiting}
                  onChange={(event) => set("tokenEndpoint", event.target.value)}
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
                  value={draft.issuer}
                  placeholder="https://auth.example.com"
                  autoComplete="off"
                  spellCheck={false}
                  invalid={Boolean(errors.issuer)}
                  disabled={isWaiting}
                  onChange={(event) => set("issuer", event.target.value)}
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
                    value={draft.tokenEndpointAuthMethod || AUTOMATIC}
                    invalid={Boolean(errors.tokenEndpointAuthMethod)}
                    disabled={isWaiting}
                    options={[
                      { value: AUTOMATIC, label: "Automatic" },
                      ...Object.values(AgentVaultOauthClientAuthMethod).map((method) => ({
                        value: method,
                        label: OAUTH_AUTH_METHOD_LABELS[method]
                      }))
                    ]}
                    onChange={(value) =>
                      set(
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
                    value={draft.clientName}
                    maxLength={128}
                    autoComplete="off"
                    invalid={Boolean(errors.clientName)}
                    disabled={isWaiting}
                    onChange={(event) => set("clientName", event.target.value)}
                  />
                </Field>
              )}
              <Field
                label="Custom redirect URI"
                name="redirectUri"
                optional
                description="Only for a sign-in your own app finishes. It can't then be started from here."
                error={errors.redirectUri}
              >
                <Input
                  value={draft.redirectUri}
                  placeholder="https://app.example.com/oauth/callback"
                  autoComplete="off"
                  spellCheck={false}
                  invalid={Boolean(errors.redirectUri)}
                  disabled={isWaiting}
                  onChange={(event) => set("redirectUri", event.target.value)}
                />
              </Field>
            </Stack>
          </AccordionContent>
        </AccordionItem>
      </Accordion>
      <Field label="Authorization">
        <Stack gap={12}>
          {notice === "registration" && !isWaiting && (
            <Alert tone="warn" title={`${host} needs your own OAuth app`}>
              It doesn&apos;t let Infisical register a client. Enter your OAuth app&apos;s client ID
              and secret, then authorize again.
            </Alert>
          )}
          {notice === "manual" && !isWaiting && (
            <Alert tone="warn" title={`Check ${host}'s sign-in endpoints`}>
              Infisical couldn&apos;t confirm them, so they are filled in under Advanced options for
              you to check. Enter your OAuth app&apos;s client ID, then authorize again.
            </Alert>
          )}
          <Item
            variant="outline"
            title={
              status ? (
                <StatusText tone={status.tone} icon={STATUS_ICON[status.tone]}>
                  {status.title}
                </StatusText>
              ) : (
                OAUTH_STATUS_TEXT[AgentVaultOauthStatus.NotConnected]
              )
            }
            description={status ? status.detail : notConnectedDetail}
            actions={authorizeAction}
          />
        </Stack>
      </Field>
      {signOutWarning && <Alert tone="warn">{signOutWarning}</Alert>}
    </Stack>
  );

  return (
    <div className="contents" onSubmit={(event) => event.stopPropagation()}>
      <MultiStep
        variant="sheet"
        completeVariant={isDone ? "primary" : "accent"}
        size="lg"
        open
        onOpenChange={(next) => {
          if (next) return;
          if (completed.current || isDone) {
            close();
            return;
          }
          requestDiscard();
        }}
        title={variable ? `Edit ${variable.key}` : "Create OAuth variable"}
        description={OAUTH_VARIABLE_DESCRIPTION}
        completeLabel={completeLabel}
        cancelLabel={isDone ? "Close" : undefined}
        onComplete={async (): Promise<MultiStepResult> => {
          if (isDone) {
            completed.current = true;
            return undefined;
          }
          const next = validate();
          if (Object.values(next).some(Boolean)) return { fields: next };
          try {
            const result = await persist(draft);
            savedToast(`Variable ${result.key} ${saved ? "updated" : "created"}`);
            completed.current = true;
            return undefined;
          } catch (error) {
            const message = keyServerError(error);
            if (message) return { fields: { key: message } };
            return readableFailure(`Couldn't ${saved ? "save" : "create"} the variable`)(error);
          }
        }}
        steps={[
          {
            title: variable ? "Edit OAuth variable" : "Create OAuth variable",
            content,
            disabledReason
          }
        ]}
      />
      <DiscardChangesAlertDialog {...discardDialogProps} />
    </div>
  );
};
