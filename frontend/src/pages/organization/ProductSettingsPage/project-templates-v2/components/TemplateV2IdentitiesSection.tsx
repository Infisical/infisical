import { useMemo, useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { InfoIcon, Plus } from "lucide-react";
import { z } from "zod";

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
  FieldError,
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

// New identities are named, so two of them can't share a name in one template; existing ones are picked.
const identityFormSchema = (createdNames: Set<string>) =>
  z
    .object({
      mode: z.nativeEnum(AddMode),
      name: z.string(),
      identity: z.object({ id: z.string(), name: z.string() }).nullable(),
      roles: z
        .object({ slug: z.string(), name: z.string() })
        .array()
        .min(1, "Select one or more roles")
    })
    .superRefine(({ mode, name, identity }, ctx) => {
      if (mode === AddMode.AssignExisting) {
        if (!identity)
          ctx.addIssue({
            code: "custom",
            path: ["identity"],
            message: "Select a machine identity"
          });
        return;
      }
      const trimmed = name.trim();
      if (!trimmed) ctx.addIssue({ code: "custom", path: ["name"], message: "Name is required" });
      else if (createdNames.has(trimmed.toLowerCase()))
        ctx.addIssue({
          code: "custom",
          path: ["name"],
          message: "This template already creates an identity with that name."
        });
    });

type TIdentityForm = z.infer<ReturnType<typeof identityFormSchema>>;

const AddIdentityDialog = ({
  isOpen,
  onOpenChange,
  section,
  roleOptions,
  onAdd
}: AddDialogProps) => {
  const { currentOrg } = useOrganization();
  const [search, setSearch] = useState("");
  const [debouncedSearch] = useDebounce(search, 300);

  const createdNames = useMemo(
    () =>
      new Set(section.items.flatMap((item) => (item.identityId ? [] : [item.name.toLowerCase()]))),
    [section.items]
  );
  const {
    control,
    handleSubmit,
    reset,
    watch,
    setValue,
    clearErrors,
    formState: { isDirty }
  } = useForm<TIdentityForm>({
    resolver: zodResolver(identityFormSchema(createdNames)),
    // Validates the name as it's typed, so a duplicate shows before submitting.
    mode: "onChange",
    defaultValues: { mode: AddMode.CreateNew, name: "", identity: null, roles: [] }
  });
  const mode = watch("mode");
  const isCreate = mode === AddMode.CreateNew;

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

  const close = (open: boolean) => {
    if (!open) {
      reset();
      setSearch("");
    }
    onOpenChange(open);
  };
  const { confirmDiscard, isDiscardDialogOpen, requestDiscard, setIsDiscardDialogOpen } =
    useDiscardChangesGuard({ isDirty, onDiscard: () => close(false) });

  const onSubmit = ({ name, identity, roles }: TIdentityForm) => {
    onAdd(
      isCreate ? { name: name.trim() } : { identityId: identity?.id, name: identity?.name ?? "" },
      roles.map(({ slug }) => slug)
    );
    close(false);
  };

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
          <form onSubmit={handleSubmit(onSubmit)}>
            <div className="flex flex-col gap-4">
              <div className="flex items-center justify-center gap-x-2">
                <Tabs
                  value={mode}
                  onValueChange={(value) => {
                    setValue("mode", value as AddMode);
                    clearErrors(["name", "identity"]);
                  }}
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
                <Controller
                  control={control}
                  name="name"
                  render={({ field, fieldState: { error } }) => (
                    <Field>
                      <FieldLabel>Name</FieldLabel>
                      <Input {...field} placeholder="Machine identity name..." autoComplete="off" />
                      {error?.message && <FieldError>{error.message}</FieldError>}
                    </Field>
                  )}
                />
              ) : (
                <Controller
                  control={control}
                  name="identity"
                  render={({ field, fieldState: { error } }) => (
                    <Field>
                      <FieldLabel>Machine Identity</FieldLabel>
                      <Combobox
                        value={field.value}
                        isClearable={false}
                        onValueChange={field.onChange}
                        isLoading={isPending}
                        placeholder="Select machine identity..."
                        searchAriaLabel="Search machine identities"
                        options={options}
                        getOptionValue={(option) => option.id}
                        getOptionLabel={(option) => option.name}
                        onSearchChange={setSearch}
                      />
                      {error?.message && <FieldError>{error.message}</FieldError>}
                    </Field>
                  )}
                />
              )}
              <Controller
                control={control}
                name="roles"
                render={({ field, fieldState: { error } }) => (
                  <Field>
                    <FieldLabel>Select roles</FieldLabel>
                    <Combobox
                      multiple
                      options={roleOptions}
                      value={field.value}
                      onValueChange={field.onChange}
                      getOptionValue={(option) => option.slug}
                      getOptionKeywords={(option) => [option.slug]}
                      getOptionLabel={(option) => option.name}
                      placeholder="Select roles..."
                      searchAriaLabel="Search roles"
                    />
                    {error?.message && <FieldError>{error.message}</FieldError>}
                  </Field>
                )}
              />
            </div>
            <DialogFooter className="mt-4">
              <Button type="button" variant="ghost" onClick={() => close(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="project">
                {isCreate ? "Add to Template" : "Assign to Template"}
              </Button>
            </DialogFooter>
          </form>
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
  // Set when the actor may edit but the plan doesn't include project templates: the add button opens the upgrade prompt.
  onUpgrade?: () => void;
};

export const TemplateV2IdentitiesSection = ({
  section,
  onChange,
  roleOptions,
  isEditable,
  onUpgrade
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
          (isEditable || onUpgrade) && (
            <Button variant="project" onClick={onUpgrade ?? (() => setIsAddOpen(true))}>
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
