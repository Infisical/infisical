import { useMemo, useState } from "react";
import { Plus } from "lucide-react";

import {
  Button,
  Combobox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DiscardChangesAlertDialog,
  Field,
  FieldLabel
} from "@app/components/v3";
import { useOrganization } from "@app/context";
import {
  newDraftKey,
  TProjectTemplateV2Draft,
  TSectionUpdate
} from "@app/helpers/projectTemplateV2";
import { useDiscardChangesGuard } from "@app/hooks";
import { useGetOrganizationGroups } from "@app/hooks/api";
import { useGetOrgUsers } from "@app/hooks/api/users";

import {
  TemplateV2AssigneeTable,
  TTemplateV2AssigneeRow,
  TTemplateV2RoleOption,
  useAssigneeRowHandlers
} from "./TemplateV2AssigneeTable";
import { TemplateV2SectionCard } from "./TemplateV2SectionCard";

type PickOption = { value: string; label: string };

type AddDialogProps = {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  title: string;
  noun: string;
  options: PickOption[];
  roleOptions: TTemplateV2RoleOption[];
  submitLabel: string;
  onAdd: (picks: PickOption[], roles: string[]) => void;
};

const AddAssigneesDialog = ({
  isOpen,
  onOpenChange,
  title,
  noun,
  options,
  roleOptions,
  submitLabel,
  onAdd
}: AddDialogProps) => {
  const [picks, setPicks] = useState<PickOption[]>([]);
  const [roles, setRoles] = useState<TTemplateV2RoleOption[]>([]);

  const close = (open: boolean) => {
    if (!open) {
      setPicks([]);
      setRoles([]);
    }
    onOpenChange(open);
  };
  const { confirmDiscard, isDiscardDialogOpen, requestDiscard, setIsDiscardDialogOpen } =
    useDiscardChangesGuard({
      isDirty: picks.length > 0 || roles.length > 0,
      onDiscard: () => close(false)
    });

  return (
    <>
      <Dialog open={isOpen} onOpenChange={(open) => (open ? close(true) : requestDiscard())}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>
              Select {noun} and roles to add to this project template
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-4">
            <Field>
              <FieldLabel>Select {noun}</FieldLabel>
              <Combobox
                multiple
                options={options}
                value={picks}
                onValueChange={setPicks}
                getOptionValue={(option) => option.value}
                getOptionKeywords={(option) => [option.value]}
                getOptionLabel={(option) => option.label}
                placeholder={`Select one or more ${noun}...`}
                searchAriaLabel={`Search ${noun}`}
                emptyMessage={() =>
                  options.length === 0 ? `Every one is already in this template` : "No matches"
                }
              />
            </Field>
            <Field>
              <FieldLabel>Select roles</FieldLabel>
              <Combobox
                multiple
                options={roleOptions}
                value={roles}
                onValueChange={setRoles}
                getOptionValue={(option) => option.slug}
                getOptionKeywords={(option) => [option.slug]}
                getOptionLabel={(option) => option.name}
                placeholder="Select roles..."
                searchAriaLabel="Search roles"
              />
            </Field>
          </div>
          <DialogFooter className="mt-4">
            <Button variant="ghost" onClick={() => close(false)}>
              Cancel
            </Button>
            <Button
              variant="project"
              isDisabled={picks.length === 0 || roles.length === 0}
              onClick={() => {
                onAdd(
                  picks,
                  roles.map(({ slug }) => slug)
                );
                close(false);
              }}
            >
              {submitLabel}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <DiscardChangesAlertDialog
        open={isDiscardDialogOpen}
        onOpenChange={setIsDiscardDialogOpen}
        onDiscard={confirmDiscard}
        title="Discard Changes?"
        description="Your selections will be lost."
      />
    </>
  );
};

type SectionProps<K extends "users" | "groups"> = {
  section: TProjectTemplateV2Draft[K];
  onChange: (update: TSectionUpdate<K>) => void;
  roleOptions: TTemplateV2RoleOption[];
  isEditable: boolean;
};

export const TemplateV2UsersSection = ({
  section,
  onChange,
  roleOptions,
  isEditable
}: SectionProps<"users">) => {
  const { currentOrg } = useOrganization();
  const { data: orgUsers = [] } = useGetOrgUsers(currentOrg.id);
  const [isAddOpen, setIsAddOpen] = useState(false);

  const options = useMemo(() => {
    const added = new Set(section.items.map(({ username }) => username.toLowerCase()));
    return orgUsers
      .filter(({ user }) => user.username && !added.has(user.username.toLowerCase()))
      .map(({ user }) => ({
        value: user.username,
        label:
          user.firstName && user.lastName
            ? `${user.firstName} ${user.lastName} (${user.username})`
            : user.email || user.username
      }));
  }, [orgUsers, section.items]);

  const rowHandlers = useAssigneeRowHandlers(onChange);
  const rows: TTemplateV2AssigneeRow[] = useMemo(
    () =>
      section.items.map((user) => ({
        key: user.key,
        label: user.missing ? "Unknown user" : user.username,
        roles: user.roles,
        missing: user.missing,
        missingLabel: "Left the organization"
      })),
    [section.items]
  );

  return (
    <>
      <TemplateV2SectionCard
        title="Users"
        count={section.items.length}
        emptyText="No users. Users you add here join every linked project."
        action={
          isEditable && (
            <Button variant="project" onClick={() => setIsAddOpen(true)}>
              <Plus className="size-4" />
              Add Users
            </Button>
          )
        }
      >
        <TemplateV2AssigneeTable
          nameHeader="User"
          rows={rows}
          roleOptions={roleOptions}
          isEditable={isEditable}
          onRolesChange={rowHandlers.onRolesChange}
          onRemove={rowHandlers.onRemove}
        />
      </TemplateV2SectionCard>
      <AddAssigneesDialog
        isOpen={isAddOpen}
        onOpenChange={setIsAddOpen}
        title="Add Users to Template"
        noun="users"
        options={options}
        roleOptions={roleOptions}
        submitLabel="Add Users"
        onAdd={(picks, roles) =>
          onChange({
            ...section,
            items: [
              ...section.items,
              ...picks.map(({ value }) => ({
                key: newDraftKey(),
                username: value,
                roles,
                missing: false
              }))
            ]
          })
        }
      />
    </>
  );
};

export const TemplateV2GroupsSection = ({
  section,
  onChange,
  roleOptions,
  isEditable
}: SectionProps<"groups">) => {
  const { currentOrg } = useOrganization();
  const { data: orgGroups = [] } = useGetOrganizationGroups(currentOrg.id);
  const [isAddOpen, setIsAddOpen] = useState(false);

  const options = useMemo(() => {
    const added = new Set(section.items.map(({ slug }) => slug));
    return orgGroups
      .filter(({ slug }) => !added.has(slug))
      .map(({ slug, name }) => ({ value: slug, label: name }));
  }, [orgGroups, section.items]);

  const rowHandlers = useAssigneeRowHandlers(onChange);
  const rows: TTemplateV2AssigneeRow[] = useMemo(
    () =>
      section.items.map((group) => ({
        key: group.key,
        label: group.missing ? "Unknown group" : group.name,
        roles: group.roles,
        missing: group.missing,
        missingLabel: "Deleted"
      })),
    [section.items]
  );

  return (
    <>
      <TemplateV2SectionCard
        title="Groups"
        count={section.items.length}
        emptyText="No groups. Groups you add here join every linked project."
        action={
          isEditable && (
            <Button variant="project" onClick={() => setIsAddOpen(true)}>
              <Plus className="size-4" />
              Add Groups
            </Button>
          )
        }
      >
        <TemplateV2AssigneeTable
          nameHeader="Group"
          rows={rows}
          roleOptions={roleOptions}
          isEditable={isEditable}
          onRolesChange={rowHandlers.onRolesChange}
          onRemove={rowHandlers.onRemove}
        />
      </TemplateV2SectionCard>
      <AddAssigneesDialog
        isOpen={isAddOpen}
        onOpenChange={setIsAddOpen}
        title="Add Groups to Template"
        noun="groups"
        options={options}
        roleOptions={roleOptions}
        submitLabel="Add Groups"
        onAdd={(picks, roles) =>
          onChange({
            ...section,
            items: [
              ...section.items,
              ...picks.map(({ value, label }) => ({
                key: newDraftKey(),
                slug: value,
                name: label,
                roles,
                missing: false
              }))
            ]
          })
        }
      />
    </>
  );
};
