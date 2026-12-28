import { useState } from "react";
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { Link } from "@infisical/cipher/ui/link";
import { List, ListRow } from "@infisical/cipher/ui/list";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { Pagination } from "@infisical/cipher/ui/pagination";
import { SmallText, StatusText } from "@infisical/cipher/ui/text";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { useParams } from "@tanstack/react-router";
import { formatDistanceToNowStrict } from "date-fns";

import { hostPatternOf } from "@app/components/agent-vault/service-sheet/serviceSchema";
import { serviceTargetText } from "@app/components/agent-vault/serviceConnection";
import { PageTitle } from "@app/components/PageTitle";
import {
  ProjectPermissionAgentVaultProxyActions,
  ProjectPermissionAgentVaultSessionActions,
  ProjectPermissionAgentVaultSkillActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { mcpAppLabel } from "@app/helpers/agentVaultMcpApps";
import { unavailableMcpGatewayOptionReason } from "@app/helpers/agentVaultMcpGateways";
import {
  canManageAgentVaultGrants,
  canManageAgentVaultProxies,
  canManageAgentVaultServices
} from "@app/helpers/agentVaultPermissions";
import type { AgentVaultTemplate } from "@app/helpers/agentVaultTemplates";
import { useLocalStorageState } from "@app/hooks";
import { AgentVaultSessionScope, AgentVaultSessionStatus } from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultSessionList } from "@app/hooks/api/agentVault/queries";
import type {
  TAgentVaultProjectService,
  TAgentVaultService,
  TAgentVaultSession
} from "@app/hooks/api/agentVault/types";
import { useResetPageHelper } from "@app/hooks/useResetPageHelper";

import { useProjectPermission } from "../../access/permissions";
import { useV4Adapter } from "../../data/adapters";
import { orgHref, useGo, v4Path } from "../../links";
import { PageLoader } from "../../shell/project-gate";
import {
  CreateSessionSheet,
  useCanStartSession
} from "../AgentVaultSessionsPage/create-session-sheet";
import type { TSessionStart } from "../AgentVaultSessionsPage/sandbox";
import { AgentVaultDocs } from "../resources/agent-vault-utils";
import { ConnectAppDialog } from "../resources/connect-app-dialog";
import type { TConnectAppGuide } from "../resources/connect-app-guides";
import { McpAppHost, McpAppMedia } from "../resources/mcp-app";
import { useAgentVaultMcpEndpoints } from "../resources/mcp-endpoints";
import { ConnectionCell, useConnectService } from "../resources/my-services-table";
import { PersonalValuesDialog } from "../resources/personal-values-dialog";
import { ServiceSheet } from "../resources/service-sheet";
import { ServiceGlyphList, serviceMedia } from "../resources/shared";
import { ConnectAgent, connectAppBlockerOf } from "./connect-agent";
import { canStartSessionWith, HomeStepState, homeSetupOf, proxyStateOf } from "./home-setup";
import { PathStrip } from "./path-strip";
import { useAgentVaultSetupProgress } from "./setup-progress";
import { SetupSteps } from "./setup-steps";

// Counts come from the response's total.
const SESSION_LIMIT = 50;
const PROXY_LIMIT = 20;
const SIGN_IN_ROWS = 3;
const AGENT_ROWS = 5;
const AGENT_LOGOS = 4;
const NOTHING_DISMISSED: Record<string, boolean | undefined> = {};

const agentName = (session: TAgentVaultSession) =>
  session.client ? mcpAppLabel(session.client) : (session.label ?? "Unnamed session");

const AgentMedia = ({ session, size }: { session: TAgentVaultSession; size?: "sm" | "md" }) =>
  session.client ? (
    <McpAppMedia app={session.client} size={size} />
  ) : (
    <Icon name="terminal" size={16} />
  );

const ago = (value: string) =>
  Date.now() - new Date(value).getTime() < 60_000
    ? "just now"
    : formatDistanceToNowStrict(new Date(value), { addSuffix: true });

const ServicesToSignIn = ({
  services,
  canManage,
  signIn,
  onConnect,
  onEdit
}: {
  services: TAgentVaultService[];
  canManage: boolean;
  signIn: ReturnType<typeof useConnectService>["signIn"];
  onConnect: (service: TAgentVaultService) => void;
  /** Set for whoever can fix a shared sign-in. */
  onEdit?: (service: TAgentVaultService) => void;
}) => {
  const [isExpanded, setIsExpanded] = useState(false);
  const shown = isExpanded ? services : services.slice(0, SIGN_IN_ROWS);
  const more = services.length - shown.length;
  return (
    <Stack gap={8}>
      <List label="Services that need a sign-in" variant="framed">
        {shown.map((service) => (
          <ListRow
            key={service.id}
            value={service.id}
            label={service.name}
            title={service.name}
            description={service.description ?? serviceTargetText(service)}
            media={serviceMedia(service)}
            actions={
              onEdit && !service.personalValues ? (
                <Button variant="outline" size="xs" onClick={() => onEdit(service)}>
                  Fix sign-in
                </Button>
              ) : (
                <ConnectionCell
                  service={service}
                  canManage={canManage}
                  signIn={signIn}
                  onConnect={onConnect}
                />
              )
            }
          />
        ))}
      </List>
      {more > 0 && (
        <Inline>
          <Button variant="ghost" size="sm" onClick={() => setIsExpanded(true)}>
            {`Show ${more} more`}
          </Button>
        </Inline>
      )}
    </Stack>
  );
};

/** The caller's active agents, apps and sessions alike. No other page lists a member's sessions. */
const YourAgents = ({
  orgId,
  projectId,
  firstPage,
  areOthersConnected,
  onConnect
}: {
  orgId: string;
  projectId: string;
  /** What Home already loaded, shown on page 1 until this has its own rows. */
  firstPage?: TAgentVaultSessionList;
  areOthersConnected: boolean;
  onConnect: () => void;
}) => {
  const [page, setPage] = useState(1);
  const offset = (page - 1) * AGENT_ROWS;
  const agentVault = useV4Adapter("agentVault");
  const refreshSessions = agentVault.useRefreshSessions(orgId, projectId);
  const { data: ownPage, error } = agentVault.useSessions(orgId, projectId, {
    scope: AgentVaultSessionScope.Mine,
    statuses: [AgentVaultSessionStatus.Active],
    limit: AGENT_ROWS,
    offset
  });
  const data = ownPage ?? (page === 1 ? firstPage : undefined);
  // Outlives a page that fails, so the way back to the others stays.
  const totalCount = (data ?? firstPage)?.totalCount ?? 0;
  useResetPageHelper({ totalCount, offset, setPage });
  return (
    <List
      label="Your agents"
      title="Your agents"
      count={totalCount || undefined}
      countPlacement="title"
      variant="framed"
      footer={
        totalCount > AGENT_ROWS && (
          <Pagination
            label="Agent pages"
            variant="compact"
            page={page}
            onPageChange={setPage}
            total={totalCount}
            pageSize={AGENT_ROWS}
          />
        )
      }
      empty={
        error && !data ? (
          <EmptyState
            ghost={false}
            size="sm"
            media="bare"
            icon="alert"
            title="Couldn't load these agents"
            actions={
              <Button variant="outline" size="sm" onClick={() => refreshSessions()}>
                Try again
              </Button>
            }
          />
        ) : (
          <EmptyState
            ghost={false}
            size="sm"
            media="bare"
            icon="cable"
            title={
              areOthersConnected ? "None of the connected agents are yours" : "No agents connected"
            }
            description="Connect one to use these services from Claude, ChatGPT or another app."
            actions={
              <Button variant="outline" size="sm" onClick={onConnect}>
                Connect an agent
              </Button>
            }
          />
        )
      }
    >
      {data?.sessions.slice(0, AGENT_ROWS).map((session) => (
        <ListRow
          key={session.id}
          value={session.id}
          label={agentName(session)}
          title={session.client ? session.client.name : agentName(session)}
          badge={session.client ? <McpAppHost app={session.client} /> : undefined}
          media={<AgentMedia session={session} />}
          description={
            session.client
              ? `Connected ${ago(session.createdAt)}`
              : `Session created ${ago(session.createdAt)}`
          }
        />
      ))}
    </List>
  );
};

const isSharedWithSomeone = ({ accessCounts }: TAgentVaultProjectService) =>
  !accessCounts || accessCounts.users + accessCounts.groups + accessCounts.machineIdentities > 0;

const NextSteps = ({
  projectId,
  base,
  isUnshared,
  offersProxy,
  offersMcpGateway
}: {
  projectId: string;
  base: string;
  isUnshared: boolean;
  offersProxy: boolean;
  offersMcpGateway: boolean;
}) => {
  const go = useGo();
  const [dismissed, setDismissed] = useLocalStorageState(
    "agentVaultHomeNextStepsDismissed",
    NOTHING_DISMISSED
  );
  if (dismissed?.[projectId] || (!isUnshared && !offersProxy && !offersMcpGateway)) return null;
  return (
    <Card
      title="When you need more"
      action={
        <Button
          variant="ghost"
          size="icon-sm"
          icon="x"
          iconOnly
          onClick={() => setDismissed((current) => ({ ...current, [projectId]: true }))}
        >
          Hide these suggestions
        </Button>
      }
    >
      <List label="Suggestions" variant="flush">
        {isUnshared && (
          <ListRow
            value="share"
            label="Give your team access"
            title="Give your team access"
            description="Only project admins can use these services so far. Add members, then grant them a service or an access bundle."
            media={<Icon name="users" />}
            actions={
              <Button
                variant="outline"
                size="sm"
                onClick={() => go(`${base}/services?selectedTab=all`)}
              >
                Grant access
              </Button>
            }
          />
        )}
        {offersProxy && (
          <ListRow
            value="proxy"
            label="Run your own agents"
            title="Run your own agents"
            description="A proxy lets agents you start with the Infisical CLI or in a sandbox use any API or database, not only MCP services."
            media={<Icon name="server" />}
            actions={
              <Button variant="outline" size="sm" onClick={() => go(`${base}/proxies?create=true`)}>
                Set up a proxy
              </Button>
            }
          />
        )}
        {offersMcpGateway && (
          <ListRow
            value="mcp-gateway"
            label="Keep app traffic in your network"
            title="Keep app traffic in your network"
            description="Host the MCP gateway yourself to reach private MCP servers."
            media={<Icon name="globe" />}
            actions={
              <Button
                variant="outline"
                size="sm"
                onClick={() => go(`${base}/mcp-gateways?create=true`)}
              >
                Host a gateway
              </Button>
            }
          />
        )}
      </List>
    </Card>
  );
};

const Home = ({ orgId, projectId }: { orgId: string; projectId: string }) => {
  const go = useGo();
  const base = orgHref(orgId, `/projects/agent-vault/${projectId}`);
  const resources = useV4Adapter("agentVaultResources");
  const agentVault = useV4Adapter("agentVault");
  const { permission, isPending: isPermissionPending } = useProjectPermission(projectId);
  const canManageServices = canManageAgentVaultServices(permission);
  const canManageProxies = canManageAgentVaultProxies(permission);
  const canReadProxies = permission.can(
    ProjectPermissionAgentVaultProxyActions.Read,
    ProjectPermissionSub.AgentVaultProxies
  );
  const canReadAnySession = permission.can(
    ProjectPermissionAgentVaultSessionActions.ReadAny,
    ProjectPermissionSub.AgentVaultSessions
  );

  const canReadSkills = permission.can(
    ProjectPermissionAgentVaultSkillActions.Read,
    ProjectPermissionSub.AgentVaultSkills
  );

  // Whoever manages services reaches every one of them, so theirs is the whole project's list.
  const reachable = resources.useAllServices(
    projectId,
    { granted: canManageServices ? undefined : true },
    { enabled: !isPermissionPending }
  );
  const skills = resources.useSkills(projectId, { limit: 1 }, { enabled: canReadSkills });
  const own = agentVault.useSessions(orgId, projectId, {
    scope: AgentVaultSessionScope.Mine,
    statuses: [AgentVaultSessionStatus.Active],
    limit: SESSION_LIMIT
  });
  const everyone = agentVault.useSessions(
    orgId,
    projectId,
    {
      scope: AgentVaultSessionScope.All,
      statuses: [AgentVaultSessionStatus.Active],
      limit: SESSION_LIMIT
    },
    { enabled: canReadAnySession }
  );
  const proxies = agentVault.useProxies(
    orgId,
    projectId,
    { limit: PROXY_LIMIT },
    { enabled: canReadProxies }
  );
  const mcpEndpoints = useAgentVaultMcpEndpoints(projectId);
  const progress = useAgentVaultSetupProgress(orgId, projectId);
  const canStartSession = useCanStartSession(orgId, projectId);

  const services = reachable.data ?? [];
  const serviceCount = services.length;
  const hasSkills = Boolean(skills.data?.totalCount);
  const ownCount = own.data?.totalCount ?? 0;
  const shownAgents = canManageServices && canReadAnySession ? everyone.data : own.data;
  const agentCount = shownAgents?.totalCount ?? 0;
  const setup = homeSetupOf({ services, hasSkills, canAddServices: canManageServices });
  const isLive =
    (serviceCount > 0 || hasSkills) && (ownCount > 0 || agentCount > 0 || progress.hasAgent);
  // Once agents run, whoever manages services hears only about the ones granted to them by name. Every service whose
  // members each sign in would list here otherwise.
  const { data: granted } = resources.useAllServices(
    projectId,
    { granted: true, requiresSetup: true },
    { enabled: isLive && canManageServices }
  );

  const { connect, signIn, settingUp, setSettingUp } = useConnectService(projectId);
  const [addingService, setAddingService] = useState<{
    template?: AgentVaultTemplate;
    service?: TAgentVaultService;
  }>();
  const [connecting, setConnecting] = useState<{ guide?: TConnectAppGuide }>();
  const [startingSession, setStartingSession] = useState<{ start?: TSessionStart }>();

  // Each of these decides between setup and an overview of a project in use.
  const isLoading =
    isPermissionPending ||
    (reachable.isPending && !reachable.error) ||
    own.isPending ||
    (!serviceCount && canReadSkills && skills.isPending && !skills.error) ||
    (!ownCount && progress.isCheckingAgents);
  if (isLoading) return <PageLoader label="Loading Agent Vault" />;

  const proxyRows = proxies.data?.proxies ?? [];
  const proxyCount = proxies.data?.totalCount ?? 0;
  const hasProxy = proxyCount > 0;
  const { selfHosted } = mcpEndpoints;
  const agentLogos = [
    ...new Map(
      (shownAgents?.sessions ?? []).map((session) => [
        session.client ? (session.client.key ?? "mcp") : "session",
        session
      ])
    ).values()
  ].slice(0, AGENT_LOGOS);

  const brokenShared = canManageServices ? setup.unavailable : [];
  const signInRows = [
    ...(isLive && canManageServices ? (granted ?? []) : setup.toSignIn),
    ...brokenShared
  ];
  const servicesHref = canManageServices ? `${base}/services?selectedTab=all` : `${base}/services`;
  const signInList = (
    <ServicesToSignIn
      services={signInRows}
      canManage={canManageServices}
      signIn={signIn}
      onConnect={connect}
      onEdit={canManageServices ? (service) => setAddingService({ service }) : undefined}
    />
  );

  // Setup keeps a new admin on this page. After it, a service is added where the rest of them are.
  const addService = () => (isLive ? go(`${servicesHref}&create=true`) : setAddingService({}));

  const blocker = connectAppBlockerOf(mcpEndpoints, setup.hasAppService);
  const proxyState = proxyStateOf(proxies.data?.proxies);
  const connectAgent = (onSelectApp: (guide: TConnectAppGuide) => void) => (
    <ConnectAgent
      projectId={projectId}
      base={base}
      mcpEndpoints={mcpEndpoints}
      blocker={blocker}
      proxyState={proxyState}
      canManageServices={canManageServices}
      canManageProxies={canManageProxies}
      onSelectApp={onSelectApp}
      onStartSession={(start) => {
        setConnecting(undefined);
        setStartingSession({ start });
      }}
      onAddService={() => {
        setConnecting(undefined);
        addService();
      }}
    />
  );

  const hosted = [...proxyRows, ...selfHosted];
  const downCount = hosted.filter((entry) => entry.heartbeat && !entry.isHealthy).length;
  const unstartedCount = hosted.filter((entry) => !entry.heartbeat).length;
  const infrastructure = canManageProxies && (hasProxy || selfHosted.length > 0) && (
    <Inline gap={8} align="center">
      {hasProxy && (
        <SmallText muted>
          <Link link={go.link(`${base}/proxies`)}>
            {proxyCount === 1 ? "1 proxy" : `${proxyCount} proxies`}
          </Link>
        </SmallText>
      )}
      {selfHosted.length > 0 && (
        <SmallText muted>
          <Link link={go.link(`${base}/mcp-gateways`)}>
            {`${selfHosted.length} self-hosted ${selfHosted.length === 1 ? "gateway" : "gateways"}`}
          </Link>
        </SmallText>
      )}
      {downCount > 0 && (
        <StatusText size="sm" tone="warn" icon="alert">
          {`${downCount} unreachable`}
        </StatusText>
      )}
      {unstartedCount > 0 && <SmallText muted>{`${unstartedCount} not started`}</SmallText>}
    </Inline>
  );

  const strip = (
    <PathStrip
      isProjectWide={canManageServices}
      agents={
        agentCount
          ? {
              media: (
                <Inline gap={12} align="center" wrap={false}>
                  {agentLogos.map((session) => (
                    <AgentMedia key={session.id} session={session} size="md" />
                  ))}
                </Inline>
              ),
              status: canReadAnySession ? (
                <Link link={go.link(`${base}/sessions`)}>{`${agentCount} connected`}</Link>
              ) : (
                `${agentCount} connected`
              )
            }
          : null
      }
      services={
        serviceCount
          ? {
              media: (
                <ServiceGlyphList
                  label="Services"
                  services={services.map((service) => ({
                    key: service.id,
                    name: service.name,
                    hostPattern: hostPatternOf(service),
                    type: service.type
                  }))}
                />
              ),
              status: (
                <Link link={go.link(servicesHref)}>
                  {`${serviceCount} ${canManageServices ? "added" : "granted to you"}`}
                </Link>
              )
            }
          : null
      }
      infrastructure={infrastructure}
    />
  );

  // A member can't renew a shared sign-in, so once their agents run it is left to the Services page.
  const brokenForMember = !isLive && !canManageServices && setup.unavailable.length > 0 && (
    <Card title="Some services aren't working" description="Ask a project admin to reconnect them.">
      <ServicesToSignIn
        services={setup.unavailable}
        canManage={false}
        signIn={signIn}
        onConnect={connect}
      />
    </Card>
  );
  // Until one of them works again, there is nothing else on the page to do.
  const isBrokenFirst = setup.steps.every(({ state }) => state === HomeStepState.Later);

  let body;
  if (reachable.error && !reachable.data)
    body = (
      <EmptyState
        ghost={false}
        icon="alert"
        title="Couldn't load your services"
        actions={
          <Button variant="outline" onClick={() => reachable.refetch?.()}>
            Try again
          </Button>
        }
      />
    );
  else if (!isLive && own.error && !own.data)
    body = (
      <EmptyState
        ghost={false}
        icon="alert"
        title="Couldn't load your agents"
        actions={
          <Button variant="outline" onClick={() => own.refetch?.()}>
            Try again
          </Button>
        }
      />
    );
  else if (!isLive && !serviceCount && !hasSkills && !canManageServices)
    body = (
      <Card>
        <EmptyState
          ghost={false}
          icon="package"
          title="Nothing granted to you yet"
          description="Ask a project admin to grant you the services you need. Once they do, you can connect Claude, ChatGPT or another agent here."
          actions={
            canStartSessionWith(proxyState) &&
            canStartSession && (
              <Button variant="outline" onClick={() => setStartingSession({})}>
                Create session
              </Button>
            )
          }
        />
      </Card>
    );
  else if (!isLive)
    body = (
      <>
        {isBrokenFirst && brokenForMember}
        <SetupSteps
          steps={setup.steps}
          services={services}
          onAddService={(template) => setAddingService({ template })}
          signInDescription={
            setup.toSignIn.length
              ? "Your agents act as you in these services, so each one needs your sign-in once."
              : "The sign-in everyone shares for these services isn't working."
          }
          signInList={signInList}
          connectAgent={connectAgent((guide) => setConnecting({ guide }))}
        />
        {!isBrokenFirst && brokenForMember}
      </>
    );
  else
    body = (
      <>
        {signInRows.length > 0 && (
          <Card
            title={brokenShared.length ? "Needs attention" : "Needs your sign-in"}
            description="Agents can't use these services until they're connected."
          >
            {signInList}
          </Card>
        )}
        <YourAgents
          orgId={orgId}
          projectId={projectId}
          firstPage={own.data}
          areOthersConnected={agentCount > 0}
          onConnect={() => setConnecting({})}
        />
        {canManageServices && (
          <NextSteps
            projectId={projectId}
            base={base}
            isUnshared={
              serviceCount > 0 &&
              canManageAgentVaultGrants(permission) &&
              !services.some(isSharedWithSomeone)
            }
            offersProxy={canManageProxies && proxies.data?.totalCount === 0}
            offersMcpGateway={
              canManageProxies &&
              mcpEndpoints.isLoaded &&
              selfHosted.length === 0 &&
              !unavailableMcpGatewayOptionReason(mcpEndpoints.options)
            }
          />
        )}
      </>
    );

  return (
    <TooltipProvider>
      <Stack gap={24}>
        <PageHeader
          title="Home"
          description="Agent Vault lets AI agents use your services without ever holding a credential."
          badges={<DocumentationLink href={AgentVaultDocs.overview} subject="Agent Vault" />}
          actions={
            isLive && (
              <>
                {canManageServices && (
                  <Button variant="outline" icon="plus" onClick={addService}>
                    Add a service
                  </Button>
                )}
                <Button variant="accent" icon="cable" onClick={() => setConnecting({})}>
                  Connect an agent
                </Button>
              </>
            )
          }
        />
        {strip}
        {body}
      </Stack>
      {addingService && (
        <ServiceSheet
          projectId={projectId}
          initialTemplate={addingService.template}
          service={addingService.service}
          onOpenChange={(open) => !open && setAddingService(undefined)}
        />
      )}
      <PersonalValuesDialog
        projectId={projectId}
        service={settingUp && (services.find(({ id }) => id === settingUp.id) ?? settingUp)}
        onOpenChange={(open) => !open && setSettingUp(undefined)}
      />
      <ConnectAppDialog
        orgId={orgId}
        projectId={projectId}
        endpoints={mcpEndpoints.endpoints}
        open={Boolean(connecting)}
        guide={connecting?.guide}
        picker={connectAgent}
        onOpenChange={(open) => !open && setConnecting(undefined)}
      />
      <CreateSessionSheet
        orgId={orgId}
        projectId={projectId}
        open={Boolean(startingSession)}
        start={startingSession?.start}
        onOpenChange={(open) => !open && setStartingSession(undefined)}
      />
    </TooltipProvider>
  );
};

export const AgentVaultHomePage = () => {
  const { orgId, projectId } = useParams({
    from: v4Path("/organizations/$orgId/projects/agent-vault/$projectId/home")
  });
  return (
    <>
      <PageTitle title="Home" />
      <Home key={projectId} orgId={orgId} projectId={projectId} />
    </>
  );
};
