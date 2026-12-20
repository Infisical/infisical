import { type ReactNode, useEffect, useState } from "react";
import {
  FilterBar,
  type FilterBarField,
  type FilterBarFilter
} from "@infisical/cipher/patterns/filter-bar";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from "@infisical/cipher/ui/alert-dialog";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import {
  DataTable,
  type DataTableColumn,
  type DataTableRowActions
} from "@infisical/cipher/ui/data-table";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { DropdownMenuItem } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { NameLine } from "@infisical/cipher/ui/name-line";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { Pagination } from "@infisical/cipher/ui/pagination";
import { RowButton } from "@infisical/cipher/ui/row-link";
import { Tooltip, TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { UnplugIcon } from "lucide-react";

import { PageTitle } from "@app/components/PageTitle";
import {
  ProjectPermissionAgentVaultSessionActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { isSelfReportedMcpApp, mcpAppLabel } from "@app/helpers/agentVaultMcpApps";
import { isAllResourcesView } from "@app/helpers/agentVaultResourceView";
import { AgentVaultSessionScope } from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultSession } from "@app/hooks/api/agentVault/types";
import { useAgentVaultSheetState } from "@app/hooks/useAgentVaultSheetState";

import { useProjectPermission } from "../../access/permissions";
import { failed, saved } from "../../access/toast";
import { RESTRICTED } from "../../access/ui";
import { useV4Adapter } from "../../data/adapters";
import { v4Path } from "../../links";
import { PageLoader } from "../../shell/project-gate";
import { memberColumn } from "../AgentVaultSettingsPage/connected-apps/connected-apps-tab";
import {
  agentAccess,
  agentCreatedAt,
  agentLastUsedAt,
  AgentSheet,
  AppConnectionSheet,
  appAccessOf,
  ConnectAgentCards,
  ConnectAgentMenu,
  demoAppLastUsedAt,
  McpConnectDialog,
  NewAccessTokenSheet,
  PROTOTYPE_ME,
  startedText,
  type TAccess,
  type TConnectKind,
  useAppAccess,
  liveTokensOf,
  revokeAccessToken,
  AGENT_STATUS_LABEL,
  type TAccessToken,
  type TAgent,
  type TAgentStatus,
  tokenStatus,
  useAgents
} from "../resources/agent-connections";
import { onBehalfOfBadge, TokenStatus } from "../resources/agent-tokens";
import { AgentVaultDocs } from "../resources/agent-vault-utils";
import { IdentityLink } from "../resources/cross-links";
import { McpAppMedia, SelfReportedBadge } from "../resources/mcp-app";
import { ResourceViewToggle } from "../resources/resource-view-toggle";
import { appOfRow, loadFailed, useConnections } from "./connections";

const route = v4Path("/organizations/$orgId/projects/agent-vault/$projectId/agents");

type TRowMeta = {
  member: string;
  status: TAgentStatus;
  createdAt: string;
  lastUsedAt: string | null;
  access: TAccess;
};

// An agent connected with access tokens opens to show its latest tokens, then a row that leads to the full list.
type TRow =
  | ({ kind: "app"; id: string; session: TAgentVaultSession } & TRowMeta)
  | ({ kind: "agent"; id: string; agent: TAgent } & TRowMeta)
  // Nested under its agent's row, or a row of its own while the list shows one agent's tokens.
  | ({ kind: "token"; id: string; agent: TAgent; token: TAccessToken; nested: boolean } & TRowMeta)
  | ({ kind: "more"; id: string; agent: TAgent } & TRowMeta);

// How many tokens show under an agent before "View all".
const SHOWN_TOKENS = 3;
// How many of an agent's tokens one page of the list holds.
const TOKENS_PER_PAGE = 20;

const DAY = 86_400_000;
const FILTER_THROUGH = "through";
const FILTER_MEMBER = "member";
const FILTER_SERVICE = "service";
const FILTER_LAST_USED = "lastUsed";
const FILTER_SKILL = "skill";
const FILTER_STATUS = "status";
const FILTER_AGENT = "agent";

// Each filter field and the URL param that carries it; values are comma-separated.
const URL_FILTERS: [
  field: string,
  param: "identity" | "service" | "skill" | "through" | "lastUsed" | "status" | "agent"
][] = [
  [FILTER_AGENT, "agent"],
  [FILTER_STATUS, "status"],
  [FILTER_MEMBER, "identity"],
  [FILTER_SERVICE, "service"],
  [FILTER_SKILL, "skill"],
  [FILTER_THROUGH, "through"],
  [FILTER_LAST_USED, "lastUsed"]
];
const LAST_USED_OPTIONS = [
  { value: "week", label: "Used in the last 7 days" },
  { value: "stale", label: "Not used in 30 days" },
  { value: "never", label: "Never used" }
];

const matchesLastUsed = (row: TRow, value: string) => {
  const age = row.lastUsedAt ? Date.now() - new Date(row.lastUsedAt).getTime() : null;
  if (value === "never") return age === null;
  if (value === "week") return age !== null && age <= 7 * DAY;
  return age === null || age > 30 * DAY;
};

// The latest sign of life from any of an agent's tokens: a request, or the moment it was revoked or expired.
const wasRecentlyActive = (agent: TAgent) =>
  agent.tokens.some((token) =>
    [token.lastUsedAt, token.revokedAt, token.expiresAt].some((iso) => {
      const age = iso ? Date.now() - Date.parse(iso) : -1;
      return age >= 0 && age <= DAY;
    })
  );

const createdText = (iso: string) => {
  const date = new Date(iso);
  const day = date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" })
  });
  const time = date.toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  });
  return `${day}, ${time}`;
};

const nameOf = (row: TRow) => {
  if (row.kind === "app") return mcpAppLabel(appOfRow(row.session));
  if (row.kind === "token") return row.token.name;
  return row.kind === "more" ? `View all ${row.agent.tokens.length} tokens` : row.agent.name;
};

// A cell with nothing to say stays empty instead of showing the table's dash.
const BLANK = <span aria-hidden />;

const isMachineRow = (row: TRow) => row.kind !== "app" && Boolean(row.agent.ownerIsMachine);
const isChildRow = (row: TRow) => (row.kind === "token" && row.nested) || row.kind === "more";
const hasManyTokens = (row: TRow) => row.kind === "agent" && row.agent.tokens.length > 1;
// An agent with one token is that token, so the row shows the token's own details.
const onlyToken = (row: TRow) =>
  row.kind === "agent" && row.agent.tokens.length === 1 ? row.agent.tokens[0] : undefined;

// Small icons sit on the line they describe (frontend/AGENTS.md, Table rows), so each name is a NameLine.
const identityIcon = (row: TRow) => (
  <Icon
    name={isMachineRow(row) ? "machine" : "user"}
    label={isMachineRow(row) ? "Machine identity" : "User"}
  />
);

// A token's rows sit under their agent, which already names the identity.
const memberCol: DataTableColumn<TRow> = {
  id: "member",
  header: "Identity",
  minWidth: 160,
  text: (row) => row.member,
  render: (row) =>
    isChildRow(row) ? (
      BLANK
    ) : (
      <NameLine media={identityIcon(row)}>
        <IdentityLink name={row.member} />
      </NameLine>
    )
};

const agentIcon = (row: TRow) => {
  // A token under its agent already says "Access token" in the next column.
  if (row.kind === "token" && row.nested) return undefined;
  if (row.kind === "app") return <McpAppMedia app={appOfRow(row.session)} />;
  return <Icon name="key" size={16} label="Access token" />;
};

// A self-reported app's host rides in its badge's hover, so no row needs a second line. A token that acts for a
// person says so next to its name, and nothing shows when it doesn't.
const agentBadges = (row: TRow) => {
  if (row.kind === "token") return onBehalfOfBadge(row.token);
  const single = onlyToken(row);
  if (single?.onBehalfOf && row.status === "active") return onBehalfOfBadge(single);
  if (row.status !== "active")
    return (
      <Badge tone={row.status === "revoked" ? "bad" : "soft"}>
        {AGENT_STATUS_LABEL[row.status]}
      </Badge>
    );
  return row.kind === "app" && isSelfReportedMcpApp(appOfRow(row.session)) ? (
    <SelfReportedBadge host={appOfRow(row.session).host ?? undefined} />
  ) : undefined;
};

// An agent row carries no status of its own: it says when it last worked and how many of its tokens are live.
// Status belongs to each token.
const lastActive = (row: TRow) => {
  if (row.kind === "more") return BLANK;
  if (row.kind === "token") return <TokenStatus token={row.token} />;
  const used = row.lastUsedAt ? startedText(row.lastUsedAt) : "Never";
  const live = hasManyTokens(row) && row.kind === "agent" ? liveTokensOf(row.agent).length : 0;
  if (!live) return used;
  return (
    <Inline gap={8} align="center" wrap={false}>
      <Badge tone="ok" dot>{`${live} live`}</Badge>
      <span>{used}</span>
    </Inline>
  );
};

// The name opens the agent, with the same hover glyph as the Services and Skills tables.
const agentColumns = ({
  onOpen,
  expanded,
  onToggle
}: {
  onOpen: (row: TRow) => void;
  expanded: Set<string>;
  onToggle: (id: string) => void;
}): DataTableColumn<TRow>[] => [
  {
    id: "agent",
    header: "Agent",
    primary: true,
    sortable: true,
    grow: true,
    minWidth: 240,
    text: nameOf,
    render: (row) => {
      // The toggle takes the icon's place on an agent with several tokens, so it never pushes other rows' names out
      // of line. A token sits one icon further in, under its agent's name.
      const indent = <span style={{ width: 20, flex: "none" }} />;
      if (row.kind === "more")
        return (
          <Inline gap={4} align="center" wrap={false}>
            {indent}
            <Button variant="link" underline="hover" onClick={() => onOpen(row)}>
              {nameOf(row)}
            </Button>
          </Inline>
        );
      const isOpen = expanded.has(row.id);
      const toggle = (
        <button
          type="button"
          className="flex size-4 cursor-pointer items-center justify-center"
          aria-expanded={isOpen}
          aria-label={`${isOpen ? "Hide" : "Show"} ${nameOf(row)}'s tokens`}
          onClick={() => onToggle(row.id)}
        >
          <Icon name={isOpen ? "chev-down" : "chev-right"} size={16} />
        </button>
      );
      return (
        <Inline gap={4} align="center" wrap={false} style={{ minWidth: 0 }}>
          {isChildRow(row) && indent}
          <NameLine media={hasManyTokens(row) ? toggle : agentIcon(row)} badges={agentBadges(row)}>
            <RowButton title={nameOf(row)} onClick={() => onOpen(row)}>
              {row.kind === "app" ? appOfRow(row.session).name : nameOf(row)}
            </RowButton>
          </NameLine>
        </Inline>
      );
    }
  },
  {
    id: "through",
    header: "Connected through",
    width: 156,
    // An agent with several tokens leaves this to the tokens under it, which are what connect.
    render: (row) =>
      row.kind === "more" || hasManyTokens(row) ? (
        BLANK
      ) : (
        <Badge
          tone={row.kind === "app" ? "info" : "ok"}
          icon={row.kind === "app" ? "globe" : "key"}
        >
          {row.kind === "app" ? "MCP gateway" : "Access token"}
        </Badge>
      )
  },
  {
    // Tells apart two connections that look the same, such as Claude signed in from two places.
    id: "created",
    header: "Created",
    width: 128,
    sortable: true,
    render: (row) =>
      row.kind === "more" ? (
        BLANK
      ) : (
        <Tooltip content={new Date(row.createdAt).toLocaleString()}>
          <span>{createdText(row.createdAt)}</span>
        </Tooltip>
      )
  },
  {
    id: "lastUsed",
    header: "Last active",
    width: 190,
    sortable: true,
    render: lastActive
  }
];

const MemberView = ({ orgId, projectId }: { orgId: string; projectId: string }) => {
  const navigate = useNavigate();
  const urlSearch = useSearch({ from: route });
  const { connect, selectedTab, token: legacyTokenId, app: legacyAppId } = urlSearch;
  // A connection's panel lives in the URL as ?connectionId=, like sessionId on Sessions, so it can be shared.
  const connectionSheet = useAgentVaultSheetState("connectionId");
  const openConnectionId = connectionSheet.id;
  const openConnection = (id?: string) =>
    id
      ? connectionSheet.openSheet(id)
      : navigate({
          to: route,
          params: { orgId, projectId },
          search: (prev) => ({
            ...prev,
            connectionId: undefined,
            tokenId: undefined
          })
        });
  const legacyConnectionId = legacyTokenId ?? legacyAppId;
  useEffect(() => {
    if (!legacyConnectionId) return;
    navigate({
      to: route,
      params: { orgId, projectId },
      search: (prev) => ({
        ...prev,
        token: undefined,
        app: undefined,
        connectionId: legacyConnectionId
      }),
      replace: true
    });
  }, [legacyConnectionId, navigate, orgId, projectId]);
  const revoke = useV4Adapter("agentVault").useRevokeSession(orgId, projectId);
  const { permission } = useProjectPermission(projectId);
  const canSeeAll = permission.can(
    ProjectPermissionAgentVaultSessionActions.ReadAny,
    ProjectPermissionSub.AgentVaultSessions
  );
  const isAll = isAllResourcesView(selectedTab, canSeeAll);
  const {
    rows: appRows,
    isPending,
    isLoadFailed,
    pagination
  } = useConnections(
    orgId,
    projectId,
    isAll ? AgentVaultSessionScope.All : AgentVaultSessionScope.Mine
  );
  const allAgents = useAgents();
  const agents = isAll ? allAgents : allAgents.filter((agent) => agent.owner === PROTOTYPE_ME);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const toggleExpanded = (id: string) =>
    setExpanded((previous) => {
      const next = new Set(previous);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const appAccess = useAppAccess();
  const resources = useV4Adapter("agentVaultResources");
  const { data: projectSkills } = resources.useSkills(projectId, { limit: 100 });
  const { data: projectServices } = resources.useServices(projectId, {
    orderBy: "name",
    orderDirection: "asc",
    limit: 100
  });
  const [search, setSearch] = useState(urlSearch.q ?? "");
  const [filters, setFiltersState] = useState<FilterBarFilter[]>(() =>
    URL_FILTERS.flatMap(([field, param]) => {
      const value = urlSearch[param];
      return value ? [{ field, values: value.split(",") }] : [];
    })
  );
  // Writes the filters back to the URL, so the filtered list can be shared or linked to.
  const setFilters = (next: FilterBarFilter[]) => {
    setFiltersState(next);
    navigate({
      to: route,
      params: { orgId, projectId },
      search: (prev) => ({
        ...prev,
        ...Object.fromEntries(
          URL_FILTERS.map(([field, param]) => {
            const values = next.find((filter) => filter.field === field)?.values ?? [];
            return [param, values.length ? values.join(",") : undefined];
          })
        )
      }),
      replace: true
    });
  };
  // From a connection's panel: close it and show everything that identity has connected.
  const showIdentity = (identity: string) => {
    openConnection(undefined);
    setFilters([{ field: FILTER_MEMBER, values: [identity] }]);
  };
  const [sort, setSort] = useState<{ columnId: string; direction: "asc" | "desc" }>({
    columnId: "lastUsed",
    direction: "desc"
  });
  const openApp = appRows.find((session) => session.id === openConnectionId);
  const [disconnecting, setDisconnecting] = useState<TAgentVaultSession>();
  const [revoking, setRevoking] = useState<TAccessToken[]>();
  const canDisconnect = permission.can(
    ProjectPermissionAgentVaultSessionActions.Revoke,
    ProjectPermissionSub.AgentVaultSessions
  );
  const choose = (kind?: TConnectKind) =>
    navigate({
      to: route,
      params: { orgId, projectId },
      search: { ...(selectedTab ? { selectedTab } : {}), ...(kind ? { connect: kind } : {}) }
    });
  // A link to one token opens its agent, narrowed to that token.
  const linkedToken = agents
    .flatMap((agent) => agent.tokens)
    .find((token) => token.id === (urlSearch.tokenId ?? openConnectionId));
  const openAgent =
    agents.find((agent) => agent.id === openConnectionId) ??
    agents.find((agent) => linkedToken && agent.tokens.includes(linkedToken));
  const openAgentView = (agent: TAgent, tokenId?: string) =>
    navigate({
      to: route,
      params: { orgId, projectId },
      search: (prev) => ({ ...prev, connectionId: agent.id, tokenId })
    });
  // "View all" keeps the same table and narrows it to one agent's tokens, so they get its filters and paging.
  const [tokenPage, setTokenPage] = useState(1);
  const showTokensOf = (agent: TAgent) => {
    setTokenPage(1);
    setSearch("");
    setFilters([{ field: FILTER_AGENT, values: [agent.id] }]);
  };
  const openRow = (row: TRow) => {
    if (row.kind === "app") openConnection(row.id);
    else if (row.kind === "agent") openAgentView(row.agent);
    else if (row.kind === "token") openAgentView(row.agent, row.token.id);
    else showTokensOf(row.agent);
  };
  const agentMeta = (agent: TAgent): TRowMeta => ({
    member: agent.owner,
    // An agent that makes its own tokens is never gone just because none is live right now.
    status: agent.tokens.length === 1 ? tokenStatus(agent.tokens[0]) : "active",
    createdAt: agentCreatedAt(agent),
    lastUsedAt: agentLastUsedAt(agent),
    access: agentAccess(agent)
  });
  const tokenRow = (agent: TAgent, token: TAccessToken, nested: boolean) => ({
    kind: "token" as const,
    id: `token:${token.id}`,
    agent,
    token,
    nested,
    member: agent.owner,
    status: tokenStatus(token),
    createdAt: token.createdAt,
    lastUsedAt: token.lastUsedAt,
    access: token
  });
  const childrenOf = (row: TRow): TRow[] | undefined => {
    if (row.kind !== "agent" || row.agent.tokens.length < 2 || !expanded.has(row.id))
      return undefined;
    const { agent } = row;
    return [
      ...agent.tokens.slice(0, SHOWN_TOKENS).map((token) => tokenRow(agent, token, true)),
      ...(agent.tokens.length > SHOWN_TOKENS
        ? [{ kind: "more" as const, id: `more:${agent.id}`, agent, ...agentMeta(agent) }]
        : [])
    ];
  };
  const valuesOf = (field: string) =>
    filters.find((filter) => filter.field === field)?.values ?? [];
  const tokenAgents = agents.filter((agent) => valuesOf(FILTER_AGENT).includes(agent.id));
  const isTokenList = tokenAgents.length > 0;
  const agentRows: TRow[] = [
    ...agents.map((agent) => ({
      kind: "agent" as const,
      id: agent.id,
      agent,
      ...agentMeta(agent)
    })),
    ...appRows.map((session) => ({
      kind: "app" as const,
      id: session.id,
      session,
      member: memberColumn.text?.(session) ?? "",
      status: "active" as const,
      createdAt: session.createdAt,
      lastUsedAt: demoAppLastUsedAt(appOfRow(session).name),
      access: appAccessOf(appAccess, session.id, appOfRow(session).name)
    }))
  ];
  const allRows: TRow[] = isTokenList
    ? tokenAgents.flatMap((agent) => agent.tokens.map((token) => tokenRow(agent, token, false)))
    : agentRows;
  const term = search.trim().toLowerCase();
  const matchingRows = allRows
    .filter((row) => !term || `${nameOf(row)} ${row.member}`.toLowerCase().includes(term))
    // One rule for every agent: it is listed while it has a live token or did something in the last day. Older
    // ones come back through the Status filter, which matches any of the agent's tokens.
    .filter((row) => {
      const statuses = valuesOf(FILTER_STATUS);
      if (row.kind !== "agent") return !statuses.length || statuses.includes(row.status);
      if (statuses.length)
        return row.agent.tokens.some((token) => statuses.includes(tokenStatus(token)));
      return liveTokensOf(row.agent).length > 0 || wasRecentlyActive(row.agent);
    })
    .filter((row) => {
      const through = valuesOf(FILTER_THROUGH);
      return !through.length || through.includes(row.kind === "app" ? "app" : "token");
    })
    .filter((row) => {
      const members = valuesOf(FILTER_MEMBER);
      return !members.length || members.includes(row.member);
    })
    .filter((row) => {
      const services = valuesOf(FILTER_SERVICE);
      return (
        !services.length ||
        row.access.allServices ||
        services.some((service) => row.access.services.includes(service))
      );
    })
    .filter((row) => {
      const skills = valuesOf(FILTER_SKILL);
      return (
        !skills.length ||
        row.access.allSkills ||
        skills.some((skill) => row.access.skills.includes(skill))
      );
    })
    .filter((row) => {
      const lastUsed = valuesOf(FILTER_LAST_USED);
      return !lastUsed.length || lastUsed.some((value) => matchesLastUsed(row, value));
    })
    .sort((a, b) => {
      const direction = sort.direction === "asc" ? 1 : -1;
      if (sort.columnId === "agent") return nameOf(a).localeCompare(nameOf(b)) * direction;
      if (sort.columnId === "created")
        return (new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()) * direction;
      const time = (row: TRow) => (row.lastUsedAt ? new Date(row.lastUsedAt).getTime() : 0);
      return (time(a) - time(b)) * direction;
    });
  const rows = isTokenList
    ? matchingRows.slice((tokenPage - 1) * TOKENS_PER_PAGE, tokenPage * TOKENS_PER_PAGE)
    : matchingRows;
  const filterFields: FilterBarField[] = [
    {
      key: FILTER_AGENT,
      label: "Agent",
      type: "multi-select",
      options: agents
        .filter((agent) => agent.tokens.length > 1)
        .map((agent) => ({ value: agent.id, label: agent.name }))
    },
    {
      key: FILTER_STATUS,
      label: "Status",
      type: "multi-select",
      options: (["active", "revoked", "expired"] as const).map((value) => ({
        value,
        label: AGENT_STATUS_LABEL[value]
      }))
    },
    {
      key: FILTER_THROUGH,
      label: "Connected through",
      type: "multi-select",
      options: [
        { value: "app", label: "MCP gateway" },
        { value: "token", label: "Access token" }
      ]
    },
    ...(isAll
      ? [
          {
            key: FILTER_MEMBER,
            label: "Identity",
            type: "multi-select" as const,
            options: [...new Set(agentRows.map((row) => row.member))]
              .sort()
              .map((member) => ({ value: member, label: member }))
          }
        ]
      : []),
    {
      key: FILTER_SERVICE,
      label: "Can reach service",
      type: "multi-select",
      options: [...new Set((projectServices?.services ?? []).map((service) => service.name))].map(
        (name) => ({ value: name, label: name })
      )
    },
    {
      key: FILTER_SKILL,
      label: "Has skill",
      type: "multi-select",
      options: (projectSkills?.skills ?? []).map((skill) => ({
        value: skill.name,
        label: skill.name
      }))
    },
    { key: FILTER_LAST_USED, label: "Last used", type: "multi-select", options: LAST_USED_OPTIONS }
  ];

  const rowActions: DataTableRowActions<TRow> = {
    menuLabel: "Connection options",
    menuDisabledReason: (row) =>
      row.kind === "more" ? "Open the agent to see every token" : undefined,
    renderMenu: (row) => {
      if (row.kind === "more") return null;
      if (row.kind !== "app") {
        const live =
          row.kind === "token"
            ? [row.token].filter((token) => tokenStatus(token) === "active")
            : liveTokensOf(row.agent);
        const canEditRow = row.member === PROTOTYPE_ME && live.length > 0 && !hasManyTokens(row);
        return (
          <>
            <DropdownMenuItem onSelect={() => openRow(row)}>
              <Icon name={canEditRow ? "pencil" : "eye"} />
              {canEditRow ? "View and edit" : "View"}
            </DropdownMenuItem>
            {live.length > 0 && (
              <DropdownMenuItem variant="destructive" onSelect={() => setRevoking(live)}>
                <Icon name="trash" />
                {live.length === 1 ? "Revoke token" : `Revoke ${live.length} live tokens`}
              </DropdownMenuItem>
            )}
          </>
        );
      }
      if (row.status !== "active")
        return (
          <DropdownMenuItem onSelect={() => openConnection(row.id)}>
            <Icon name="eye" />
            View
          </DropdownMenuItem>
        );
      return (
        <>
          <DropdownMenuItem onSelect={() => openConnection(row.session.id)}>
            <Icon name={row.member === PROTOTYPE_ME ? "pencil" : "eye"} />
            {row.member === PROTOTYPE_ME ? "View and edit" : "View"}
          </DropdownMenuItem>
          <DropdownMenuItem
            variant="destructive"
            disabledReason={canDisconnect ? undefined : RESTRICTED}
            onSelect={() => setDisconnecting(row.session)}
          >
            <Icon icon={UnplugIcon} />
            Disconnect
          </DropdownMenuItem>
        </>
      );
    }
  };

  const columns = agentColumns({ onOpen: openRow, expanded, onToggle: toggleExpanded });
  // Onboarding cards only when there really are no agents; a search or filter that matches nothing says so instead.
  const isFiltered = Boolean(term) || filters.length > 0;
  const clearFilters = () => {
    setSearch("");
    setFilters([]);
    navigate({
      to: route,
      params: { orgId, projectId },
      search: (prev) => ({ ...prev, q: undefined }),
      replace: true
    });
  };
  let emptyState: ReactNode = (
    <EmptyState
      size="sm"
      media="bare"
      icon="agent"
      title="No agents connected yet"
      actions={<ConnectAgentCards onChoose={choose} />}
    />
  );
  if (isLoadFailed) emptyState = loadFailed;
  else if (isFiltered)
    emptyState = <NoResultsState filters={filters.length > 0} onClear={clearFilters} />;
  const app = disconnecting ? mcpAppLabel(appOfRow(disconnecting)) : "";
  return (
    <>
      <Stack gap={24}>
        <PageHeader
          title="Agents"
          description={
            isAll
              ? "Every connected agent, who connected it, what it can reach and what it did."
              : "Agents you connected, and what each one can reach."
          }
          badges={<DocumentationLink href={AgentVaultDocs.appsGuide} subject="apps" />}
          actions={<ConnectAgentMenu onChoose={choose} />}
        />
        <FilterBar
          label="Agent filters"
          editor="batched"
          fields={filterFields}
          value={filters}
          onChange={setFilters}
          searchValue={search}
          search={
            <Input
              icon="search"
              aria-label="Search agents"
              placeholder={isAll ? "Search agents or identities..." : "Search agents..."}
              slashShortcut
              maxLength={255}
              value={search}
              onChange={(event) => {
                setSearch(event.target.value);
                navigate({
                  to: route,
                  params: { orgId, projectId },
                  search: (prev) => ({ ...prev, q: event.target.value || undefined }),
                  replace: true
                });
              }}
            />
          }
          actions={canSeeAll ? <ResourceViewToggle isAll={isAll} noun="agents" /> : undefined}
        />
        <DataTable
          label="Agents"
          rows={rows}
          columns={isAll ? [columns[0], memberCol, ...columns.slice(1)] : columns}
          loading={isPending}
          getRowId={(row) => row.id}
          getRowChildren={childrenOf}
          isRowMuted={(row) => row.kind === "agent" && row.status !== "active"}
          rowLabel={nameOf}
          rowActions={rowActions}
          sort={sort}
          onSortChange={setSort}
          empty={emptyState}
          pagination={
            isTokenList && matchingRows.length > TOKENS_PER_PAGE ? (
              <Pagination
                label="Token pages"
                variant="compact"
                page={tokenPage}
                onPageChange={setTokenPage}
                total={matchingRows.length}
                pageSize={TOKENS_PER_PAGE}
              />
            ) : (
              !agents.length && pagination
            )
          }
        />
      </Stack>
      <McpConnectDialog
        orgId={orgId}
        projectId={projectId}
        open={connect === "mcp"}
        onOpenChange={(open) => !open && choose()}
      />
      <NewAccessTokenSheet
        projectId={projectId}
        open={connect === "token"}
        onOpenChange={(open) => !open && choose()}
        onDone={openConnection}
      />
      {openApp && (
        <AppConnectionSheet
          projectId={projectId}
          id={openApp.id}
          name={appOfRow(openApp).name}
          app={appOfRow(openApp)}
          media={<McpAppMedia app={appOfRow(openApp)} />}
          member={memberColumn.text?.(openApp) ?? ""}
          connectedAt={openApp.createdAt}
          onShowIdentity={
            isAll ? () => showIdentity(memberColumn.text?.(openApp) ?? "") : undefined
          }
          onOpenChange={(open) => !open && openConnection(undefined)}
          onDisconnect={() => {
            openConnection(undefined);
            setDisconnecting(openApp);
          }}
        />
      )}
      {openAgent && (
        <AgentSheet
          projectId={projectId}
          agent={openAgent}
          tokenId={linkedToken?.id}
          onPickToken={(tokenId) => openAgentView(openAgent, tokenId)}
          onShowIdentity={isAll ? () => showIdentity(openAgent.owner) : undefined}
          onOpenChange={(open) => !open && openConnection(undefined)}
          onRevoke={setRevoking}
        />
      )}
      <AlertDialog
        open={Boolean(revoking)}
        onOpenChange={(open) => !open && setRevoking(undefined)}
      >
        <AlertDialogContent tone="danger">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {revoking?.length === 1
                ? `Revoke ${revoking[0].name}?`
                : `Revoke ${revoking?.length ?? 0} live tokens?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {revoking?.length === 1
                ? "Any agent using this token loses access right away. Its activity stays for as long as its logs are kept."
                : "Whatever the agent is doing right now loses access right away. It can still make new tokens; to stop that, change what its identity is granted."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (!revoking) return;
                revoking.forEach((token) => revokeAccessToken(token.id));
                saved(
                  revoking.length === 1
                    ? `Revoked ${revoking[0].name}`
                    : `Revoked ${revoking.length} tokens`
                );
                setRevoking(undefined);
              }}
            >
              {revoking?.length === 1 ? "Revoke token" : "Revoke tokens"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog
        open={Boolean(disconnecting)}
        onOpenChange={(open) => !open && setDisconnecting(undefined)}
      >
        <AlertDialogContent tone="danger" icon={UnplugIcon} pending={revoke.isPending}>
          <AlertDialogHeader>
            <AlertDialogTitle>{`Disconnect ${app}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {`${app} stops using your services at the MCP gateway's next poll. You can connect it again any time.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              loading={revoke.isPending}
              onClick={async (event) => {
                event.preventDefault();
                if (!disconnecting) return;
                try {
                  await revoke.mutateAsync(disconnecting.id);
                  saved(`Disconnected ${app}`);
                } catch (error) {
                  failed(`Failed to disconnect ${app}`, error);
                }
                setDisconnecting(undefined);
              }}
            >
              Disconnect
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};

export const AgentVaultConnectedAppsPage = () => {
  const { orgId, projectId } = useParams({ from: route });
  const { isPending } = useProjectPermission(projectId);
  if (isPending)
    return (
      <>
        <PageTitle title="Agents" />
        <PageLoader label="Loading agents" />
      </>
    );
  return (
    <TooltipProvider>
      <PageTitle title="Agents" />
      <MemberView key={projectId} orgId={orgId} projectId={projectId} />
    </TooltipProvider>
  );
};
