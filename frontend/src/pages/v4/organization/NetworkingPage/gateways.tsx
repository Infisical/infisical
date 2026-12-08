import { useMemo, useState } from "react";
import { FilterBar } from "@infisical/cipher/patterns/filter-bar";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import { DropdownMenuItem, DropdownMenuSeparator } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { RowLink } from "@infisical/cipher/ui/row-link";
import { Switch } from "@infisical/cipher/ui/switch";
import { Tabs } from "@infisical/cipher/ui/tabs";
import { useNavigate, useParams } from "@tanstack/react-router";
import { HeartPulseIcon } from "lucide-react";

import {
  OrgGatewayPermissionActions,
  OrgPermissionActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";
import type { TGatewayPool } from "@app/hooks/api/gateway-pools/types";
import type { TGatewayV2 } from "@app/hooks/api/gateways-v2/types";

import { useOrgPermission } from "../../access/permissions";
import { failed, saved, toast } from "../../access/toast";
import { AccessRestricted, RESTRICTED, usePagedList } from "../../access/ui";
import { copyText } from "../../clipboard";
import { useV4Adapter } from "../../data/adapters";
import { orgHref, useGo, v4Path } from "../../links";
import { ConfirmDialog } from "../../networking/confirm-dialog";
import { GatewayHealth, isGatewayRegistered, useGatewayHealthCheck } from "../../networking/health";
import { NameDialog } from "../../networking/name-dialog";
import type { NetworkingDialog } from "./NetworkingPage";
import { PoolSheet, PoolsTable } from "./pools";

type GatewayView = "all-gateways" | "gateway-pools";

const matches = (gateway: TGatewayV2, needle: string) =>
  gateway.name.toLowerCase().includes(needle);

const compare = (a: TGatewayV2, b: TGatewayV2, columnId: string) => {
  if (columnId === "connected")
    return a.connectedResourcesCount - b.connectedResourcesCount || a.name.localeCompare(b.name);
  return a.name.localeCompare(b.name);
};

const resourcesLabel = (count: number) => `${count} resource${count === 1 ? "" : "s"}`;

const Enforcement = ({ onUpgrade }: { onUpgrade: () => void }) => {
  const { orgId } = useParams({ from: v4Path("/organizations/$orgId") });
  const org = useV4Adapter("org");
  const { data: organization } = org.useOrganization(orgId);
  const { data: subscription } = useV4Adapter("networking").useSubscription(orgId);
  const update = org.useUpdateOrganization();
  const { permission } = useOrgPermission();
  const canEdit = permission.can(OrgPermissionActions.Edit, OrgPermissionSubjects.Settings);
  const required = Boolean(organization?.requireGatewayPools);
  return (
    <Card
      title={
        <Inline gap={8} align="center">
          Require gateway pools
          {required && <Badge tone="ok">Active</Badge>}
        </Inline>
      }
      description="Resources connect only through a gateway pool, not an individual gateway. Resources already using an individual gateway keep working."
      action={
        <Switch
          aria-label="Require gateway pools"
          checked={required}
          disabled={!canEdit || update.isPending}
          title={canEdit ? undefined : RESTRICTED}
          onChange={async (next) => {
            if (next && !subscription?.gatewayPool) {
              onUpgrade();
              return;
            }
            await update.mutateAsync({ orgId, requireGatewayPools: next });
            toast({
              tone: "ok",
              title: next
                ? "Resources in this organization now require a gateway pool"
                : "Resources in this organization can now use individual gateways"
            });
          }}
        />
      }
    />
  );
};

const AutomaticUpdates = () => {
  const { orgId } = useParams({ from: v4Path("/organizations/$orgId") });
  const org = useV4Adapter("org");
  const { data: organization } = org.useOrganization(orgId);
  const update = org.useUpdateOrganization();
  const { permission } = useOrgPermission();
  const editBlock = permission.can(OrgPermissionActions.Edit, OrgPermissionSubjects.Settings)
    ? undefined
    : RESTRICTED;
  const isSubOrganization =
    Boolean(organization?.rootOrgId) && organization?.rootOrgId !== organization?.id;
  return (
    <Card
      title="Automatic gateway updates"
      description={`Gateways update their Infisical CLI to new releases on their own. ${
        isSubOrganization
          ? "Set in the root organization, which covers the gateways in its sub-organizations."
          : "Turn off to keep every gateway on the version it runs."
      }`}
      action={
        <Switch
          aria-label="Automatic gateway updates"
          checked={organization?.gatewayAutoUpdateEnabled ?? true}
          disabledReason={
            isSubOrganization
              ? "Set in the root organization"
              : (editBlock ?? (update.isPending ? "Saving" : undefined))
          }
          onCheckedChange={async (next) => {
            try {
              await update.mutateAsync({ orgId, gatewayAutoUpdateEnabled: next });
              saved(
                next
                  ? "Gateways in this organization now update automatically"
                  : "Gateways in this organization now stay on the version they run"
              );
            } catch (error) {
              failed("Automatic gateway updates were not changed", error);
            }
          }}
        />
      }
    />
  );
};

export const GatewaysPanel = ({
  view,
  onViewChange,
  dialog,
  onDialogChange
}: {
  view: GatewayView;
  onViewChange: (view: GatewayView) => void;
  dialog?: NetworkingDialog;
  onDialogChange: (dialog?: NetworkingDialog) => void;
}) => {
  const { orgId } = useParams({ from: v4Path("/organizations/$orgId") });
  const navigate = useNavigate();
  const go = useGo();
  const networking = useV4Adapter("networking");
  const { permission, isPending: permissionPending } = useOrgPermission();
  const { data: subscription } = networking.useSubscription(orgId);
  const showPools = Boolean(subscription?.gatewayPool);
  const { data: gateways = [], isPending } = networking.useGateways();
  const { data: pools = [] } = networking.usePools({
    enabled: showPools,
    refetchInterval: 15_000
  });
  const createGateway = networking.useCreateGateway();
  const updateGateway = networking.useUpdateGateway();
  const deleteGateway = networking.useDeleteGateway();
  const createPool = networking.useCreatePool();
  const healthCheck = useGatewayHealthCheck();
  const [poolSearch, setPoolSearch] = useState("");
  const [renaming, setRenaming] = useState<TGatewayV2>();
  const [deleting, setDeleting] = useState<TGatewayV2>();
  const [poolId, setPoolId] = useState<string>();
  const list = usePagedList({
    table: "gatewaysTable",
    rows: gateways,
    matches,
    compare,
    initialSort: { columnId: "name", direction: "asc" }
  });
  const poolsByGateway = useMemo(() => {
    const map = new Map<string, TGatewayPool[]>();
    pools.forEach((pool) =>
      pool.memberGatewayIds.forEach((gatewayId) =>
        map.set(gatewayId, [...(map.get(gatewayId) ?? []), pool])
      )
    );
    return map;
  }, [pools]);

  const can = (action: OrgGatewayPermissionActions) =>
    permission.can(action, OrgPermissionSubjects.Gateway);

  if (!permissionPending && !can(OrgGatewayPermissionActions.ListGateways))
    return <AccessRestricted requirement="list Gateways" />;

  const canEdit = can(OrgGatewayPermissionActions.EditGateways);
  const canDelete = can(OrgGatewayPermissionActions.DeleteGateways);
  const isPools = view === "gateway-pools";

  const columns: DataTableColumn<TGatewayV2>[] = [
    {
      id: "name",
      header: "Name",
      sortable: true,
      primary: true,
      grow: true,
      text: (gateway) => gateway.name,
      render: (gateway) => (
        <RowLink link={go.link(orgHref(orgId, `/networking/gateways/${gateway.id}`))}>
          {gateway.name}
        </RowLink>
      )
    },
    ...(showPools
      ? [
          {
            id: "pools",
            header: "Pools",
            width: 240,
            dropFirst: true,
            render: (gateway: TGatewayV2) => {
              const memberOf = poolsByGateway.get(gateway.id) ?? [];
              if (!memberOf.length) return null;
              return (
                <Inline gap={4} wrap>
                  {memberOf.map((pool) => (
                    <Button
                      key={pool.id}
                      variant="link"
                      underline="hover"
                      data-row-interactive=""
                      onClick={() => setPoolId(pool.id)}
                    >
                      {pool.name}
                    </Button>
                  ))}
                </Inline>
              );
            }
          }
        ]
      : []),
    {
      id: "connected",
      header: "Connected",
      sortable: true,
      width: 140,
      dropFirst: true,
      render: (gateway) =>
        gateway.connectedResourcesCount > 0 ? resourcesLabel(gateway.connectedResourcesCount) : null
    },
    {
      id: "health",
      header: "Health check",
      width: 160,
      render: (gateway) => (
        <GatewayHealth gateway={gateway} checking={healthCheck.isChecking(gateway.id)} />
      )
    }
  ];

  return (
    <Stack gap={24}>
      <FilterBar
        label={isPools ? "Gateway pool filters" : "Gateway filters"}
        editor="batched"
        fields={[]}
        value={[]}
        onChange={() => undefined}
        search={
          <Input
            icon="search"
            aria-label={isPools ? "Search gateway pools" : "Search gateways"}
            placeholder={isPools ? "Search pools" : "Search gateways"}
            slashShortcut
            value={isPools ? poolSearch : list.search}
            onChange={(event) =>
              isPools ? setPoolSearch(event.target.value) : list.setSearch(event.target.value)
            }
          />
        }
        actions={
          <Tabs
            variant="segmented"
            label="Gateway view"
            value={view}
            onChange={(value) => onViewChange(value as GatewayView)}
            tabs={[
              { value: "all-gateways", label: "All gateways", content: null },
              { value: "gateway-pools", label: "Gateway pools", content: null }
            ]}
          />
        }
      />
      {isPools ? (
        <PoolsTable
          search={poolSearch}
          onOpenPool={setPoolId}
          onUpgrade={() => onDialogChange("upgrade")}
        />
      ) : (
        <DataTable
          label="Gateways"
          rows={list.pageRows}
          loading={isPending}
          columns={columns}
          getRowId={(gateway) => gateway.id}
          rowLabel={(gateway) => gateway.name}
          sort={list.sort}
          onSortChange={list.setSort}
          pagination={list.pagination}
          rowActions={{
            inline: [
              {
                label: "Trigger health check",
                icon: HeartPulseIcon,
                disabledReason: (gateway) =>
                  isGatewayRegistered(gateway) ? undefined : "This gateway is not registered yet",
                loading: (gateway) => healthCheck.isChecking(gateway.id),
                onSelect: healthCheck.run
              }
            ],
            renderMenu: (gateway) => (
              <>
                <DropdownMenuItem
                  onSelect={async () => {
                    if (await copyText(gateway.id))
                      toast({ tone: "neutral", title: "Gateway ID copied to clipboard" });
                  }}
                >
                  <Icon name="copy" />
                  Copy ID
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={!canEdit}
                  description={canEdit ? undefined : RESTRICTED}
                  onSelect={() => setRenaming(gateway)}
                >
                  <Icon name="pencil" />
                  Rename gateway
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  disabled={!canDelete}
                  description={canDelete ? undefined : RESTRICTED}
                  onSelect={() => setDeleting(gateway)}
                >
                  <Icon name="trash" />
                  Delete gateway
                </DropdownMenuItem>
              </>
            )
          }}
          empty={
            gateways.length ? (
              <NoResultsState onClear={() => list.setSearch("")} />
            ) : (
              <EmptyState size="sm" icon="server" title="No gateways yet" />
            )
          }
        />
      )}
      <Enforcement onUpgrade={() => onDialogChange("upgrade")} />
      <AutomaticUpdates />
      <NameDialog
        open={dialog === "gateway"}
        onOpenChange={(open) => !open && onDialogChange(undefined)}
        title="Create gateway"
        description="Create a gateway to securely proxy Infisical traffic into your infrastructure."
        placeholder="prod-us-east"
        submitLabel="Create gateway"
        taken={gateways.map((gateway) => gateway.name)}
        onSubmit={async (name) => {
          const gateway = await createGateway.mutateAsync({
            name,
            authMethod: { method: "token" }
          });
          navigate({
            to: v4Path("/organizations/$orgId/networking/gateways/$gatewayId"),
            params: { orgId, gatewayId: gateway.id }
          });
        }}
      />
      <NameDialog
        open={dialog === "pool"}
        onOpenChange={(open) => !open && onDialogChange(undefined)}
        title="Create gateway pool"
        description="Group gateways for high availability and automatic failover."
        placeholder="us-primary"
        submitLabel="Create pool"
        taken={pools.map((pool) => pool.name)}
        onSubmit={async (name) => {
          await createPool.mutateAsync({ name });
          toast({ tone: "ok", title: `Pool "${name}" created` });
        }}
      />
      <NameDialog
        open={Boolean(renaming)}
        onOpenChange={(open) => !open && setRenaming(undefined)}
        title="Rename gateway"
        initialName={renaming?.name}
        placeholder="prod-us-east"
        submitLabel="Save changes"
        onSubmit={async (name) => {
          if (!renaming) return;
          await updateGateway.mutateAsync({ gatewayId: renaming.id, name });
          toast({ tone: "ok", title: "Gateway renamed" });
        }}
      />
      <ConfirmDialog
        open={Boolean(deleting)}
        onOpenChange={(open) => !open && setDeleting(undefined)}
        title={`Delete ${deleting?.name ?? "gateway"}?`}
        description="This permanently removes the gateway from your organization and cannot be undone."
        confirmText="delete"
        action="Delete gateway"
        onConfirm={async () => {
          if (!deleting) return;
          await deleteGateway.mutateAsync(deleting.id);
          toast({ tone: "ok", title: "Successfully deleted gateway" });
        }}
      />
      <PoolSheet
        pool={pools.find((pool) => pool.id === poolId)}
        onOpenChange={(open) => !open && setPoolId(undefined)}
      />
    </Stack>
  );
};
