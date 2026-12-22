import { useState } from "react";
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
import { Badge, type BadgeTone, Count } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { DropdownMenuItem } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Pagination } from "@infisical/cipher/ui/pagination";
import { SettingsCard } from "@infisical/cipher/ui/settings-card";
import { Switch } from "@infisical/cipher/ui/switch";
import { Meta } from "@infisical/cipher/ui/text";
import { Tooltip } from "@infisical/cipher/ui/tooltip";
import { UnplugIcon } from "lucide-react";

import {
  OrgPermissionActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";
import {
  getCertificateManagerAccessLevel,
  getSecretsManagementAccessLevel
} from "@app/helpers/oauthAccessLevels";
import type { TMcpConnection } from "@app/hooks/api/mcpConnections/types";
import type { Organization } from "@app/hooks/api/organization/types";
import { timeAgo } from "@app/lib/fn/date";

import { useDebounced } from "../../access/org/use-debounced";
import { formatDateTime } from "../../access/roles";
import { failed, saved } from "../../access/toast";
import { AccessRestricted, ListToolbar, orgPermission, RESTRICTED } from "../../access/ui";
import { usePageSize } from "../../components/use-page-size";
import { useSearchPending } from "../../components/use-search-pending";
import { useV4Adapter } from "../../data/adapters";

const PAGE_SIZES = [10, 20, 50, 100];

const ACCESS_LEVEL_TONE: Record<string, BadgeTone> = {
  neutral: "outline",
  info: "info",
  warning: "warn"
};

const renderAccessLevel = (
  level: ReturnType<
    typeof getSecretsManagementAccessLevel | typeof getCertificateManagerAccessLevel
  >
) =>
  level ? (
    <Badge tone={ACCESS_LEVEL_TONE[level.badge.variant]}>{level.title}</Badge>
  ) : (
    <Badge tone="outline">No access</Badge>
  );

const memberName = ({ firstName, lastName, username, email }: TMcpConnection["user"]) =>
  [firstName, lastName].filter(Boolean).join(" ") || username || email || "Unknown member";

const RelativeTime = ({ date }: { date: string }) => (
  <Tooltip content={formatDateTime(date)}>
    <time dateTime={date} className="w-fit cursor-help">
      {timeAgo(new Date(date), new Date())}
    </time>
  </Tooltip>
);

const connectionColumns: DataTableColumn<TMcpConnection>[] = [
  {
    id: "member",
    header: "Member",
    primary: true,
    grow: true,
    minWidth: 200,
    text: (row) => memberName(row.user),
    render: (row) => memberName(row.user),
    badges: (row) =>
      !row.isOrgMember && (
        <Tooltip content="Removed from the organization. Their client can't run tools, but works again if they're added back.">
          <Badge tone="outline">Not a member</Badge>
        </Tooltip>
      ),
    secondary: (row) =>
      row.user.email && row.user.email !== memberName(row.user) ? row.user.email : undefined
  },
  {
    id: "client",
    header: "Client",
    minWidth: 180,
    maxWidth: 320,
    text: (row) => row.clientName,
    render: (row) => row.clientName,
    secondary: (row) => row.clientId && <Meta truncate>{row.clientId}</Meta>
  },
  {
    id: "secretsManagementAccess",
    header: "Secrets Management",
    width: 160,
    render: (row) => renderAccessLevel(getSecretsManagementAccessLevel(row.scopes))
  },
  {
    id: "certificateManagerAccess",
    header: "Certificate Manager",
    width: 160,
    render: (row) => renderAccessLevel(getCertificateManagerAccessLevel(row.scopes))
  },
  {
    id: "authorized",
    header: "Authorized",
    width: 130,
    render: (row) => <RelativeTime date={row.createdAt} />
  },
  {
    id: "lastUsed",
    header: "Last used",
    width: 130,
    render: (row) => <RelativeTime date={row.lastUsedAt} />
  }
];

const McpConnections = ({ organization }: { organization: Organization }) => {
  const adapter = useV4Adapter("orgSettings");
  const [search, setSearch] = useState("");
  const debounced = useDebounced(search.trim());
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = usePageSize("mcpConnectionsTable", 10);
  const { data, isPending, error, refetch, isPlaceholderData } = adapter.useMcpConnections({
    orgId: organization.id,
    offset: (page - 1) * perPage,
    limit: perPage,
    search: debounced || undefined
  });
  const searchPending = useSearchPending(debounced, isPlaceholderData);
  const revoke = adapter.useRevokeMcpConnection();
  const [revoking, setRevoking] = useState<TMcpConnection>();
  const [confirming, setConfirming] = useState(false);

  const rows = data?.connections ?? [];
  const total = data?.totalCount ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / perPage));
  if (page > pageCount && !isPending) setPage(pageCount);
  const searching = Boolean(debounced);

  const revokeConnection = async (connection: TMcpConnection) => {
    try {
      await revoke.mutateAsync({ orgId: organization.id, connectionId: connection.id });
      saved(`Revoked ${connection.clientName} for ${memberName(connection.user)}`);
    } catch (revokeError) {
      failed("Failed to revoke MCP connection", revokeError);
    }
    setConfirming(false);
  };

  const renderBody = () => {
    if (error)
      return (
        <EmptyState
          icon="alert"
          ghost={false}
          title="Connections could not be loaded"
          description="Check your network and try again."
          actions={
            <Button variant="outline" size="sm" onClick={() => refetch()}>
              Retry
            </Button>
          }
        />
      );
    if (!isPending && rows.length === 0)
      return (
        <EmptyState
          icon={searching ? "search" : "cable"}
          title={searching ? "No connections match this search" : "No MCP connections"}
          description={
            searching
              ? undefined
              : "Connections appear here after a member authorizes an MCP client."
          }
        />
      );
    return (
      <DataTable
        label="MCP connections"
        rows={rows}
        columns={connectionColumns}
        loading={isPending}
        refreshing={searchPending.results}
        stackBelow={640}
        getRowId={(row) => row.id}
        rowLabel={(row) => `${row.clientName}, ${memberName(row.user)}`}
        rowActions={{
          renderMenu: (row) => (
            <DropdownMenuItem
              variant="destructive"
              onSelect={() => {
                setRevoking(row);
                setConfirming(true);
              }}
            >
              <UnplugIcon />
              Revoke connection
            </DropdownMenuItem>
          )
        }}
        pagination={
          total > 0 ? (
            <Pagination
              variant="compact"
              page={page}
              pageCount={pageCount}
              total={total}
              pageSize={perPage}
              pageSizeOptions={PAGE_SIZES}
              onPageChange={setPage}
              onPageSizeChange={(size) => {
                setPerPage(size);
                setPage(1);
              }}
            />
          ) : undefined
        }
      />
    );
  };

  const revokingClient = revoking?.clientName;
  const revokingMember = revoking ? memberName(revoking.user) : "";
  return (
    <>
      <SettingsCard
        flush
        title="MCP connections"
        badges={total > 0 || searching ? <Count tone="hue">{total}</Count> : undefined}
        description={
          organization.mcpEnabled
            ? undefined
            : "MCP access is off, so these clients can't run tools. They work again when you turn it back on."
        }
        action={
          total > 0 || searching ? (
            <ListToolbar
              search={search}
              pending={searchPending.search}
              onSearch={(value) => {
                setSearch(value);
                setPage(1);
              }}
              placeholder="Search by member, email or client"
            />
          ) : undefined
        }
      >
        {renderBody()}
      </SettingsCard>
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent tone="danger" icon={UnplugIcon} pending={revoke.isPending}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Revoke {revokingClient} for {revokingMember}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              {revokingClient} stops working for {revokingMember} right away. They can connect it
              again while MCP access is on.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              loading={revoke.isPending}
              onClick={(event) => {
                event.preventDefault();
                if (revoking) revokeConnection(revoking);
              }}
            >
              Revoke
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};

export const McpCard = ({
  organization,
  canEdit
}: {
  organization: Organization;
  canEdit: boolean;
}) => {
  const updateOrg = useV4Adapter("org").useUpdateOrganization();
  const [confirmingOff, setConfirmingOff] = useState(false);
  const update = async (mcpEnabled: boolean) => {
    try {
      await updateOrg.mutateAsync({ orgId: organization.id, mcpEnabled });
      saved(`MCP access turned ${mcpEnabled ? "on" : "off"}`);
    } catch (error) {
      failed("Failed to update MCP access", error);
    }
  };
  return (
    <>
      <SettingsCard
        title="Infisical MCP"
        badges={
          <DocumentationLink
            href="https://infisical.com/docs/documentation/platform/mcp-server"
            subject="Infisical MCP"
          />
        }
      >
        <Switch
          layout="row"
          label="Allow MCP clients"
          description="Members can connect AI tools and use them within their own permissions."
          checked={organization.mcpEnabled}
          disabled={updateOrg.isPending}
          disabledReason={canEdit ? undefined : RESTRICTED}
          onCheckedChange={(checked) => (checked ? update(true) : setConfirmingOff(true))}
        />
        <AlertDialog open={confirmingOff} onOpenChange={setConfirmingOff}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Turn off MCP access?</AlertDialogTitle>
              <AlertDialogDescription>
                Members&apos; MCP clients stop working right away, and nobody can connect a new one.
                Existing connections are kept and work again when you turn MCP access back on.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                loading={updateOrg.isPending}
                onClick={async (event) => {
                  event.preventDefault();
                  await update(false);
                  setConfirmingOff(false);
                }}
              >
                Turn off
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </SettingsCard>
      {canEdit ? (
        <McpConnections organization={organization} />
      ) : (
        <SettingsCard flush title="MCP connections">
          <AccessRestricted
            missing={[orgPermission(OrgPermissionActions.Edit, OrgPermissionSubjects.Settings)]}
          />
        </SettingsCard>
      )}
    </>
  );
};
