import { useMemo, useState } from "react";
import { FilterBar } from "@infisical/cipher/patterns/filter-bar";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Combobox } from "@infisical/cipher/ui/combobox";
import {
  DataTable,
  type DataTableColumn,
  type DataTableRowActions
} from "@infisical/cipher/ui/data-table";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { DropdownMenuItem, DropdownMenuSeparator } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Field } from "@infisical/cipher/ui/field";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Stack } from "@infisical/cipher/ui/layout";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { RowLink } from "@infisical/cipher/ui/row-link";
import { Tabs } from "@infisical/cipher/ui/tabs";
import { useQueryClient } from "@tanstack/react-query";

import {
  ProjectPermissionIdentityActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { UNIVERSAL_AUTH_DEFAULTS } from "@app/hooks/api/identities/constants";
import { SearchIdentitiesScope } from "@app/hooks/api/identities/types";
import { pamKeys, type TPamIdentityMember } from "@app/hooks/api/pam";
import { ProjectMembershipRole } from "@app/hooks/api/roles/types";

import { useV4Adapter } from "../../../data/adapters";
import { accessLinks } from "../../links";
import { useGo } from "../../navigation";
import { useProjectPermission } from "../../permissions";
import { useProjectScope } from "../../project/scope";
import { builtInProjectRoleName, formatDate } from "../../roles";
import { failed, saved, toast } from "../../toast";
import { Muted, RESTRICTED, usePagedList } from "../../ui";
import { ProductRemoveDialog, ProductRoleDialog, ProductRoleField } from "./product-dialogs";

type AddMode = "create" | "assign";

const isPamManaged = (member: TPamIdentityMember, projectId: string) =>
  member.identityProjectId === projectId;

const AddIdentityForm = ({
  existing,
  pending,
  setPending,
  onClose
}: {
  existing: readonly TPamIdentityMember[];
  pending: boolean;
  setPending: (pending: boolean) => void;
  onClose: () => void;
}) => {
  const go = useGo();
  const scope = useProjectScope();
  const { orgId, projectId } = scope;
  const access = useV4Adapter("access");
  const addMember = useV4Adapter("pam").useAddProductIdentityMember();
  const { data: orgIdentities } = access.useSearchOrgIdentities({
    orgId,
    offset: 0,
    limit: 100,
    scope: [SearchIdentitiesScope.OrganizationScope],
    search: {}
  });
  const createIdentity = access.useCreateProjectManagedIdentity();
  const addUniversalAuth = access.useAddIdentityUniversalAuth();

  const assignable = useMemo(() => {
    const taken = new Set(existing.map((member) => member.identityId));
    return (orgIdentities?.identities ?? []).filter((row) => !taken.has(row.identity.id));
  }, [orgIdentities, existing]);

  const [mode, setMode] = useState<AddMode>();
  const currentMode = mode ?? (assignable.length > 0 ? "assign" : "create");
  const [name, setName] = useState("");
  const [identityId, setIdentityId] = useState("");
  const [role, setRole] = useState<string>(ProjectMembershipRole.Member);
  const [errors, setErrors] = useState<{ name?: string; identity?: string }>({});

  const submit = async () => {
    if (currentMode === "create" && !name.trim()) {
      setErrors({ name: "Required" });
      return;
    }
    if (currentMode === "assign" && !identityId) {
      setErrors({ identity: "Required" });
      return;
    }
    setPending(true);
    try {
      if (currentMode === "assign") {
        await addMember.mutateAsync({ projectId, identityId, role });
        saved("Successfully added machine identity");
        onClose();
        return;
      }
      const created = await createIdentity.mutateAsync({
        projectId,
        name: name.trim(),
        hasDeleteProtection: true,
        roles: [{ role }]
      });
      try {
        await addUniversalAuth.mutateAsync({
          projectId,
          identityId: created.id,
          ...UNIVERSAL_AUTH_DEFAULTS
        });
        saved("Successfully created machine identity");
      } catch {
        toast({
          tone: "bad",
          title: "Machine identity created, but attaching Universal Auth failed",
          description: "Add an auth method from the identity page.",
          duration: Infinity
        });
      }
      onClose();
      go(accessLinks.projectIdentity(scope, created.id));
    } catch (error) {
      failed(
        currentMode === "assign"
          ? "Failed to add machine identity"
          : "Failed to create machine identity",
        error
      );
    } finally {
      setPending(false);
    }
  };

  return (
    <>
      <DialogBody>
        <form
          id="add-pam-identity"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <Stack gap={16}>
            <Stack gap={8}>
              <Tabs
                variant="segmented"
                label="Identity assignment mode"
                value={currentMode}
                onChange={(next) => {
                  setMode(next as AddMode);
                  setErrors({});
                  if (next === "create") setIdentityId("");
                  else setName("");
                }}
                tabs={[
                  { value: "create", label: "Create new" },
                  { value: "assign", label: "Assign existing" }
                ]}
              />
              <Muted>
                {currentMode === "assign"
                  ? "Reuse an organization machine identity across products."
                  : "Creates a machine identity that belongs to Privileged Access Management only."}
              </Muted>
            </Stack>
            {currentMode === "create" ? (
              <Field label="Name" error={errors.name}>
                <Input
                  placeholder="Machine 1"
                  autoComplete="off"
                  name="pam-identity-name"
                  value={name}
                  invalid={Boolean(errors.name)}
                  onChange={(event) => {
                    setName(event.target.value);
                    setErrors({});
                  }}
                />
              </Field>
            ) : (
              <Field label="Machine identity" error={errors.identity}>
                <Combobox
                  label="Machine identity"
                  placeholder="Select machine identity..."
                  emptyText="No machine identities available"
                  options={assignable.map((row) => ({
                    value: row.identity.id,
                    label: row.identity.name
                  }))}
                  value={identityId}
                  invalid={Boolean(errors.identity)}
                  onChange={(value) => {
                    setIdentityId(value);
                    setErrors({});
                  }}
                />
              </Field>
            )}
            <Field label="Product role">
              <ProductRoleField id="pam-add-identity-role" value={role} onChange={setRole} />
            </Field>
          </Stack>
        </form>
      </DialogBody>
      <DialogFooter>
        <Button
          variant="ghost"
          disabledReason={
            pending
              ? `Wait for the machine identity to be ${currentMode === "assign" ? "added" : "created"}`
              : undefined
          }
          onClick={onClose}
        >
          Cancel
        </Button>
        <Button variant="accent" type="submit" form="add-pam-identity" loading={pending}>
          {currentMode === "assign" ? "Add" : "Create"}
        </Button>
      </DialogFooter>
    </>
  );
};

const AddIdentityDialog = ({
  existing,
  open,
  onOpenChange
}: {
  existing: readonly TPamIdentityMember[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) => {
  const [pending, setPending] = useState(false);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent pending={pending}>
        <DialogHeader>
          <DialogTitle>Add machine identity</DialogTitle>
        </DialogHeader>
        {open && (
          <AddIdentityForm
            existing={existing}
            pending={pending}
            setPending={setPending}
            onClose={() => onOpenChange(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
};

export const PamIdentitiesTab = () => {
  const go = useGo();
  const scope = useProjectScope();
  const { projectId } = scope;
  const queryClient = useQueryClient();
  const pam = useV4Adapter("pam");
  const access = useV4Adapter("access");
  const { permission } = useProjectPermission(projectId);
  const identities = pam.useProductIdentities();
  const updateIdentity = pam.useUpdateProductIdentityMember();
  const removeIdentity = pam.useRemoveProductIdentityMember();
  const deleteIdentity = access.useDeleteProjectManagedIdentity();
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<TPamIdentityMember>();
  const [removing, setRemoving] = useState<TPamIdentityMember>();

  const canCreate = permission.can(
    ProjectPermissionIdentityActions.Create,
    ProjectPermissionSub.Identity
  );
  const canEdit = permission.can(
    ProjectPermissionIdentityActions.Edit,
    ProjectPermissionSub.Identity
  );
  const canDelete = permission.can(
    ProjectPermissionIdentityActions.Delete,
    ProjectPermissionSub.Identity
  );

  const rows = useMemo(() => identities.data ?? [], [identities.data]);
  const list = usePagedList({
    table: "pamIdentitiesTable",
    rows,
    initialSort: { columnId: "name", direction: "asc" },
    matches: (member, needle) => member.name.toLowerCase().includes(needle),
    compare: (a, b, column) =>
      column === "added"
        ? new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
        : a.name.toLowerCase().localeCompare(b.name.toLowerCase())
  });

  const columns: DataTableColumn<TPamIdentityMember>[] = [
    {
      id: "name",
      header: "Name",
      sortable: true,
      grow: true,
      render: (member) => (
        <RowLink
          link={go.link(
            member.identityId ? accessLinks.projectIdentity(scope, member.identityId) : undefined
          )}
        >
          {member.name}
        </RowLink>
      )
    },
    {
      id: "role",
      header: "Product role",
      render: (member) => <Badge tone="soft">{builtInProjectRoleName(member.role)}</Badge>
    },
    {
      id: "managed",
      header: "Managed by",
      render: (member) =>
        isPamManaged(member, projectId) ? (
          <Badge tone="soft">
            <Icon name="folder" />
            PAM
          </Badge>
        ) : (
          <Badge tone="outline">
            <Icon name="building" />
            Organization
          </Badge>
        )
    },
    {
      id: "added",
      header: "Added on",
      sortable: true,
      render: (member) => <span>{formatDate(member.createdAt)}</span>
    }
  ];

  const rowActions: DataTableRowActions<TPamIdentityMember> = {
    renderMenu: (member) => (
      <>
        <DropdownMenuItem
          disabledReason={canEdit ? undefined : RESTRICTED}
          onSelect={() => setEditing(member)}
        >
          <Icon name="pencil" />
          Edit product role
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          variant="destructive"
          disabledReason={canDelete ? undefined : RESTRICTED}
          onSelect={() => setRemoving(member)}
        >
          <Icon name="trash" />
          {isPamManaged(member, projectId)
            ? "Delete machine identity"
            : "Remove from Privileged Access Management"}
        </DropdownMenuItem>
      </>
    )
  };

  const managedRemoval = removing ? isPamManaged(removing, projectId) : false;

  const remove = async () => {
    const member = removing;
    setRemoving(undefined);
    if (!member?.identityId) return;
    try {
      if (isPamManaged(member, projectId)) {
        await deleteIdentity.mutateAsync({ projectId, identityId: member.identityId });
        queryClient.invalidateQueries({ queryKey: pamKeys.productIdentities() });
        saved("Identity deleted");
      } else {
        await removeIdentity.mutateAsync({ projectId, identityId: member.identityId });
        saved("Identity removed");
      }
    } catch (error) {
      failed(managedRemoval ? "Failed to delete identity" : "Failed to remove identity", error);
    }
  };

  return (
    <Stack gap="toolbar">
      <FilterBar
        label="Machine identity filters"
        editor="batched"
        fields={[]}
        value={[]}
        onChange={() => undefined}
        search={
          <Input
            icon="search"
            aria-label="Search machine identities..."
            placeholder="Search machine identities..."
            slashShortcut
            value={list.search}
            onChange={(event) => list.setSearch(event.target.value)}
          />
        }
        actions={
          <Button
            variant="accent"
            icon="plus"
            disabledReason={canCreate ? undefined : RESTRICTED}
            onClick={() => setAdding(true)}
          >
            Add machine identity
          </Button>
        }
      />
      <DataTable
        label="Machine identities"
        rows={list.pageRows}
        columns={columns}
        rowActions={rowActions}
        getRowId={(member) => member.membershipId}
        rowLabel={(member) => member.name}
        loading={identities.isPending}
        loadingRows={10}
        sort={list.sort}
        onSortChange={list.setSort}
        empty={
          (Boolean(identities.error) && (
            <EmptyState ghost={false} size="sm" icon="alert" title="Couldn't load identities" />
          )) ||
          (list.search.trim() ? (
            <NoResultsState onClear={() => list.setSearch("")} />
          ) : (
            <EmptyState size="sm" icon="machine" title="No machine identities found" />
          ))
        }
        pagination={identities.isPending ? undefined : list.pagination}
      />
      <AddIdentityDialog existing={rows} open={adding} onOpenChange={setAdding} />
      <ProductRoleDialog
        key={editing?.membershipId}
        open={Boolean(editing)}
        onOpenChange={(next) => !next && setEditing(undefined)}
        name={editing?.name ?? ""}
        currentRole={editing?.role ?? ProjectMembershipRole.Member}
        onSave={(role) =>
          updateIdentity.mutateAsync({ projectId, identityId: editing?.identityId ?? "", role })
        }
        successMessage="Identity role updated"
        failureMessage="Failed to update identity role"
      />
      <ProductRemoveDialog
        open={Boolean(removing)}
        onOpenChange={(next) => !next && setRemoving(undefined)}
        title={
          managedRemoval
            ? `Delete ${removing?.name ?? "this machine identity"}?`
            : `Remove ${removing?.name ?? "this machine identity"} from Privileged Access Management?`
        }
        description={
          managedRemoval
            ? "Privileged Access Management manages this machine identity, so it is deleted permanently and cannot be recovered."
            : "It loses its Privileged Access Management access but stays available in your organization."
        }
        confirmText={managedRemoval ? "delete" : "remove"}
        actionLabel={
          managedRemoval ? "Delete machine identity" : "Remove from Privileged Access Management"
        }
        onConfirm={remove}
      />
    </Stack>
  );
};
