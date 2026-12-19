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
import { Media } from "@infisical/cipher/ui/item";
import { Stack } from "@infisical/cipher/ui/layout";
import { NameLine } from "@infisical/cipher/ui/name-line";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { PageHeader } from "@infisical/cipher/ui/page-header";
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
  AccessTokenSheet,
  AppConnectionSheet,
  appAccessOf,
  ConnectAgentCards,
  ConnectAgentMenu,
  McpConnectDialog,
  NewAccessTokenSheet,
  PROTOTYPE_ME,
  startedText,
  type TAccess,
  type TConnectKind,
  useAppAccess,
  revokeAccessToken,
  AGENT_STATUS_LABEL,
  type TAccessToken,
  type TAgentStatus,
  tokenStatus,
  useAccessTokens
} from "../resources/agent-connections";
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

type TRow =
  | ({ kind: "app"; id: string; session: TAgentVaultSession } & TRowMeta)
  | ({ kind: "token"; id: string; token: TAccessToken } & TRowMeta);

const DAY = 86_400_000;
const FILTER_THROUGH = "through";
const FILTER_MEMBER = "member";
const FILTER_SERVICE = "service";
const FILTER_LAST_USED = "lastUsed";
const FILTER_SKILL = "skill";
const FILTER_STATUS = "status";

// Each filter field and the URL param that carries it; values are comma-separated.
const URL_FILTERS: [
  field: string,
  param: "identity" | "service" | "skill" | "through" | "lastUsed" | "status"
][] = [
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

const nameOf = (row: TRow) =>
  row.kind === "token" ? row.token.name : mcpAppLabel(appOfRow(row.session));

const isMachineRow = (row: TRow) => row.kind === "token" && Boolean(row.token.ownerIsMachine);

// Small icons sit on the line they describe (frontend/AGENTS.md, Table rows), so each name is a NameLine.
const identityIcon = (row: TRow) => (
  <Icon
    name={isMachineRow(row) ? "machine" : "user"}
    label={isMachineRow(row) ? "Machine identity" : "User"}
  />
);

// A bot acting for people makes many rows that share its name; who it acted for is what tells them apart.
const onBehalfOfBadge = (row: TRow) =>
  row.kind === "token" && row.token.onBehalfOf ? (
    <Badge tone="soft" size="sm" collapse>
      {`On behalf of ${row.token.onBehalfOf}`}
    </Badge>
  ) : undefined;

const memberCol: DataTableColumn<TRow> = {
  id: "member",
  header: "Identity",
  minWidth: 160,
  text: (row) => row.member,
  render: (row) => (
    <NameLine media={identityIcon(row)} badges={onBehalfOfBadge(row)}>
      <IdentityLink name={row.member} />
    </NameLine>
  )
};

const agentIcon = (row: TRow) =>
  row.kind === "token" ? (
    <Media icon="key" size="sm" />
  ) : (
    <McpAppMedia app={appOfRow(row.session)} />
  );

// A self-reported app's host rides in its badge's hover, so no row needs a second line.
const agentBadges = (row: TRow) => {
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

// The name opens the agent, with the same hover glyph as the Services and Skills tables.
const agentColumns = (onOpen: (id: string) => void): DataTableColumn<TRow>[] => [
  {
    id: "agent",
    header: "Agent",
    primary: true,
    sortable: true,
    grow: true,
    minWidth: 200,
    text: nameOf,
    render: (row) => (
      <NameLine media={agentIcon(row)} badges={agentBadges(row)}>
        <RowButton title={nameOf(row)} onClick={() => onOpen(row.id)}>
          {row.kind === "token" ? row.token.name : appOfRow(row.session).name}
        </RowButton>
      </NameLine>
    )
  },
  {
    id: "through",
    header: "Connected through",
    width: 156,
    render: (row) => (
      <Badge
        tone={row.kind === "token" ? "ok" : "info"}
        icon={row.kind === "token" ? "key" : "globe"}
      >
        {row.kind === "token" ? "Access token" : "MCP gateway"}
      </Badge>
    )
  },
  {
    // Tells apart two connections that look the same, such as Claude signed in from two places.
    id: "created",
    header: "Created",
    width: 128,
    sortable: true,
    render: (row) => (
      <Tooltip content={new Date(row.createdAt).toLocaleString()}>
        <span>{createdText(row.createdAt)}</span>
      </Tooltip>
    )
  },
  {
    id: "lastUsed",
    header: "Last used",
    width: 132,
    sortable: true,
    render: (row) => (row.lastUsedAt ? startedText(row.lastUsedAt) : "Never")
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
          search: (prev) => ({ ...prev, connectionId: undefined })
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
  const allTokens = useAccessTokens();
  const tokens = isAll ? allTokens : allTokens.filter((token) => token.owner === PROTOTYPE_ME);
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
  const [revoking, setRevoking] = useState<TAccessToken>();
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
  const openToken = tokens.find((token) => token.id === openConnectionId);
  // Prototype: an app's last use is its latest conversation.
  const appLastUsedAt = new Date(Date.now() - 4 * 60_000).toISOString();
  const allRows: TRow[] = [
    ...tokens.map((token) => ({
      kind: "token" as const,
      id: token.id,
      token,
      member: token.owner,
      status: tokenStatus(token),
      createdAt: token.createdAt,
      lastUsedAt: token.lastUsedAt,
      access: token
    })),
    ...appRows.map((session) => ({
      kind: "app" as const,
      id: session.id,
      session,
      member: memberColumn.text?.(session) ?? "",
      status: "active" as const,
      createdAt: session.createdAt,
      lastUsedAt: appLastUsedAt,
      access: appAccessOf(appAccess, session.id, appOfRow(session).name)
    }))
  ];
  const valuesOf = (field: string) =>
    filters.find((filter) => filter.field === field)?.values ?? [];
  const term = search.trim().toLowerCase();
  const rows = allRows
    .filter((row) => !term || `${nameOf(row)} ${row.member}`.toLowerCase().includes(term))
    // Revoked and expired agents stay out of the list unless the Status filter asks for them.
    .filter((row) => {
      const statuses = valuesOf(FILTER_STATUS);
      return statuses.length ? statuses.includes(row.status) : row.status === "active";
    })
    .filter((row) => {
      const through = valuesOf(FILTER_THROUGH);
      return !through.length || through.includes(row.kind);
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
  const filterFields: FilterBarField[] = [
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
            options: [...new Set(allRows.map((row) => row.member))]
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
    renderMenu: (row) => {
      if (row.status !== "active")
        return (
          <DropdownMenuItem onSelect={() => openConnection(row.id)}>
            <Icon name="eye" />
            View
          </DropdownMenuItem>
        );
      return row.kind === "token" ? (
        <>
          <DropdownMenuItem onSelect={() => openConnection(row.token.id)}>
            <Icon name={row.member === PROTOTYPE_ME ? "pencil" : "eye"} />
            {row.member === PROTOTYPE_ME ? "View and edit" : "View"}
          </DropdownMenuItem>
          <DropdownMenuItem variant="destructive" onSelect={() => setRevoking(row.token)}>
            <Icon name="trash" />
            Revoke token
          </DropdownMenuItem>
        </>
      ) : (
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

  const columns = agentColumns(openConnection);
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
      icon="cable"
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
          rowLabel={nameOf}
          rowActions={rowActions}
          sort={sort}
          onSortChange={setSort}
          empty={emptyState}
          pagination={tokens.length ? undefined : pagination}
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
      {openToken && (
        <AccessTokenSheet
          projectId={projectId}
          token={openToken}
          onShowIdentity={isAll ? () => showIdentity(openToken.owner) : undefined}
          onOpenChange={(open) => !open && openConnection(undefined)}
          onRevoke={() => setRevoking(openToken)}
        />
      )}
      <AlertDialog
        open={Boolean(revoking)}
        onOpenChange={(open) => !open && setRevoking(undefined)}
      >
        <AlertDialogContent tone="danger">
          <AlertDialogHeader>
            <AlertDialogTitle>{`Revoke ${revoking?.name ?? ""}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              Any agent using this token loses access right away. It stays under Status: Revoked,
              with its activity, for as long as its logs are kept.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (!revoking) return;
                revokeAccessToken(revoking.id);
                if (openConnectionId === revoking.id) openConnection(undefined);
                saved(`Revoked ${revoking.name}`);
                setRevoking(undefined);
              }}
            >
              Revoke token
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
