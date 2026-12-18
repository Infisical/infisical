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
import {
  DataTable,
  type DataTableColumn,
  type DataTableRowActions
} from "@infisical/cipher/ui/data-table";
import { Badge } from "@infisical/cipher/ui/badge";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { Input } from "@infisical/cipher/ui/input";
import { DropdownMenuItem } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Media } from "@infisical/cipher/ui/item";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { SmallText } from "@infisical/cipher/ui/text";
import { PageHeader } from "@infisical/cipher/ui/page-header";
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
import {
  accessText,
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
  type TAccessToken,
  useAccessTokens
} from "../resources/agent-connections";
import { AgentVaultDocs } from "../resources/agent-vault-utils";
import { ResourceViewToggle } from "../resources/resource-view-toggle";
import { memberColumn } from "../AgentVaultSettingsPage/connected-apps/connected-apps-tab";
import { appOfRow, loadFailed, useConnections } from "./connections";
import { McpAppMedia, SelfReportedBadge } from "../resources/mcp-app";
import { IdentityLink } from "../resources/cross-links";

const route = v4Path("/organizations/$orgId/projects/agent-vault/$projectId/agent-connections");

type TRowMeta = {
  member: string;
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

// Each filter field and the URL param that carries it; values are comma-separated.
const URL_FILTERS: [field: string, param: "identity" | "service" | "skill" | "through" | "lastUsed"][] = [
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
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" })
  });
};

const nameOf = (row: TRow) =>
  row.kind === "token" ? row.token.name : mcpAppLabel(appOfRow(row.session));

// The same person and machine icons the Sessions page uses for who a run belongs to.
const Owner = ({
  isMachine,
  children,
  onBehalfOf
}: {
  isMachine?: boolean;
  children: ReactNode;
  onBehalfOf?: string;
}) => (
  <Inline gap={8} align="center" wrap={false}>
    <Icon
      name={isMachine ? "machine" : "user"}
      label={isMachine ? "Machine identity" : "User"}
    />
    <Stack gap={0}>
      <span>{children}</span>
      {onBehalfOf && <SmallText muted>On behalf of {onBehalfOf}</SmallText>}
    </Stack>
  </Inline>
);

const memberCol: DataTableColumn<TRow> = {
  id: "member",
  header: "Identity",
  minWidth: 160,
  text: (row) => row.member,
  render: (row) =>
    row.kind === "token" ? (
      <Owner isMachine={row.token.ownerIsMachine} onBehalfOf={row.token.onBehalfOf}>
        <IdentityLink name={row.token.owner} />
      </Owner>
    ) : (
      <Owner>
        <IdentityLink name={row.member} />
      </Owner>
    )
};

const columns: DataTableColumn<TRow>[] = [
  {
    id: "agent",
    header: "Agent",
    primary: true,
    sortable: true,
    grow: true,
    minWidth: 200,
    text: nameOf,
    media: (row) =>
      row.kind === "token" ? (
        <Media icon="key" size="sm" />
      ) : (
        <McpAppMedia app={appOfRow(row.session)} />
      ),
    render: (row) => (row.kind === "token" ? row.token.name : appOfRow(row.session).name),
    // A self-reported app's host goes on its own line, so the name never gets squeezed out.
    badges: (row) =>
      row.kind === "app" && isSelfReportedMcpApp(appOfRow(row.session)) ? <SelfReportedBadge /> : null,
    secondary: (row) =>
      row.kind === "app" && isSelfReportedMcpApp(appOfRow(row.session))
        ? appOfRow(row.session).host
        : undefined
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
    id: "access",
    header: "Can access",
    width: 168,
    render: (row) =>
      row.kind === "token"
        ? accessText(row.token)
        : accessText(row.access)
  },
  {
    // Tells apart two connections that look the same, such as Claude signed in from two places.
    id: "created",
    header: "Created",
    width: 96,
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
  },
  {
    id: "expires",
    header: "Expires",
    width: 120,
    render: (row) => {
      if (row.kind === "app") return "—";
      if (!row.token.expiresAt) return "Never";
      const minutes = Math.round((new Date(row.token.expiresAt).getTime() - Date.now()) / 60_000);
      if (minutes < 120) return `In ${minutes} min`;
      const days = Math.round((minutes * 60_000) / DAY);
      return `In ${days} ${days === 1 ? "day" : "days"}`;
    }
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
    id ? connectionSheet.openSheet(id) : connectionSheet.closeSheet();
  const legacyConnectionId = legacyTokenId ?? legacyAppId;
  useEffect(() => {
    if (!legacyConnectionId) return;
    navigate({
      to: route,
      params: { orgId, projectId },
      search: (prev) => ({ ...prev, token: undefined, app: undefined, connectionId: legacyConnectionId }),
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
      createdAt: token.createdAt,
      lastUsedAt: token.lastUsedAt,
      access: token
    })),
    ...appRows.map((session) => ({
      kind: "app" as const,
      id: session.id,
      session,
      member: memberColumn.text?.(session) ?? "",
      createdAt: session.createdAt,
      lastUsedAt: appLastUsedAt,
      access: appAccessOf(appAccess, session.id, appOfRow(session).name)
    }))
  ];
  const valuesOf = (field: string) => filters.find((filter) => filter.field === field)?.values ?? [];
  const term = search.trim().toLowerCase();
  const rows = allRows
    .filter((row) => !term || `${nameOf(row)} ${row.member}`.toLowerCase().includes(term))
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
      options: (projectSkills?.skills ?? []).map((skill) => ({ value: skill.name, label: skill.name }))
    },
    { key: FILTER_LAST_USED, label: "Last used", type: "multi-select", options: LAST_USED_OPTIONS }
  ];

  const rowActions: DataTableRowActions<TRow> = {
    menuLabel: "Connection options",
    renderMenu: (row) =>
      row.kind === "token" ? (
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
      )
  };

  const app = disconnecting ? mcpAppLabel(appOfRow(disconnecting)) : "";
  return (
    <>
      <Stack gap={24}>
        <PageHeader
          title="Agent connections"
          description={
            isAll
              ? "Every connected agent, who connected it, and what it can reach."
              : "Agents you connected, and what each one can reach."
          }
          badges={<DocumentationLink href={AgentVaultDocs.appsGuide} subject="apps" />}
          actions={<ConnectAgentMenu onChoose={choose} />}
        />
        <FilterBar
          label="Connection filters"
          editor="batched"
          fields={filterFields}
          value={filters}
          onChange={setFilters}
          searchValue={search}
          search={
            <Input
              icon="search"
              aria-label="Search connections"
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
          actions={
            canSeeAll ? <ResourceViewToggle isAll={isAll} noun="connections" /> : undefined
          }
        />
        <DataTable
          label="Agent connections"
          rows={rows}
          columns={isAll ? [columns[0], memberCol, ...columns.slice(1)] : columns}
          loading={isPending}
          getRowId={(row) => row.id}
          rowLabel={nameOf}
          rowActions={rowActions}
          sort={sort}
          onSortChange={setSort}
          onRowActivate={(row) =>
            row.kind === "token" ? openConnection(row.token.id) : openConnection(row.session.id)
          }
          empty={
            isLoadFailed ? (
              loadFailed
            ) : (
              <EmptyState
                size="sm"
                media="bare"
                icon="cable"
                title="No agents connected yet"
                description="Pick how your agent connects. Either way, you choose which of your services it can use."
                actions={<ConnectAgentCards onChoose={choose} />}
              />
            )
          }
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
      <AlertDialog open={Boolean(revoking)} onOpenChange={(open) => !open && setRevoking(undefined)}>
        <AlertDialogContent tone="danger">
          <AlertDialogHeader>
            <AlertDialogTitle>{`Revoke ${revoking?.name ?? ""}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              Any agent using this token loses access right away. Its past sessions stay in the log.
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
        <PageTitle title="Agent connections" />
        <PageLoader label="Loading agent connections" />
      </>
    );
  return (
    <TooltipProvider>
      <PageTitle title="Agent connections" />
      <MemberView key={projectId} orgId={orgId} projectId={projectId} />
    </TooltipProvider>
  );
};
