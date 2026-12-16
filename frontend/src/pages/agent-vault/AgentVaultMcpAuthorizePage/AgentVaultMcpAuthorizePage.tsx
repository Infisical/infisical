import { ReactNode, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import axios from "axios";
import { addSeconds, formatISO } from "date-fns";
import {
  ArrowLeftRightIcon,
  CheckCircle2,
  CheckIcon,
  Loader2,
  ShieldAlertIcon,
  XCircleIcon
} from "lucide-react";

import { McpAppIcon, McpAppName } from "@app/components/agent-vault/McpApp";
import {
  MCP_APP_UNAVAILABLE_LABEL,
  MCP_APP_UNAVAILABLE_REASONS
} from "@app/components/agent-vault/mcpAppAvailability";
import { PersonalValuesDialog } from "@app/components/agent-vault/PersonalValuesDialog";
import { hostOf } from "@app/components/agent-vault/service-sheet/serviceSchema";
import { useOAuthAuthorize } from "@app/components/agent-vault/service-sheet/useOAuthAuthorize";
import { ServiceIcon } from "@app/components/agent-vault/ServiceIconStack";
import { createNotification } from "@app/components/notifications";
import { PageTitle } from "@app/components/PageTitle";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardDescription,
  CardTitle,
  OrgIcon,
  ProjectIcon,
  Skeleton,
  Spinner,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import { cn } from "@app/components/v3/utils";
import { SessionStorageKeys } from "@app/const";
import { useUser } from "@app/context";
import { mcpAppLabel } from "@app/helpers/agentVaultMcpApps";
import {
  mcpAuthorizeHrefWithOrg,
  orderApprovalServices,
  readMcpAuthorizeOauth
} from "@app/helpers/agentVaultMcpAuthorize";
import {
  AgentVaultCredentialType,
  AgentVaultMcpAuthorizationRefusal,
  AgentVaultMcpAvailability,
  useConnectAgentVaultPersonalOauth,
  useCreateAgentVaultMcpAuthorization,
  useDenyAgentVaultMcpAuthorization,
  useGetAgentVaultMcpAuthorizationRequest,
  useGetAgentVaultService
} from "@app/hooks/api/agentVault";
import {
  TAgentVaultMcpAuthorizationRequest,
  TAgentVaultMcpAuthorizationService,
  TAgentVaultMcpOrgRef,
  TAgentVaultService
} from "@app/hooks/api/agentVault/types";
import { useGetOrganizationsWithSubOrgs } from "@app/hooks/api/organization/queries";
import { useImplicitProjectId } from "@app/hooks/useImplicitProjectId";
import { getSsoEnforcementError } from "@app/pages/auth/SelectOrgPage/SelectOrg.utils";

import { toAuthorizationRequestParams } from "./authorizeSearch";

// Long enough to pick an organization and pass its MFA or SSO before returning here.
const ORG_SWITCH_RETURN_TTL_SECONDS = 300;

const PAGE_TITLE = "Connect an App";

const errorMessageOf = (error: unknown) =>
  axios.isAxiosError<{ message?: unknown }>(error) &&
  typeof error.response?.data?.message === "string"
    ? error.response.data.message
    : null;

const DetailRow = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="flex min-h-10 items-center justify-between gap-4 px-3.5 py-2">
    <dt className="shrink-0 text-xs text-accent">{label}</dt>
    <dd className="flex min-w-0 items-center justify-end gap-2 text-sm text-foreground">
      {children}
    </dd>
  </div>
);

const VISIBLE_SERVICES = 5;

const needsMemberSetup = (service: TAgentVaultMcpAuthorizationService) =>
  service.mcpAvailability === AgentVaultMcpAvailability.Available &&
  service.needsPersonalSetup &&
  !service.personalValuesSet;

type TConnectState = "idle" | "loading" | "waiting" | "saving";

const ServiceRow = ({
  service,
  canConnect,
  connectState,
  problem,
  onConnect,
  onCancel
}: {
  service: TAgentVaultMcpAuthorizationService;
  canConnect: boolean;
  connectState: TConnectState;
  problem: string | null;
  onConnect: () => void;
  onCancel: () => void;
}) => {
  const isUnavailable = service.mcpAvailability !== AgentVaultMcpAvailability.Available;

  let action: ReactNode = null;
  if (isUnavailable) {
    action = (
      <Tooltip>
        <TooltipTrigger asChild>
          <Badge variant="neutral">{MCP_APP_UNAVAILABLE_LABEL}</Badge>
        </TooltipTrigger>
        <TooltipContent className="max-w-xs">
          {
            MCP_APP_UNAVAILABLE_REASONS[
              service.mcpAvailability as keyof typeof MCP_APP_UNAVAILABLE_REASONS
            ]
          }
        </TooltipContent>
      </Tooltip>
    );
  } else if (needsMemberSetup(service) && connectState === "waiting") {
    action = (
      <div className="flex shrink-0 items-center gap-1">
        <Button type="button" variant="outline" size="xs" isDisabled>
          <Spinner size="xs" variant="av" />
          Waiting for sign-in...
        </Button>
        <Button type="button" variant="ghost" size="xs" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    );
  } else if (needsMemberSetup(service)) {
    action = (
      <Button
        type="button"
        variant="av"
        size="xs"
        className="shrink-0"
        isPending={connectState === "loading" || connectState === "saving"}
        isDisabled={!canConnect}
        onClick={onConnect}
      >
        Connect
      </Button>
    );
  } else if (service.needsPersonalSetup && service.personalValuesSet) {
    action = (
      <span className="flex shrink-0 items-center gap-1 text-xs text-success">
        <CheckIcon className="size-3.5" />
        Connected
      </span>
    );
  }

  return (
    <li className="flex min-h-10 items-center gap-2.5 px-3.5 py-1.5 text-sm">
      <ServiceIcon hostPattern={service.hostPattern} serviceType={service.type} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className={cn("truncate", isUnavailable && "text-muted")}>{service.name}</span>
        {problem && <span className="text-xs text-danger">{problem}</span>}
      </span>
      {action}
    </li>
  );
};

export const AgentVaultMcpAuthorizePage = () => {
  const search = useSearch({
    from: "/_authenticate/_inject-org-details/agent-vault/mcp/authorize"
  });
  const navigate = useNavigate();
  const router = useRouter();
  const location = useLocation();
  const oauth = readMcpAuthorizeOauth(location);
  const { user } = useUser();
  const implicitProjectId = useImplicitProjectId();

  const params = toAuthorizationRequestParams({ ...oauth, orgId: search.orgId });
  const {
    data: request,
    error: requestError,
    isPending: isRequestPending,
    refetch: refetchRequest
  } = useGetAgentVaultMcpAuthorizationRequest(params);
  const { data: userOrganizations } = useGetOrganizationsWithSubOrgs();

  const createAuthorization = useCreateAgentVaultMcpAuthorization();
  const denyAuthorization = useDenyAgentVaultMcpAuthorization();
  const [redirectingTo, setRedirectingTo] = useState<"allow" | "deny" | null>(null);

  const [serviceIdToConnect, setServiceIdToConnect] = useState<string | null>(null);
  const [showsAllServices, setShowsAllServices] = useState(false);
  const serviceOrder = useRef<Map<string, number> | null>(null);
  const [serviceToSetUp, setServiceToSetUp] = useState<TAgentVaultService | null>(null);
  const projectId = request?.project?.id ?? "";
  // The dialog reads its project from route context, which beforeLoad sets once the server names the project.
  const canConnect = Boolean(projectId) && implicitProjectId === projectId;
  // A request that loaded only after beforeLoad failed (a retry, or the refetch on mount) never published its project,
  // so the route runs beforeLoad again once for it.
  const invalidatedForProjectId = useRef<string | null>(null);
  useEffect(() => {
    if (!projectId || canConnect || invalidatedForProjectId.current === projectId) return;
    invalidatedForProjectId.current = projectId;
    router.invalidate();
  }, [projectId, canConnect, router]);
  const connectOauth = useConnectAgentVaultPersonalOauth(projectId);
  // One sign-in window at a time, so one row at a time waits on it and shows its failure.
  const [oauthService, setOauthService] = useState<TAgentVaultMcpAuthorizationService | null>(null);
  const saveOauthConnection = async (authorizationId: string) => {
    if (!oauthService) return;
    try {
      await connectOauth.mutateAsync({
        serviceId: oauthService.id,
        credentialType: AgentVaultCredentialType.OAuth,
        authorizationId
      });
      createNotification({
        text: `Connected your ${hostOf(oauthService.serverUrl ?? "")} account for ${oauthService.name}`,
        type: "success"
      });
      await refetchRequest();
    } catch {
      // A refused save is reported by the request's error toast.
    }
  };
  const oauthAuthorize = useOAuthAuthorize({
    onAuthorized: (authorization) => saveOauthConnection(authorization.id)
  });
  const isOauthWaiting =
    oauthAuthorize.state.status === "starting" || oauthAuthorize.state.status === "pending";
  // Leaving the page before the sign-in is saved drops it, and the popup closing is invisible to this page, so Allow
  // waits and its tooltip names the way out.
  const isConnectInProgress = Boolean(oauthService) && (isOauthWaiting || connectOauth.isPending);

  const handleConnect = (service: TAgentVaultMcpAuthorizationService) => {
    if (service.credentialType !== AgentVaultCredentialType.OAuth) {
      setServiceIdToConnect(service.id);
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
    if (serviceIdToConnect === service.id) return "loading";
    if (oauthService?.id !== service.id) return "idle";
    if (isOauthWaiting) return "waiting";
    return connectOauth.isPending ? "saving" : "idle";
  };

  const { data: serviceToConnect, isError: isServiceLoadFailed } = useGetAgentVaultService(
    canConnect ? projectId : "",
    canConnect ? (serviceIdToConnect ?? "") : ""
  );
  useEffect(() => {
    if (!serviceIdToConnect) return;
    if (serviceToConnect?.id === serviceIdToConnect) {
      setServiceToSetUp(serviceToConnect);
      setServiceIdToConnect(null);
    } else if (isServiceLoadFailed) {
      setServiceIdToConnect(null);
      createNotification({
        type: "error",
        text: "Couldn't load this service's setup. Try again, or set it up later under Services."
      });
    }
  }, [serviceIdToConnect, serviceToConnect, isServiceLoadFailed]);

  // Once the server has accepted the client and redirect URI, Deny can always send the user back to the app.
  const canDeny = Boolean(request) && !redirectingTo;
  const isPkceMissing =
    !oauth.code_challenge ||
    oauth.code_challenge.length < 43 ||
    oauth.code_challenge_method !== "S256";
  const refusal = request?.refusal ?? null;
  const appName = request ? mcpAppLabel(request.app) : "This app";

  const handleAllow = async () => {
    if (!request?.organization || !request.project || !params || !oauth.code_challenge) return;
    try {
      const { callbackUrl } = await createAuthorization.mutateAsync({
        clientId: params.clientId,
        redirectUri: params.redirectUri,
        state: oauth.state,
        codeChallenge: oauth.code_challenge,
        codeChallengeMethod: "S256",
        scope: params.scope,
        resource: params.resource,
        orgId: request.organization.id,
        projectId: request.project.id
      });
      setRedirectingTo("allow");
      window.location.replace(callbackUrl);
    } catch {
      // The global request handler shows the server's reason, and Deny still works.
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
      setRedirectingTo("deny");
      window.location.replace(callbackUrl);
    } catch {
      // The global request handler shows the server's reason.
    }
  };

  // The org picker issues a token for the organization (after its MFA or SSO) and returns to the stored URL, which
  // asks again. SSO enforcement is checked first because it would open the picker's full list instead.
  const handleSwitchOrganization = (organization: TAgentVaultMcpOrgRef) => {
    const target = userOrganizations?.find(({ id }) => id === organization.id);
    const ssoEnforcementError = target ? getSsoEnforcementError(target) : null;
    if (ssoEnforcementError) {
      createNotification({ text: ssoEnforcementError, type: "error" });
      return;
    }

    sessionStorage.setItem(
      SessionStorageKeys.ORG_LOGIN_SUCCESS_REDIRECT_URL,
      JSON.stringify({
        expiry: formatISO(addSeconds(new Date(), ORG_SWITCH_RETURN_TTL_SECONDS)),
        data: window.location.href
      })
    );
    navigate({ to: "/login/select-organization", search: { org_id: organization.id } });
  };

  const handleChooseOrganization = (organization: TAgentVaultMcpOrgRef) =>
    router.history.replace(mcpAuthorizeHrefWithOrg(location, organization.id));

  if (redirectingTo) {
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center bg-page px-4">
        <PageTitle title={PAGE_TITLE} />
        <Card className="w-full max-w-md items-center text-center">
          <div
            className={
              redirectingTo === "allow"
                ? "flex size-16 items-center justify-center rounded-full bg-success/10"
                : "flex size-16 items-center justify-center rounded-full bg-neutral/10"
            }
          >
            {redirectingTo === "allow" ? (
              <CheckCircle2 className="size-8 text-success" />
            ) : (
              <XCircleIcon className="size-8 text-muted" />
            )}
          </div>
          <CardTitle className="justify-center">
            {redirectingTo === "allow" ? `${appName} Connected` : "Request Denied"}
          </CardTitle>
          <CardDescription className="flex items-center justify-center gap-2">
            <Loader2 className="size-3.5 animate-spin" />
            Returning to {appName}
          </CardDescription>
        </Card>
      </div>
    );
  }

  // There's nothing to approve or deny when the link itself is broken: Deny would return to the address that failed.
  const requestStatus = axios.isAxiosError(requestError)
    ? requestError.response?.status
    : undefined;
  let linkError: string | null = null;
  if (!params) linkError = "This sign-in link is missing the app's details.";
  else if (
    requestStatus !== undefined &&
    requestStatus >= 400 &&
    requestStatus < 500 &&
    requestStatus !== 429
  )
    linkError = errorMessageOf(requestError) ?? "This sign-in request is invalid.";
  if (linkError) {
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center bg-page px-4">
        <PageTitle title={PAGE_TITLE} />
        <link rel="icon" href="/infisical.ico" />
        <Card className="w-full max-w-md gap-4 p-6">
          <CardTitle className="justify-center font-alliance text-xl font-normal">
            {PAGE_TITLE}
          </CardTitle>
          <Alert variant="danger">
            <AlertDescription>{linkError}</AlertDescription>
          </Alert>
          <p className="text-sm text-label">Go back to the app and connect again.</p>
        </Card>
      </div>
    );
  }

  const renderHeader = (loadedRequest: TAgentVaultMcpAuthorizationRequest | undefined) => (
    <div className="flex flex-col items-center gap-3 text-center">
      <div className="flex items-center gap-3">
        {loadedRequest ? (
          <McpAppIcon app={loadedRequest.app} className="size-13 rounded-lg text-xl" />
        ) : (
          <Skeleton className="size-13 rounded-lg" />
        )}
        <div aria-hidden className="flex items-center gap-1 text-muted">
          <span className="w-3.5 border-t border-dashed border-current" />
          <ArrowLeftRightIcon className="size-3.5" />
          <span className="w-3.5 border-t border-dashed border-current" />
        </div>
        <div className="flex size-13 items-center justify-center rounded-lg border border-border bg-container">
          <img src="/images/gradientLogo.svg" className="w-7" alt="Infisical" />
        </div>
      </div>
      {loadedRequest ? (
        <div className="flex flex-col items-center gap-1">
          <h1 className="flex max-w-full items-center justify-center font-alliance text-xl font-normal text-foreground">
            <McpAppName app={loadedRequest.app} />
          </h1>
          <p className="max-w-84 text-sm text-label">
            wants to use your Agent Vault services on your behalf.
          </p>
          {loadedRequest.app.key === null && (
            <p className="max-w-84 text-xs text-accent">
              Infisical doesn&apos;t recognize this app. Allow it only if you added this MCP URL to
              it yourself.
            </p>
          )}
        </div>
      ) : (
        <div className="flex w-full flex-col items-center gap-2">
          <Skeleton className="h-6 w-1/3" />
          <Skeleton className="h-4 w-2/3" />
        </div>
      )}
    </div>
  );

  const renderBody = () => {
    if (isRequestPending) return <Skeleton className="h-48 w-full" />;
    if (requestError || !request) {
      return (
        <Alert variant="danger">
          <AlertDescription className="flex flex-col items-start gap-2">
            Couldn&apos;t load this request.
            <Button
              variant="outline"
              size="xs"
              onClick={() => {
                refetchRequest();
                router.invalidate();
              }}
            >
              Try again
            </Button>
          </AlertDescription>
        </Alert>
      );
    }

    const { services, order } = orderApprovalServices(request.services ?? [], serviceOrder.current);
    serviceOrder.current = order;
    const visibleServices = showsAllServices ? services : services.slice(0, VISIBLE_SERVICES);
    const servicesNeedingSetup = services.filter(needsMemberSetup);
    const isSwitch =
      refusal?.code === AgentVaultMcpAuthorizationRefusal.SwitchOrg ||
      refusal?.code === AgentVaultMcpAuthorizationRefusal.SubOrg;

    return (
      <>
        <dl className="divide-y divide-border rounded-lg border border-border bg-container">
          {request.organization && (
            <DetailRow label="Organization">
              <OrgIcon aria-hidden className="size-3.5 shrink-0 text-org" />
              <span className="min-w-0 truncate">{request.organization.name}</span>
            </DetailRow>
          )}
          {request.project && (
            <DetailRow label="Project">
              <ProjectIcon aria-hidden className="size-3.5 shrink-0 text-product-av" />
              <span className="min-w-0 truncate">{request.project.name}</span>
            </DetailRow>
          )}
          {request.mcpGateway && (
            <DetailRow label="MCP URL">
              <code
                title={`${request.mcpGateway.name}: ${request.mcpGateway.publicUrl}/mcp`}
                className="min-w-0 truncate font-mono text-xs"
              >
                {request.mcpGateway.publicUrl}/mcp
              </code>
            </DetailRow>
          )}
          <DetailRow label="Account">
            <span className="min-w-0 truncate">{user.email || user.username}</span>
          </DetailRow>
        </dl>

        {refusal?.code === AgentVaultMcpAuthorizationRefusal.ChooseOrg &&
          Boolean(request.organizations?.length) && (
            <div className="flex flex-col gap-2">
              <p className="text-sm text-foreground">{refusal.message}</p>
              <ul className="divide-y divide-border rounded-lg border border-border bg-container">
                {request.organizations?.map((organization) => (
                  <li key={organization.id}>
                    <button
                      type="button"
                      className="flex w-full items-center gap-2 px-3.5 py-2.5 text-left text-sm outline-hidden hover:bg-container-hover focus-visible:bg-container-hover"
                      onClick={() => handleChooseOrganization(organization)}
                    >
                      <OrgIcon aria-hidden className="size-3.5 shrink-0 text-org" />
                      <span className="min-w-0 flex-1 truncate">{organization.name}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

        {refusal && refusal.code !== AgentVaultMcpAuthorizationRefusal.ChooseOrg && (
          <Alert variant={isSwitch ? "info" : "danger"}>
            {!isSwitch && <ShieldAlertIcon />}
            <AlertDescription>{refusal.message}</AlertDescription>
          </Alert>
        )}

        {!refusal && (
          <div className="flex flex-col gap-2">
            <p className="text-sm font-medium text-foreground">{appName} will be able to use:</p>
            {services.length ? (
              <ul className="divide-y divide-border rounded-lg border border-border bg-container">
                {visibleServices.map((service) => (
                  <ServiceRow
                    key={service.id}
                    service={service}
                    // A sign-in needs only the project; the values dialog also reads it from route context.
                    canConnect={
                      service.credentialType === AgentVaultCredentialType.OAuth
                        ? Boolean(projectId)
                        : canConnect
                    }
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
                {services.length > visibleServices.length && (
                  <li className="flex min-h-10 items-center justify-between gap-3 px-3.5 py-1.5">
                    <span className="text-sm text-label">
                      + {services.length - visibleServices.length} more
                    </span>
                    <Button variant="ghost" size="xs" onClick={() => setShowsAllServices(true)}>
                      Show All
                    </Button>
                  </li>
                )}
              </ul>
            ) : (
              <p className="text-sm text-label">
                No MCP services yet. Once your access bundles include one, {appName} can use it
                without connecting again.
              </p>
            )}
            {servicesNeedingSetup.length > 0 && (
              <p className="text-xs text-accent">
                {servicesNeedingSetup.length === 1
                  ? `Connect ${servicesNeedingSetup[0].name} to use it in ${appName}.`
                  : `Connect these services to use them in ${appName}.`}
              </p>
            )}
            {services.length > 0 && (
              <p className="text-xs text-accent">
                Includes MCP services you get access to later. You can disconnect it in Sessions.
              </p>
            )}
          </div>
        )}

        {!refusal && isPkceMissing && (
          <Alert variant="danger">
            <AlertDescription>
              {appName} didn&apos;t send an S256 PKCE code challenge, which this sign-in needs.
              Start connecting again from the app.
            </AlertDescription>
          </Alert>
        )}
      </>
    );
  };

  // A sub-organization session switches to the parent organization the server names, the same way.
  const organizationToSwitchTo =
    refusal?.code === AgentVaultMcpAuthorizationRefusal.SwitchOrg ||
    refusal?.code === AgentVaultMcpAuthorizationRefusal.SubOrg
      ? (request?.organization ?? null)
      : null;

  return (
    <div className="flex h-dvh flex-col items-center overflow-y-auto bg-page px-4 py-10">
      <PageTitle title={PAGE_TITLE} />
      <link rel="icon" href="/infisical.ico" />

      <Card className="my-auto w-full max-w-md shrink-0 gap-5 p-6 pt-7">
        {renderHeader(request)}
        {renderBody()}

        <div className="grid grid-cols-[1fr_2fr] gap-2">
          <Button
            variant="outline"
            isFullWidth
            onClick={handleDeny}
            isPending={denyAuthorization.isPending}
            isDisabled={!canDeny || createAuthorization.isPending}
          >
            Deny
          </Button>
          {organizationToSwitchTo ? (
            <Button
              variant="org"
              isFullWidth
              className="min-w-0"
              onClick={() => handleSwitchOrganization(organizationToSwitchTo)}
            >
              <span className="truncate">Switch to {organizationToSwitchTo.name}</span>
            </Button>
          ) : (
            <Tooltip>
              <TooltipTrigger asChild>
                {/* A disabled button gets no pointer events, so the wrapper carries the tooltip. */}
                <span className="min-w-0">
                  <Button
                    variant="av"
                    isFullWidth
                    className="min-w-0"
                    onClick={handleAllow}
                    isPending={createAuthorization.isPending}
                    isDisabled={
                      !request ||
                      Boolean(refusal) ||
                      isPkceMissing ||
                      denyAuthorization.isPending ||
                      isConnectInProgress
                    }
                  >
                    {request ? (
                      <span className="flex min-w-0 items-center gap-1">
                        <span className="truncate">Allow {request.app.name}</span>
                        {/* The host is what tells a lookalike apart, so only the self-chosen name truncates. */}
                        {request.app.key === null && request.app.host && (
                          <span className="flex-none">({request.app.host})</span>
                        )}
                      </span>
                    ) : (
                      "Allow"
                    )}
                  </Button>
                </span>
              </TooltipTrigger>
              {isConnectInProgress && (
                <TooltipContent>
                  Finish or cancel the {oauthService?.name} sign-in first
                </TooltipContent>
              )}
            </Tooltip>
          )}
        </div>
      </Card>

      {canConnect && (
        <PersonalValuesDialog
          target={serviceToSetUp ? { service: serviceToSetUp } : null}
          onOpenChange={(isOpen) => {
            if (isOpen) return;
            setServiceToSetUp(null);
            refetchRequest();
          }}
        />
      )}
    </div>
  );
};
