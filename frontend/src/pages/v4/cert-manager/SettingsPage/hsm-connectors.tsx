import { useMemo, useState } from "react";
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
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import {
  DataTable,
  type DataTableColumn,
  type DataTableRowActions
} from "@infisical/cipher/ui/data-table";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { DropdownMenuItem, DropdownMenuSeparator } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Inline } from "@infisical/cipher/ui/layout";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { RowLink } from "@infisical/cipher/ui/row-link";
import { Skeleton } from "@infisical/cipher/ui/skeleton";

import { HsmConnectorsUpgradeIntent } from "@app/components/license/UpgradeGate/capability-upgrade-intents";
import {
  ProjectPermissionHsmConnectorActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import type { THsmConnector } from "@app/hooks/api/hsmConnectors/types";

import { formatDate } from "../../access/roles";
import { failed, saved, toast } from "../../access/toast";
import { ListToolbar } from "../../access/ui";
import { copyText } from "../../clipboard";
import { useV4Adapter } from "../../data/adapters";
import type { HsmPlan } from "../../data/cert-manager-settings/contract-hsm";
import { UpgradeGate } from "../../license";
import { orgHref, useGo } from "../../links";
import { EditHsmConnectorSheet } from "./hsm-connector-edit-sheet";
import { AddHsmConnectorSheet } from "./hsm-connector-wizard";
import { HSM_DOCS_URL } from "./hsm-shared";
import { RESTRICTED, useCertManagerSettingsScope, useSettingsPermission } from "./shared";

type Sort = { columnId: string; direction: "asc" | "desc" };

const docs = <DocumentationLink href={HSM_DOCS_URL} subject="HSM connectors" />;

export const DeleteHsmConnectorDialog = ({
  connector,
  onClose,
  onDeleted
}: {
  connector?: THsmConnector;
  onClose: () => void;
  onDeleted?: () => void;
}) => {
  const remove = useV4Adapter("certManagerSettings").useDeleteHsmConnector();
  const [pending, setPending] = useState(false);
  return (
    <AlertDialog open={Boolean(connector)} onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent tone="danger" pending={pending}>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete HSM connector</AlertDialogTitle>
          <AlertDialogDescription>
            {`Delete ${connector?.name ?? ""}? Certificates that still use this connector block the deletion. Keys on your HSM are not touched.`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={pending}
            onClick={async (event) => {
              event.preventDefault();
              if (!connector) return;
              setPending(true);
              const deleted = await remove.mutateAsync({ connectorId: connector.id }).then(
                () => true,
                () => false
              );
              setPending(false);
              if (!deleted) return;
              saved(`HSM connector ${connector.name} deleted`);
              onClose();
              onDeleted?.();
            }}
          >
            Delete
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

const ConnectorsCard = ({ orgId, plan }: { orgId: string; plan: HsmPlan }) => {
  const adapter = useV4Adapter("certManagerSettings");
  const go = useGo();
  const { permission } = useSettingsPermission();
  const blocked = (action: ProjectPermissionHsmConnectorActions) =>
    permission.can(action, ProjectPermissionSub.HsmConnectors) ? undefined : RESTRICTED;
  const { data: connectors = [], isPending } = adapter.useHsmConnectors();
  const { data: gateways = [] } = adapter.useHsmAllGateways();
  const { data: pools = [] } = adapter.useHsmGatewayPools();
  const test = adapter.useTestHsmConnector();
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<Sort>({ columnId: "name", direction: "asc" });
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<THsmConnector>();
  const [deleting, setDeleting] = useState<THsmConnector>();
  const [testingId, setTestingId] = useState<string>();

  const reachedFrom = (connector: THsmConnector) => {
    if (connector.gatewayId)
      return (
        gateways.find((entry) => entry.id === connector.gatewayId)?.name ?? connector.gatewayId
      );
    if (connector.gatewayPoolId)
      return (
        pools.find((entry) => entry.id === connector.gatewayPoolId)?.name ?? connector.gatewayPoolId
      );
    return null;
  };

  const visible = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const key = (connector: THsmConnector) =>
      sort.columnId === "created" ? connector.createdAt : connector.name;
    return connectors
      .filter(
        (connector) =>
          !needle ||
          connector.name.toLowerCase().includes(needle) ||
          connector.slotLabel.toLowerCase().includes(needle) ||
          (connector.description ?? "").toLowerCase().includes(needle)
      )
      .sort((a, b) => key(a).localeCompare(key(b)) * (sort.direction === "asc" ? 1 : -1));
  }, [connectors, search, sort]);

  const verify = async (connector: THsmConnector) => {
    setTestingId(connector.id);
    const result = await test
      .mutateAsync({ connectorId: connector.id })
      .catch((error: unknown) => {
        failed(`Couldn't verify ${connector.name}`, error);
        return undefined;
      })
      .finally(() => setTestingId(undefined));
    if (!result) return;
    if (result.ok) {
      toast({
        tone: "ok",
        title: `HSM connector ${connector.name} verified`,
        description: "The gateway reached the HSM and the slot is online."
      });
      return;
    }
    const firstFailed = result.members.find((member) => !member.ok);
    toast({
      tone: "bad",
      title: `Couldn't verify ${connector.name}`,
      description:
        firstFailed && !firstFailed.ok
          ? `${firstFailed.errorCode}: ${firstFailed.errorMessage}`
          : "The verify against the HSM failed."
    });
  };

  const columns: DataTableColumn<THsmConnector>[] = [
    {
      id: "name",
      header: "Name",
      primary: true,
      sortable: true,
      grow: true,
      render: (connector) => (
        <RowLink link={go.link(orgHref(orgId, `/cert-manager/hsm-connectors/${connector.id}`))}>
          {connector.name}
        </RowLink>
      )
    },
    { id: "reached-from", header: "Reached from", width: 220, render: reachedFrom },
    {
      id: "slot",
      header: "Slot",
      mono: true,
      width: 200,
      render: (connector) => connector.slotLabel
    },
    {
      id: "created",
      header: "Created",
      sortable: true,
      width: 140,
      render: (connector) => formatDate(connector.createdAt)
    }
  ];

  const testBlocked = (connector: THsmConnector) =>
    blocked(ProjectPermissionHsmConnectorActions.Test) ??
    (testingId === connector.id ? "Verifying" : undefined);
  const deleteBlocked = blocked(ProjectPermissionHsmConnectorActions.Delete);

  const rowActions: DataTableRowActions<THsmConnector> = {
    inline: [
      {
        label: "Edit details",
        icon: "pencil",
        disabledReason: () => blocked(ProjectPermissionHsmConnectorActions.Edit),
        onSelect: setEditing
      }
    ],
    renderMenu: (connector) => (
      <>
        <DropdownMenuItem
          onSelect={async () => {
            if (await copyText(connector.id)) saved("Connector ID copied");
          }}
        >
          <Icon name="copy" />
          Copy connector ID
        </DropdownMenuItem>
        <DropdownMenuItem
          disabledReason={testBlocked(connector)}
          onSelect={() => verify(connector)}
        >
          <Icon name="check-c" />
          {testingId === connector.id ? "Verifying..." : "Verify"}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          variant="destructive"
          disabledReason={deleteBlocked}
          onSelect={() => setDeleting(connector)}
        >
          <Icon name="trash" />
          Delete connector
        </DropdownMenuItem>
      </>
    )
  };

  return (
    <>
      <Card
        variant="framed"
        flush
        title="HSM connectors"
        badges={docs}
        action={
          <Inline gap={8} align="center">
            <ListToolbar search={search} onSearch={setSearch} placeholder="Search HSM connectors" />
            <Button
              variant="outline"
              icon="plus"
              disabledReason={blocked(ProjectPermissionHsmConnectorActions.Create)}
              onClick={() => setAdding(true)}
            >
              Add HSM connector
            </Button>
          </Inline>
        }
      >
        <DataTable
          label="HSM connectors"
          rows={visible}
          columns={columns}
          rowActions={rowActions}
          getRowId={(connector) => connector.id}
          rowLabel={(connector) => connector.name}
          loading={isPending}
          loadingRows={3}
          sort={sort}
          onSortChange={setSort}
          empty={
            search.trim() ? (
              <NoResultsState onClear={() => setSearch("")} />
            ) : (
              <EmptyState
                size="sm"
                icon="key"
                title="No HSM connectors yet"
                description="Add one to register a slot on your hardware security module."
              />
            )
          }
        />
      </Card>
      <AddHsmConnectorSheet orgId={orgId} plan={plan} open={adding} onOpenChange={setAdding} />
      <EditHsmConnectorSheet
        connector={editing}
        plan={plan}
        onClose={() => setEditing(undefined)}
      />
      <DeleteHsmConnectorDialog connector={deleting} onClose={() => setDeleting(undefined)} />
    </>
  );
};

export const HsmConnectorsTab = () => {
  const { orgId } = useCertManagerSettingsScope();
  const [upgradeOpen, setUpgradeOpen] = useState(false);
  const { data: plan, isPending } = useV4Adapter("certManagerSettings").useHsmPlan(orgId);
  if (isPending || !plan)
    return (
      <Card variant="framed" title="HSM connectors" badges={docs}>
        <Skeleton height={120} />
      </Card>
    );
  if (!plan.hsm)
    return (
      <Card variant="framed" title="HSM connectors" badges={docs}>
        <EmptyState
          size="sm"
          icon="lock"
          title="HSM connectors are on the Enterprise plan"
          description="Upgrade to use keys from your hardware security module for every cryptographic operation."
          actions={<Button onClick={() => setUpgradeOpen(true)}>Upgrade plan</Button>}
        />
        <UpgradeGate
          paywallKey="cert-manager.hsm-connectors"
          isOpen={upgradeOpen}
          onOpenChange={setUpgradeOpen}
          intent={{ ...HsmConnectorsUpgradeIntent, isEnterpriseFeature: false }}
        />
      </Card>
    );
  return <ConnectorsCard orgId={orgId} plan={plan} />;
};
