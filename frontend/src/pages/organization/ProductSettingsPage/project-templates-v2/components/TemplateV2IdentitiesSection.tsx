import { useMemo, useState } from "react";
import { InfoIcon, Plus } from "lucide-react";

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
  FieldLabel,
  Input,
  Tabs,
  TabsList,
  TabsTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import { useOrganization } from "@app/context";
import {
  newDraftKey,
  TProjectTemplateV2Draft,
  TSectionUpdate
} from "@app/helpers/projectTemplateV2";
import { useDebounce, useDiscardChangesGuard } from "@app/hooks";
import { useSearchOrgIdentityMemberships } from "@app/hooks/api";

import {
  TemplateV2AssigneeTable,
  TTemplateV2AssigneeRow,
  TTemplateV2RoleOption,
  useAssigneeRowHandlers
} from "./TemplateV2AssigneeTable";
import { TemplateV2SectionCard } from "./TemplateV2SectionCard";

type Section = TProjectTemplateV2Draft["identities"];

enum AddMode {
  CreateNew = "create",
  AssignExisting = "assign"
}

type AddDialogProps = {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  section: Section;
  roleOptions: TTemplateV2RoleOption[];
  onAdd: (identity: { identityId?: string; name: string }, roles: string[]) => void;
};

const AddIdentityDialog = ({
  isOpen,
  onOpenChange,
  section,
  roleOptions,
  onAdd
}: AddDialogProps) => {
  const { currentOrg } = useOrganization();
  const [mode, setMode] = useState(AddMode.CreateNew);
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<{ id: string; name: string } | null>(null);
  const [roles, setRoles] = useState<TTemplateV2RoleOption[]>([]);
  const [search, setSearch] = useState("");
  const [debouncedSearch] = useDebounce(search, 300);

  const { data, isPending } = useSearchOrgIdentityMemberships(
    {
      orgId: currentOrg.id,
      limit: 100,
      search: debouncedSearch ? { name: { $contains: debouncedSearch } } : {}
    },
    { enabled: isOpen && mode === AddMode.AssignExisting }
  );

  const options = useMemo(() => {
    const added = new Set(section.items.map(({ identityId }) => identityId));
    return (data?.identities ?? [])
      .map(({ identity }) => ({ id: identity.id, name: identity.name }))
      .filter(({ id }) => !added.has(id));
  }, [data, section.items]);

  const trimmedName = name.trim();
  const nameTaken = section.items.some(
    (item) => !item.identityId && item.name.toLowerCase() === trimmedName.toLowerCase()
  );

  const close = (open: boolean) => {
    if (!open) {
      setName("");
      setPicked(null);
      setRoles([]);
      setSearch("");
    }
    onOpenChange(open);
  };
  const { confirmDiscard, isDiscardDialogOpen, requestDiscard, setIsDiscardDialogOpen } =
    useDiscardChangesGuard({
      isDirty: Boolean(trimmedName || picked || roles.length),
      onDiscard: () => close(false)
    });

  const isCreate = mode === AddMode.CreateNew;
  const canSubmit = roles.length > 0 && (isCreate ? Boolean(trimmedName) && !nameTaken : picked);

  return (
    <>
      <Dialog open={isOpen} onOpenChange={(open) => (open ? close(true) : requestDiscard())}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>Add Machine Identity to Template</DialogTitle>
            <DialogDescription>
              Create a new machine identity or assign an existing one
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-4">
            <div className="flex items-center justify-center gap-x-2">
              <Tabs
                value={mode}
                onValueChange={(value) => setMode(value as AddMode)}
                className="w-3/4"
              >
                <TabsList variant="filled" className="w-full">
                  <TabsTrigger value={AddMode.CreateNew}>Create New</TabsTrigger>
                  <TabsTrigger value={AddMode.AssignExisting}>Assign Existing</TabsTrigger>
                </TabsList>
              </Tabs>
              <Tooltip>
                <TooltipTrigger asChild>
                  <InfoIcon size={16} className="text-muted" />
                </TooltipTrigger>
                <TooltipContent className="max-w-sm">
                  Create New adds a project-managed identity to every linked project. Assign
                  Existing gives an organization identity access to them.
                </TooltipContent>
              </Tooltip>
            </div>
            {isCreate ? (
              <Field>
                <FieldLabel>Name</FieldLabel>
                <Input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Machine identity name..."
                  autoComplete="off"
                />
                {nameTaken && (
                  <span className="text-xs text-danger">
                    This template already creates an identity with that name.
                  </span>
                )}
              </Field>
            ) : (
              <Field>
                <FieldLabel>Machine Identity</FieldLabel>
                <Combobox
                  value={picked}
                  isClearable={false}
                  onValueChange={setPicked}
                  isLoading={isPending}
                  placeholder="Select machine identity..."
                  searchAriaLabel="Search machine identities"
                  options={options}
                  getOptionValue={(option) => option.id}
                  getOptionLabel={(option) => option.name}
                  onSearchChange={setSearch}
                />
              </Field>
            )}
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
              isDisabled={!canSubmit}
              onClick={() => {
                onAdd(
                  isCreate
                    ? { name: trimmedName }
                    : { identityId: picked?.id, name: picked?.name ?? "" },
                  roles.map(({ slug }) => slug)
                );
                close(false);
              }}
            >
              {isCreate ? "Add to Template" : "Assign to Template"}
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

type Props = {
  section: Section;
  onChange: (update: TSectionUpdate<"identities">) => void;
  roleOptions: TTemplateV2RoleOption[];
  isEditable: boolean;
};

export const TemplateV2IdentitiesSection = ({
  section,
  onChange,
  roleOptions,
  isEditable
}: Props) => {
  const [isAddOpen, setIsAddOpen] = useState(false);

  const rowHandlers = useAssigneeRowHandlers(onChange);
  const rows: TTemplateV2AssigneeRow[] = useMemo(
    () =>
      section.items.map((identity) => ({
        key: identity.key,
        label: identity.missing ? "Unknown identity" : identity.name,
        managedBy: identity.identityId ? ("org" as const) : ("project" as const),
        roles: identity.roles,
        missing: identity.missing,
        missingLabel: "Deleted"
      })),
    [section.items]
  );

  return (
    <>
      <TemplateV2SectionCard
        title="Machine Identities"
        count={section.items.length}
        emptyText="No machine identities. Identities you add here get access to every linked project."
        action={
          isEditable && (
            <Button variant="project" onClick={() => setIsAddOpen(true)}>
              <Plus className="size-4" />
              Add Machine Identity
            </Button>
          )
        }
      >
        <TemplateV2AssigneeTable
          nameHeader="Machine Identity"
          rows={rows}
          roleOptions={roleOptions}
          isEditable={isEditable}
          onRolesChange={rowHandlers.onRolesChange}
          onRemove={rowHandlers.onRemove}
        />
      </TemplateV2SectionCard>
      <AddIdentityDialog
        isOpen={isAddOpen}
        onOpenChange={setIsAddOpen}
        section={section}
        roleOptions={roleOptions}
        onAdd={(identity, roles) =>
          onChange({
            ...section,
            items: [...section.items, { key: newDraftKey(), ...identity, roles, missing: false }]
          })
        }
      />
    </>
  );
};
