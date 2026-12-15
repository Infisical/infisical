import { useState } from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Stack } from "@infisical/cipher/ui/layout";
import { MultiStep } from "@infisical/cipher/ui/multi-step";
import slugify from "@sindresorhus/slugify";

import type { TProjectRole } from "@app/hooks/api/roles/types";
import { slugSchema } from "@app/lib/schemas";
import { sanitizeDuplicateRolePermissions } from "@app/pages/project/RoleDetailsBySlugPage/components/DuplicateProjectRoleModal.utils";

import { useV4Adapter } from "../../data/adapters";
import { accessLinks } from "../links";
import { useGo } from "../navigation";
import { readableFailure, saved } from "../toast";
import { accessLabel } from "./product";
import { useProjectScope } from "./scope";

export type RoleSheetMode =
  | { kind: "create" }
  | { kind: "duplicate"; source: Pick<TProjectRole, "id" | "name" | "slug"> };

const toSlug = (value: string) => slugify(value, { lowercase: true });

export const RoleListRoleSheet = ({
  projectId,
  roles,
  open,
  mode,
  onOpenChange
}: {
  projectId: string;
  roles: readonly Pick<TProjectRole, "slug">[];
  open: boolean;
  mode: RoleSheetMode;
  onOpenChange: (open: boolean) => void;
}) => {
  const scope = useProjectScope();
  const go = useGo();
  const access = useV4Adapter("access");
  const createRole = access.useCreateProjectRole();
  const duplicate = mode.kind === "duplicate";
  const { data: source } = access.useProjectRole(
    projectId,
    mode.kind === "duplicate" ? mode.source.slug : "",
    scope.projectType
  );
  const initialName = mode.kind === "duplicate" ? `${mode.source.name} Duplicate` : "";
  const [name, setName] = useState(initialName);
  const [slug, setSlug] = useState(() => toSlug(initialName));
  const [slugDirty, setSlugDirty] = useState(false);
  const [description, setDescription] = useState("");
  const [completed, setCompleted] = useState(false);
  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty: !completed && (name !== initialName || slugDirty || Boolean(description)),
    onDiscard: () => onOpenChange(false)
  });
  const roleLabel = accessLabel(scope.projectType, "role");
  const submitLabel = duplicate ? "Duplicate role" : "Create role";

  return (
    <>
      <MultiStep
        variant="sheet"
        open={open}
        title={submitLabel}
        description={
          mode.kind === "duplicate"
            ? `Copies the permissions of ${mode.source.name}.`
            : "You set its permissions after it's created."
        }
        completeLabel={submitLabel}
        onOpenChange={(next) => !next && requestDiscard()}
        onComplete={async () => {
          const parsed = slugSchema({ min: 1 }).parse(slug);
          const role = await createRole
            .mutateAsync({
              projectId,
              projectType: scope.projectType,
              name,
              slug: parsed,
              description,
              permissions: source ? sanitizeDuplicateRolePermissions(source.permissions) : []
            })
            .catch(
              readableFailure(
                `Couldn't ${duplicate ? "duplicate" : "create"} ${roleLabel.toLowerCase()}`
              )
            );
          saved(`${roleLabel} "${name}" ${duplicate ? "duplicated" : "created"}`);
          setCompleted(true);
          onOpenChange(false);
          go(accessLinks.projectRole(scope, role.slug));
        }}
        steps={[
          {
            title: submitLabel,
            disabledReason: duplicate && !source ? "Loading the role to copy" : undefined,
            validate: () => {
              const parsedSlug = slugSchema({ min: 1 }).safeParse(slug);
              const slugError = !parsedSlug.success
                ? (name.trim() || slugDirty) && parsedSlug.error.issues[0]?.message
                : roles.some((role) => role.slug === slug.trim()) &&
                  "A role with this slug already exists";
              const fields = {
                ...(!name.trim() && { name: "Name required" }),
                ...(slugError && { slug: slugError })
              };
              return Object.keys(fields).length ? { fields } : true;
            },
            content: (
              <Stack gap={16}>
                <Field label="Name" name="name">
                  <Input
                    placeholder="Billing team"
                    autoComplete="off"
                    data-1p-ignore
                    value={name}
                    onChange={(event) => {
                      setName(event.target.value);
                      if (!slugDirty) setSlug(toSlug(event.target.value));
                    }}
                  />
                </Field>
                <Field label="Slug" name="slug">
                  <Input
                    mono
                    placeholder="billing"
                    autoComplete="off"
                    data-1p-ignore
                    value={slug}
                    onChange={(event) => {
                      setSlug(event.target.value);
                      setSlugDirty(true);
                    }}
                  />
                </Field>
                <Field label="Description" name="description">
                  <Input
                    placeholder="Manage billing settings"
                    autoComplete="off"
                    data-1p-ignore
                    value={description}
                    onChange={(event) => setDescription(event.target.value)}
                  />
                </Field>
              </Stack>
            )
          }
        ]}
      />
      <DiscardChangesAlertDialog {...discardDialogProps} />
    </>
  );
};
