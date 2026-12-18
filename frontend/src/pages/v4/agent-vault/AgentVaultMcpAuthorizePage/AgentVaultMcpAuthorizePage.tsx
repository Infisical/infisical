import { type ReactNode, useEffect, useRef, useState } from "react";
import { hueScope } from "@infisical/cipher/lib/hue";
import { HuePortal } from "@infisical/cipher/scope";
import { Alert } from "@infisical/cipher/ui/alert";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Icon } from "@infisical/cipher/ui/icon";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { DataList, List, ListRow } from "@infisical/cipher/ui/list";
import { Skeleton } from "@infisical/cipher/ui/skeleton";
import { Toaster } from "@infisical/cipher/ui/sonner";
import { Meta, StatusText, Text } from "@infisical/cipher/ui/text";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  useLocation,
  useNavigate,
  useRouteContext,
  useRouter,
  useSearch
} from "@tanstack/react-router";
import { isAxiosError } from "axios";
import { addSeconds, formatISO } from "date-fns";

import { MCP_APP_UNAVAILABLE_REASONS } from "@app/components/agent-vault/mcpAppAvailability";
import { hostOf } from "@app/components/agent-vault/service-sheet/serviceSchema";
import { SessionStorageKeys } from "@app/const";
import { isSelfReportedMcpApp, mcpAppLabel } from "@app/helpers/agentVaultMcpApps";
import {
  mcpAuthorizeHrefWithOrg,
  orderApprovalServices,
  readMcpAuthorizeOauth,
  type TMcpAuthorizeOauth
} from "@app/helpers/agentVaultMcpAuthorize";
import { getSsoEnforcementError } from "@app/helpers/ssoEnforcement";
import {
  AgentVaultCredentialType,
  AgentVaultMcpAuthorizationRefusal,
  AgentVaultMcpAvailability
} from "@app/hooks/api/agentVault/enums";
import type {
  TAgentVaultMcpAuthorizationRequest,
  TAgentVaultMcpAuthorizationService,
  TAgentVaultMcpOrgRef,
  TAgentVaultSkill,
  TGetAgentVaultMcpAuthorizationRequestDTO
} from "@app/hooks/api/agentVault/types";
import { ProjectType } from "@app/hooks/api/projects/types";

import { failed, saved } from "../../access/toast";
import { AuthPage } from "../../auth/components/AuthPage";
import { ProviderIcon } from "../../components/provider-icon";
import { useV4Adapter, useV4Mode } from "../../data/adapters";
import { SkillsField } from "../AgentVaultSessionsPage/create-session-sheet";
import { AllOrChoose, rememberApprovedAppAccess } from "../resources/agent-connections";
import { liveQueryClient } from "../../data/live-query-client";
import { v4Path } from "../../links";
import { productOf } from "../../shell/navigation";
import { McpAppHost, McpAppMedia } from "../resources/mcp-app";
import { useOAuthAuthorize } from "../resources/oauth";
import { PersonalValuesDialog } from "../resources/personal-values-dialog";
import { ServiceIcon } from "../resources/shared";

const ROUTE = v4Path("/agent-vault/mcp/authorize");
const PAGE_TITLE = "Connect an App";
const VISIBLE_SERVICES = 5;
// Long enough to pick an organization and pass its MFA or SSO before returning here.
const ORG_SWITCH_RETURN_TTL_SECONDS = 300;

// Null when the link lacks what the server needs to check the app, which the page explains instead of asking.
const toRequestParams = (
  oauth: TMcpAuthorizeOauth,
  orgId?: string
): TGetAgentVaultMcpAuthorizationRequestDTO | null => {
  if (!oauth.client_id || !oauth.redirect_uri || !oauth.resource) return null;
  return {
    clientId: oauth.client_id,
    redirectUri: oauth.redirect_uri,
    scope: oauth.scope,
    resource: oauth.resource,
    orgId
  };
};

const needsMemberSetup = (service: TAgentVaultMcpAuthorizationService) =>
  service.mcpAvailability === AgentVaultMcpAvailability.Available &&
  service.needsPersonalSetup &&
  !service.personalValuesSet;

const serverMessage = (error: unknown) =>
  isAxiosError<{ message?: unknown }>(error) && typeof error.response?.data?.message === "string"
    ? error.response.data.message
    : null;

const isBadLink = (error: unknown) => {
  const status = isAxiosError(error) ? error.response?.status : undefined;
  return status !== undefined && status >= 400 && status < 500 && status !== 429;
};

const Exchange = ({ request }: { request?: TAgentVaultMcpAuthorizationRequest }) => (
  <Inline gap={12} align="center" wrap={false}>
    {request ? <McpAppMedia app={request.app} size="xl" /> : <Skeleton width={40} height={40} />}
    <Icon name="arrow-right-left" label="connects to" />
    <ProviderIcon icon="Infisical.png" alt="Infisical" size="xl" />
  </Inline>
);

type TConnectState = "idle" | "loading" | "waiting" | "saving";

const ServiceRow = ({
  service,
  connectState,
  problem,
  onConnect,
  onCancel
}: {
  service: TAgentVaultMcpAuthorizationService;
  connectState: TConnectState;
  problem: string | null;
  onConnect: () => void;
  onCancel: () => void;
}) => {
  const isUnavailable = service.mcpAvailability !== AgentVaultMcpAvailability.Available;
  let meta: ReactNode;
  let actions: ReactNode;
  if (isUnavailable) {
    meta = (
      <Badge
        tone="soft"
        reason={
          MCP_APP_UNAVAILABLE_REASONS[
            service.mcpAvailability as keyof typeof MCP_APP_UNAVAILABLE_REASONS
          ]
        }
      >
        Not available to apps
      </Badge>
    );
  } else if (needsMemberSetup(service) && connectState === "waiting") {
    actions = (
      <Inline gap={4} wrap={false}>
        <Button
          type="button"
          variant="outline"
          size="xs"
          loading
          loadingLabel="Waiting for sign-in"
        >
          Connect
        </Button>
        <Button type="button" variant="ghost" size="xs" onClick={onCancel}>
          Cancel
        </Button>
      </Inline>
    );
  } else if (needsMemberSetup(service)) {
    actions = (
      <Button
        type="button"
        variant="primary"
        size="xs"
        loading={connectState === "loading" || connectState === "saving"}
        onClick={onConnect}
      >
        Connect
      </Button>
    );
  } else if (service.needsPersonalSetup && service.personalValuesSet) {
    meta = (
      <StatusText tone="ok" icon="check-c">
        Connected
      </StatusText>
    );
  }
  return (
    <ListRow
      value={service.id}
      label={service.name}
      media={<ServiceIcon hostPattern={service.hostPattern} serviceType={service.type} />}
      title={isUnavailable ? <Meta mono={false}>{service.name}</Meta> : service.name}
      description={problem ? <StatusText tone="bad">{problem}</StatusText> : undefined}
      meta={meta}
      actions={actions}
    />
  );
};

const McpAuthorize = () => {
  const mode = useV4Mode();
  const agentVault = useV4Adapter("agentVault");
  const search = useSearch({ from: ROUTE });
  const { organizationId, organizations, accountEmail } = useRouteContext({ from: ROUTE });
  const navigate = useNavigate();
  const router = useRouter();
  const location = useLocation();
  const oauth = readMcpAuthorizeOauth(location);
  const params = toRequestParams(oauth, search.orgId);
  const request = agentVault.useMcpAuthorizationRequest(organizationId ?? "", params);
  const createAuthorization = agentVault.useCreateMcpAuthorization();
  const denyAuthorization = agentVault.useDenyMcpAuthorization();
  const [redirectingTo, setRedirectingTo] = useState<"allow" | "deny" | null>(null);
  const [showsAllServices, setShowsAllServices] = useState(false);
  // Prototype: the app reaches everything its member has unless they choose, and can be changed later in Agent
  // connections without signing in again.
  const [allServices, setAllServices] = useState(true);
  const [pickedServiceIds, setPickedServiceIds] = useState<string[]>([]);
  const [allSkills, setAllSkills] = useState(true);
  const [pickedSkills, setPickedSkills] = useState<TAgentVaultSkill[]>([]);
  const serviceOrder = useRef<Map<string, number> | null>(null);
  const resources = useV4Adapter("agentVaultResources");
  const projectId = (params ? request.data?.project?.id : undefined) ?? "";

  // The values dialog opens once the service it edits has loaded.
  const [setupServiceId, setSetupServiceId] = useState<string | null>(null);
  const setupService = resources.useService(projectId, setupServiceId ?? "");
  const isSetupServiceLoaded = Boolean(setupServiceId) && setupService.data?.id === setupServiceId;
  useEffect(() => {
    if (!setupServiceId || isSetupServiceLoaded || setupService.isPending) return;
    failed("Couldn't load this service's setup. Try again.", setupService.error ?? undefined);
    setSetupServiceId(null);
  }, [setupServiceId, isSetupServiceLoaded, setupService.isPending, setupService.error]);

  // One sign-in window at a time, so one row at a time waits on it and shows its failure.
  const connectOauth = resources.useConnectPersonalOauth(projectId);
  const [oauthService, setOauthService] = useState<TAgentVaultMcpAuthorizationService | null>(null);
  const saveOauthConnection = async (authorizationId: string) => {
    if (!oauthService) return;
    const host = hostOf(oauthService.serverUrl ?? "");
    try {
      await connectOauth.mutateAsync({
        serviceId: oauthService.id,
        credentialType: AgentVaultCredentialType.OAuth,
        authorizationId
      });
      saved(`Connected your ${host} account for ${oauthService.name}`);
      await request.refetch();
    } catch (error) {
      failed(`Failed to connect your ${host} account`, error);
    }
  };
  const oauthAuthorize = useOAuthAuthorize({
    onAuthorized: (authorization) => {
      saveOauthConnection(authorization.id).catch(() => undefined);
    }
  });

  const handleConnect = (service: TAgentVaultMcpAuthorizationService) => {
    if (service.credentialType !== AgentVaultCredentialType.OAuth) {
      setSetupServiceId(service.id);
      return;
    }
    setOauthService(service);
    oauthAuthorize.authorize({
      projectId,
      serverUrl: service.serverUrl ?? "",
      serviceId: service.id,
      personal: true
    });
  };

  const connectStateOf = (service: TAgentVaultMcpAuthorizationService): TConnectState => {
    if (setupServiceId === service.id && !isSetupServiceLoaded) return "loading";
    if (oauthService?.id !== service.id) return "idle";
    if (oauthAuthorize.isWaiting) return "waiting";
    return connectOauth.isPending ? "saving" : "idle";
  };

  const data = params ? request.data : undefined;
  const refusal = data?.refusal ?? null;
  const appName = data ? mcpAppLabel(data.app) : "This app";
  const isPkceMissing =
    !oauth.code_challenge ||
    oauth.code_challenge.length < 43 ||
    oauth.code_challenge_method !== "S256";
  const isSwitch =
    refusal?.code === AgentVaultMcpAuthorizationRefusal.SwitchOrg ||
    refusal?.code === AgentVaultMcpAuthorizationRefusal.SubOrg;
  // A sub-organization session switches to the parent organization the server names, the same way.
  const organizationToSwitchTo = isSwitch ? (data?.organization ?? null) : null;

  const returnTo = (callbackUrl: string, outcome: "allow" | "deny") => {
    setRedirectingTo(outcome);
    if (mode === "live") window.location.replace(callbackUrl);
  };

  const handleAllow = async () => {
    if (!data?.organization || !data.project || !params || !oauth.code_challenge) return;
    try {
      const { callbackUrl } = await createAuthorization.mutateAsync({
        clientId: params.clientId,
        redirectUri: params.redirectUri,
        state: oauth.state,
        codeChallenge: oauth.code_challenge,
        codeChallengeMethod: "S256",
        scope: params.scope,
        resource: params.resource,
        orgId: data.organization.id,
        projectId: data.project.id
      });
      rememberApprovedAppAccess(data.app.name, {
        allServices,
        allSkills,
        services: allServices
          ? []
          : (data.services ?? [])
              .filter((service) => pickedServiceIds.includes(service.id))
              .map((service) => service.name),
        skills: allSkills ? [] : pickedSkills.map((skill) => skill.name)
      });
      returnTo(callbackUrl, "allow");
    } catch (error) {
      // An admin may have turned the app off since the page loaded: the reloaded request shows why, and trying again
      // can't help. Any other refusal keeps the toast, since the reload can show a different reason than the server's.
      if (isAxiosError(error) && [400, 403].includes(error.response?.status ?? 0)) {
        const reloaded = await request.refetch().catch(() => null);
        if (reloaded?.data?.refusal?.code === AgentVaultMcpAuthorizationRefusal.AppNotAllowed)
          return;
      }
      failed(`Couldn't connect ${appName}. Try again.`, error);
    }
  };

  const handleDeny = async () => {
    if (!params) return;
    try {
      const { callbackUrl } = await denyAuthorization.mutateAsync({
        clientId: params.clientId,
        redirectUri: params.redirectUri,
        state: oauth.state
      });
      returnTo(callbackUrl, "deny");
    } catch (error) {
      failed("Couldn't deny the request. Try again.", error);
    }
  };

  // The picker issues a token for the organization (after its MFA or SSO) and returns to the stored URL, which asks
  // again. SSO enforcement is checked first because it would open the picker's full list instead.
  const handleSwitchOrganization = (organization: TAgentVaultMcpOrgRef) => {
    const target = organizations.find(({ id }) => id === organization.id);
    const ssoEnforcementError = target ? getSsoEnforcementError(target) : null;
    if (ssoEnforcementError) {
      failed(ssoEnforcementError);
      return;
    }
    if (mode !== "live") return;
    sessionStorage.setItem(
      SessionStorageKeys.ORG_LOGIN_SUCCESS_REDIRECT_URL,
      JSON.stringify({
        expiry: formatISO(addSeconds(new Date(), ORG_SWITCH_RETURN_TTL_SECONDS)),
        data: window.location.href
      })
    );
    navigate({ to: v4Path("/login/select-organization"), search: { org_id: organization.id } });
  };

  const handleChooseOrganization = (organization: TAgentVaultMcpOrgRef) =>
    router.history.replace(mcpAuthorizeHrefWithOrg(location, organization.id));

  if (redirectingTo && data) {
    return (
      <AuthPage
        variant="focused"
        pageTitle={PAGE_TITLE}
        progress={<Exchange request={data} />}
        title={redirectingTo === "allow" ? `${data.app.name} connected` : "Request denied"}
      >
        <StatusText size="md" loading>
          Returning to {appName}
        </StatusText>
      </AuthPage>
    );
  }

  // There's nothing to approve or deny when the link itself is broken: Deny would return to the address that failed.
  let linkError: string | null = null;
  if (!params) linkError = "This sign-in link is missing the app's details.";
  else if (request.error && isBadLink(request.error))
    linkError = serverMessage(request.error) ?? "This sign-in request is invalid.";
  if (linkError) {
    return (
      <AuthPage variant="focused" pageTitle={PAGE_TITLE} title="Connect an app">
        <Alert tone="bad" title={linkError}>
          Go back to the app and connect again.
        </Alert>
      </AuthPage>
    );
  }

  // The host is what tells a lookalike apart, so it stays beside a self-chosen name.
  const allowLabel = data ? `Allow ${mcpAppLabel(data.app)}` : "Allow";
  let denyReason: string | undefined;
  if (!data) denyReason = "Loading the request";
  else if (createAuthorization.isPending) denyReason = `Connecting ${appName}`;
  let allowReason: string | undefined;
  if (!data) allowReason = "Loading the request";
  else if (refusal) allowReason = refusal.message;
  else if (isPkceMissing) allowReason = `${appName} didn't send an S256 PKCE code challenge`;
  // Leaving the page before the sign-in is saved drops it, and the popup closing is invisible to this page, so the
  // reason names the way out.
  else if (oauthService && (oauthAuthorize.isWaiting || connectOauth.isPending))
    allowReason = `Finish or cancel the ${oauthService.name} sign-in first`;
  else if (denyAuthorization.isPending) allowReason = "Denying the request";
  else if (!allServices && pickedServiceIds.length === 0) allowReason = "Pick at least one service";

  const renderBody = () => {
    if (request.isPending) return <Skeleton lines={4} />;
    if (request.error || !data) {
      return (
        <Alert
          tone="bad"
          title="Couldn't load this request."
          actions={
            <Button variant="outline" size="sm" onClick={() => request.refetch()}>
              Try again
            </Button>
          }
        />
      );
    }

    const { services, order } = orderApprovalServices(data.services ?? [], serviceOrder.current);
    serviceOrder.current = order;
    const visibleServices =
      showsAllServices || !allServices ? services : services.slice(0, VISIBLE_SERVICES);
    const servicesNeedingSetup = services.filter(needsMemberSetup);

    return (
      <>
        <DataList
          variant="props"
          items={[
            ...(data.organization ? [["Organization", data.organization.name] as const] : []),
            ...(data.project ? [["Project", data.project.name] as const] : []),
            ...(data.mcpGateway
              ? [
                  [
                    "MCP URL",
                    <Meta
                      key="url"
                      title={`${data.mcpGateway.name}: ${data.mcpGateway.publicUrl}/mcp`}
                    >
                      {data.mcpGateway.publicUrl}/mcp
                    </Meta>
                  ] as const
                ]
              : []),
            ["Account", accountEmail]
          ]}
        />

        {refusal?.code === AgentVaultMcpAuthorizationRefusal.ChooseOrg &&
          Boolean(data.organizations?.length) && (
            <Stack gap={8}>
              <Text>{refusal.message}</Text>
              <List label="Organizations" variant="framed">
                {data.organizations?.map((organization) => (
                  <ListRow
                    key={organization.id}
                    value={organization.id}
                    label={organization.name}
                    title={organization.name}
                    selectable
                    onClick={() => handleChooseOrganization(organization)}
                  />
                ))}
              </List>
            </Stack>
          )}

        {refusal && refusal.code !== AgentVaultMcpAuthorizationRefusal.ChooseOrg && (
          <Alert tone={isSwitch ? "info" : "bad"}>{refusal.message}</Alert>
        )}

        {!refusal && (
          <Stack gap={8}>
            <Text>{appName} will be able to use:</Text>
            <AllOrChoose
              label="Services"
              allLabel="All my services"
              chooseLabel="Choose services"
              isAll={allServices}
              onChange={setAllServices}
            />
            {services.length ? (
              <List
                label="Services"
                variant="framed"
                size="sm"
                selection={allServices ? "none" : "multiple"}
                selectedIds={pickedServiceIds}
                onSelectionChange={setPickedServiceIds}
                footer={
                  services.length > visibleServices.length ? (
                    <Inline justify="between" align="center">
                      <Text muted>+ {services.length - visibleServices.length} more</Text>
                      <Button variant="ghost" size="xs" onClick={() => setShowsAllServices(true)}>
                        Show all
                      </Button>
                    </Inline>
                  ) : undefined
                }
              >
                {visibleServices.map((service) => (
                  <ServiceRow
                    key={service.id}
                    service={service}
                    connectState={connectStateOf(service)}
                    problem={
                      oauthService?.id === service.id && oauthAuthorize.state.status === "failed"
                        ? oauthAuthorize.state.message
                        : null
                    }
                    onConnect={() => handleConnect(service)}
                    onCancel={oauthAuthorize.cancel}
                  />
                ))}
              </List>
            ) : (
              <Text muted>
                No MCP services yet. Once an admin grants you one, {appName} can use it
                without connecting again.
              </Text>
            )}
            {servicesNeedingSetup.length > 0 && (
              <Meta mono={false}>
                {servicesNeedingSetup.length === 1
                  ? `Connect ${servicesNeedingSetup[0].name} to use it in ${appName}.`
                  : `Connect these services to use them in ${appName}.`}
              </Meta>
            )}
            {services.length > 0 && (
              <Meta mono={false}>
                {allServices
                  ? "Includes MCP services you get access to later."
                  : "Only the services you tick."}{" "}
                You can change this later in Agent connections.
              </Meta>
            )}
            <Stack gap={8}>
              <Text>Skills</Text>
              <AllOrChoose
                label="Skills"
                allLabel="All my skills"
                chooseLabel="Choose skills"
                isAll={allSkills}
                onChange={setAllSkills}
              />
              {!allSkills && (
                <SkillsField
                  bare
                  projectId={projectId}
                  value={pickedSkills}
                  onChange={setPickedSkills}
                />
              )}
            </Stack>
          </Stack>
        )}

        {!refusal && isPkceMissing && (
          <Alert tone="bad">
            {appName} didn&apos;t send an S256 PKCE code challenge, which this sign-in needs. Start
            connecting again from the app.
          </Alert>
        )}
      </>
    );
  };

  return (
    <AuthPage
      variant="focused"
      pageTitle={PAGE_TITLE}
      progress={<Exchange request={data} />}
      title={data ? data.app.name : "Connect an app"}
      description={data ? "wants to use your Agent Vault services on your behalf." : undefined}
    >
      <Stack gap={24} {...hueScope(productOf(ProjectType.AgentVault).hue, "pop")}>
        {data && isSelfReportedMcpApp(data.app) && <McpAppHost app={data.app} />}
        {data && isSelfReportedMcpApp(data.app) && (
          <Alert tone="warn">
            Infisical doesn&apos;t recognize this app. Allow it only if you added this MCP URL to it
            yourself.
          </Alert>
        )}
        {renderBody()}
        <Inline gap={8} wrap={false}>
          <Button
            variant="outline"
            size="lg"
            className="flex-1"
            onClick={handleDeny}
            loading={denyAuthorization.isPending}
            disabledReason={denyReason}
          >
            Deny
          </Button>
          {organizationToSwitchTo ? (
            <Button
              variant="accent"
              size="lg"
              className="flex-2"
              onClick={() => handleSwitchOrganization(organizationToSwitchTo)}
            >
              Switch to {organizationToSwitchTo.name}
            </Button>
          ) : (
            <Button
              variant="accent"
              size="lg"
              className="min-w-0 flex-2"
              onClick={handleAllow}
              loading={createAuthorization.isPending}
              disabledReason={allowReason}
              title={allowLabel}
            >
              <span className="min-w-0 truncate">{allowLabel}</span>
            </Button>
          )}
        </Inline>
      </Stack>
      {/* The dialog renders in a portal, outside the Stack's hue, so it carries Agent Vault's own. */}
      <HuePortal hue={productOf(ProjectType.AgentVault).hue} level="pop">
        <PersonalValuesDialog
          projectId={projectId}
          service={isSetupServiceLoaded ? setupService.data : undefined}
          onOpenChange={(open) => {
            if (open) return;
            setSetupServiceId(null);
            request.refetch();
          }}
        />
      </HuePortal>
    </AuthPage>
  );
};

export const AgentVaultMcpAuthorizePage = () => (
  <QueryClientProvider client={liveQueryClient}>
    <TooltipProvider>
      <McpAuthorize />
    </TooltipProvider>
    <Toaster />
  </QueryClientProvider>
);
