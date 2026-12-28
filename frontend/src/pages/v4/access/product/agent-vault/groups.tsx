import { useState } from "react";
import { FilterBar } from "@infisical/cipher/patterns/filter-bar";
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
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import { DropdownMenuItem } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Stack } from "@infisical/cipher/ui/layout";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { UserRoundXIcon } from "lucide-react";

import {
  ProjectPermissionActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { AgentVaultMemberType } from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultProductMemberOf } from "@app/hooks/api/agentVault/types";

import { useV4Adapter } from "../../../data/adapters";
import { useProjectPermission } from "../../permissions";
import { useProjectScope } from "../../project/scope";
import { failed, saved } from "../../toast";
import { RESTRICTED } from "../../ui";
import { AddGroupDialog } from "./groups-add-dialog";
import { ChangeRoleDialog, ProductRoleBadge, useMemberList } from "./shared";

type GroupMember = TAgentVaultProductMemberOf<AgentVaultMemberType.Group>;

export const AgentVaultGroupsTab = () => {
  const { projectId } = useProjectScope();
  const { permission } = useProjectPermission(projectId);
  const revoke = useV4Adapter("agentVault").useRevokeMembers(projectId);
  const list = useMemberList(projectId, AgentVaultMemberType.Group);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<GroupMember>();
  const [removing, setRemoving] = useState<GroupMember>();

  const canAdd = permission.can(ProjectPermissionActions.Create, ProjectPermissionSub.Groups);

  const columns: DataTableColumn<GroupMember>[] = [
    {
      id: "name",
      header: "Name",
      grow: true,
      render: (group) => <span title={group.name}>{group.name}</span>
    },
    {
      id: "role",
      header: "Product role",
      render: (group) => <ProductRoleBadge role={group.role} />
    }
  ];

  const remove = async () => {
    const group = removing;
    setRemoving(undefined);
    if (!group) return;
    try {
      await revoke.mutateAsync({ groupIds: [group.id] });
      saved(`${group.name} removed`);
    } catch (error) {
      failed("Failed to remove group", error);
    }
  };

  return (
    <Stack gap="toolbar">
      <FilterBar
        label="Group filters"
        editor="batched"
        fields={[]}
        value={[]}
        onChange={() => undefined}
        search={
          <Input
            icon="search"
            aria-label="Search groups..."
            placeholder="Search groups..."
            slashShortcut
            value={list.search}
            onChange={(event) => list.setSearch(event.target.value)}
          />
        }
        actions={
          <Button
            variant="accent"
            icon="plus"
            disabledReason={canAdd ? undefined : RESTRICTED}
            onClick={() => setAdding(true)}
          >
            Add group
          </Button>
        }
      />
      <DataTable
        label="Groups"
        rows={list.rows}
        columns={columns}
        rowActions={{
          renderMenu: (group) => (
            <>
              <DropdownMenuItem onSelect={() => setEditing(group)}>
                <Icon name="user" />
                Change role
              </DropdownMenuItem>
              <DropdownMenuItem variant="destructive" onSelect={() => setRemoving(group)}>
                <Icon icon={UserRoundXIcon} />
                Remove
              </DropdownMenuItem>
            </>
          )
        }}
        getRowId={(group) => group.id}
        rowLabel={(group) => group.name}
        loading={list.isPending}
        loadingRows={10}
        empty={
          (Boolean(list.error) && (
            <EmptyState ghost={false} size="sm" icon="alert" title="Couldn't load groups" />
          )) ||
          (list.searching ? (
            <NoResultsState onClear={() => list.setSearch("")} />
          ) : (
            <EmptyState size="sm" icon="user" title="No groups yet" />
          ))
        }
        pagination={list.pagination}
      />
      <AddGroupDialog projectId={projectId} open={adding} onOpenChange={setAdding} />
      <ChangeRoleDialog
        projectId={projectId}
        member={editing}
        onOpenChange={(open) => !open && setEditing(undefined)}
      />
      <AlertDialog
        open={Boolean(removing)}
        onOpenChange={(open) => !open && setRemoving(undefined)}
      >
        <AlertDialogContent tone="danger" confirmText="remove">
          <AlertDialogHeader>
            <AlertDialogTitle>{`Remove ${removing?.name ?? "group"}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              Everyone in the group loses access to this project, along with every access bundle,
              service, and skill granted to the group.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={remove}>
              Remove group
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Stack>
  );
};
