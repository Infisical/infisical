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
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import {
  DataTable,
  type DataTableColumn,
  type DataTableRowActions
} from "@infisical/cipher/ui/data-table";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { DropdownMenuItem } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { RowLink } from "@infisical/cipher/ui/row-link";

import { ProjectPermissionIdentityActions } from "@app/context/ProjectPermissionContext/types";
import { ProjectType } from "@app/hooks/api/projects/types";
import type { TProjectRole } from "@app/hooks/api/roles/types";
import { TemporaryPermissionMode } from "@app/hooks/api/shared/types";

import { ManagedResourceType, useTemplateManaged } from "../../components/template-managed";
import { useV4Adapter } from "../../data/adapters";
import { accessLinks } from "../links";
import { useGo } from "../navigation";
import { useProjectPermission } from "../permissions";
import { useProjectPlanGates } from "../plan-gate";
import { grantLabel, grantSlug } from "../roles";
import { failed, saved } from "../toast";
import { RESTRICTED } from "../ui";
import { identitySubject, type ProjectIdentityMembership } from "./identity-common";
import { useIdentityRoleAccess } from "./member-access";
import { accessLabel, linksIdentityRoles } from "./product";
import { AddRoleSheet, RoleGrantRow } from "./role-grant";
import { useProjectScope } from "./scope";
import { draftOf, DurationBadge, type GrantDraft, permanent, toRolesDto } from "./temporary-access";

type ProjectRoleOption = Pick<TProjectRole, "slug" | "name">;

const EDIT_ROLES_REASON = "You don't have permission to edit this identity's roles";
const ALL_ASSIGNED = "This machine identity already has every project role";

type Grant = ProjectIdentityMembership["roles"][number];

const useSetRoles = (projectId: string, identityId: string) => {
  const { projectType } = useProjectScope();
  const update = useV4Adapter("access").useUpdateProjectIdentityRoles();
  return (roles: readonly GrantDraft[]) =>
    update.mutateAsync({
      projectId,
      projectType,
      identityId,
      roles: toRolesDto(roles).map((role) =>
        role.isTemporary ? { ...role, temporaryMode: TemporaryPermissionMode.Relative } : role
      )
    });
};

const EditRoleDialog = ({
  projectId,
  membership,
  roles,
  canEdit,
  grant,
  blocked,
  onOpenChange
}: {
  projectId: string;
  membership: ProjectIdentityMembership;
  roles: readonly ProjectRoleOption[];
  canEdit: boolean;
  grant?: Grant;
  blocked: (role: string) => boolean;
  onOpenChange: (open: boolean) => void;
}) => {
  const setRoles = useSetRoles(projectId, membership.identity.id);
  const [draft, setDraft] = useState(() => (grant ? draftOf(grant) : permanent("")));
  const [pending, setPending] = useState(false);
  const dirty = Boolean(grant) && JSON.stringify(draft) !== JSON.stringify(grant && draftOf(grant));
  return (
    <Dialog open={Boolean(grant)} onOpenChange={onOpenChange}>
      <DialogContent pending={pending}>
        <DialogHeader>
          <DialogTitle>Edit role</DialogTitle>
        </DialogHeader>
        <RoleGrantRow grant={draft} options={roles} onChange={setDraft} />
        <DialogFooter>
          <Button
            variant="accent"
            loading={pending}
            disabledReason={
              (!canEdit && EDIT_ROLES_REASON) || (dirty ? undefined : "No changes to save")
            }
            onClick={async () => {
              const drafts = membership.roles.map((role) =>
                role.id === grant?.id ? draft : draftOf(role)
              );
              if (blocked(draft.role)) return;
              setPending(true);
              try {
                await setRoles(drafts);
                saved("Successfully updated role");
                onOpenChange(false);
              } catch (error) {
                failed("Failed to update role", error);
              } finally {
                setPending(false);
              }
            }}
          >
            Save role
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

export const IdentityRoleDetailsSection = ({
  projectId,
  membership
}: {
  projectId: string;
  membership: ProjectIdentityMembership;
}) => {
  const go = useGo();
  const scope = useProjectScope();
  const { permission } = useProjectPermission(projectId);
  const { assignable, optionsFor, targetAllowed } = useIdentityRoleAccess(
    projectId,
    membership.identity.id
  );
  const gates = useProjectPlanGates();
  const blocked = (drafts: readonly GrantDraft[]) =>
    gates.customRolesBlocked(
      drafts.map((draft) => draft.role),
      "project.identity-role-modify"
    );
  const setRoles = useSetRoles(projectId, membership.identity.id);
  const [adding, setAdding] = useState<number>();
  const [modifying, setModifying] = useState<Grant>();
  const [removing, setRemoving] = useState<Grant>();
  const [removePending, setRemovePending] = useState(false);
  const canEdit =
    targetAllowed &&
    permission.can(ProjectPermissionIdentityActions.Edit, identitySubject(membership.identity.id));
  const projectTemplate = useTemplateManaged(projectId, ManagedResourceType.Membership);
  const lockReason =
    projectTemplate.isManagedMembership(membership.id) ||
    projectTemplate.isManagedIdentity(membership.identity.id)
      ? projectTemplate.reason
      : undefined;
  const addable = assignable.filter(
    (role) => !membership.roles.some((grant) => grantSlug(grant) === role.slug)
  );
  let addReason: string | undefined;
  if (lockReason) addReason = lockReason;
  else if (!canEdit) addReason = EDIT_ROLES_REASON;
  else if (!addable.length) addReason = ALL_ASSIGNED;
  const addButton = (
    <Button
      variant="accent"
      icon="plus"
      disabledReason={addReason}
      onClick={() => setAdding(Date.now())}
    >
      Add role
    </Button>
  );
  const columns: DataTableColumn<Grant>[] = [
    {
      id: "role",
      header: "Role",
      grow: true,
      render: (grant) => (
        <RowLink
          link={go.link(
            linksIdentityRoles(scope.projectType)
              ? accessLinks.projectRole(scope, grantSlug(grant))
              : undefined
          )}
        >
          {grantLabel(grant)}
        </RowLink>
      )
    },
    {
      id: "duration",
      header: "Duration",
      grow: true,
      render: (grant) => <DurationBadge grant={draftOf(grant)} />
    }
  ];

  const rowActions: DataTableRowActions<Grant> = {
    inline: [
      {
        label: "Modify role",
        icon: "settings",
        disabledReason: () => lockReason ?? (canEdit ? undefined : RESTRICTED),
        onSelect: setModifying
      }
    ],
    renderMenu: (grant) => {
      let removeReason: string | undefined;
      if (lockReason) removeReason = lockReason;
      else if (!canEdit) removeReason = RESTRICTED;
      else if (membership.roles.length <= 1)
        removeReason = "A machine identity needs at least one role";
      return (
        <DropdownMenuItem
          variant="destructive"
          disabledReason={removeReason}
          onSelect={() => setRemoving(grant)}
        >
          <Icon name="trash" />
          Remove role
        </DropdownMenuItem>
      );
    }
  };

  const hasRoles = membership.roles.length > 0;
  const rolesEditable = scope.projectType !== ProjectType.PAM;
  return (
    <>
      <Card
        variant="framed"
        title={accessLabel(scope.projectType, "roles")}
        action={rolesEditable ? addButton : undefined}
      >
        {hasRoles ? (
          <DataTable
            label="Project roles"
            rows={membership.roles}
            columns={columns}
            rowActions={rolesEditable ? rowActions : undefined}
            getRowId={(grant) => grant.id}
            rowLabel={grantLabel}
          />
        ) : (
          <EmptyState
            size="sm"
            icon="id-badge"
            title="This machine identity doesn't have any roles"
          />
        )}
      </Card>
      <AddRoleSheet
        key={adding}
        open={adding !== undefined}
        options={addable}
        onOpenChange={(open) => !open && setAdding(undefined)}
        onAdd={async (grant) => {
          const drafts = [...membership.roles.map(draftOf), grant];
          if (blocked(drafts)) return false;
          try {
            await setRoles(drafts);
            saved("Successfully added role");
            return true;
          } catch (error) {
            failed("Failed to add role", error);
            return false;
          }
        }}
      />
      <EditRoleDialog
        key={modifying?.id}
        projectId={projectId}
        membership={membership}
        roles={modifying ? optionsFor(grantSlug(modifying)) : assignable}
        canEdit={canEdit}
        grant={modifying}
        blocked={(role) => gates.customRolesBlocked([role], "project.identity-single-role-modify")}
        onOpenChange={(open) => !open && setModifying(undefined)}
      />
      <AlertDialog
        open={Boolean(removing)}
        onOpenChange={(open) => !open && setRemoving(undefined)}
      >
        <AlertDialogContent tone="danger" confirmText="remove" pending={removePending}>
          <AlertDialogHeader>
            <AlertDialogTitle>{`Remove role ${removing ? grantLabel(removing) : ""}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              The machine identity will lose the permissions granted by this role.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={async (event) => {
                event.preventDefault();
                setRemovePending(true);
                try {
                  await setRoles(
                    membership.roles.filter((role) => role.id !== removing?.id).map(draftOf)
                  );
                  saved("Successfully removed role");
                  setRemoving(undefined);
                } catch (error) {
                  failed("Failed to remove role", error);
                } finally {
                  setRemovePending(false);
                }
              }}
            >
              Remove role
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {gates.upgradeGate}
    </>
  );
};
