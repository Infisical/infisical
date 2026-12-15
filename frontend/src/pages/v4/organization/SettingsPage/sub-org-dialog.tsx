import { useId, useRef, useState } from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { Button } from "@infisical/cipher/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Stack } from "@infisical/cipher/ui/layout";
import slugify from "@sindresorhus/slugify";

import type { TSubOrganization } from "@app/hooks/api/subOrganizations/types";
import { GenericResourceNameSchema, slugSchema } from "@app/lib/schemas";

import { failed, saved } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";

export type Editing = { mode: "create" } | { mode: "edit"; subOrg: TSubOrganization };

export const SubOrgDialog = ({
  editing,
  onClose,
  onCreated
}: {
  editing?: Editing;
  onClose: () => void;
  onCreated?: (subOrg: TSubOrganization) => void;
}) => {
  const adapter = useV4Adapter("orgSettings");
  const create = adapter.useCreateSubOrganization();
  const update = adapter.useUpdateSubOrganization();
  const formId = useId();
  const current = editing?.mode === "edit" ? editing.subOrg : undefined;
  const [name, setName] = useState(current?.name ?? "");
  const [slug, setSlug] = useState(current?.slug ?? "");
  const slugTouched = useRef(Boolean(current));
  const [errors, setErrors] = useState<{ name?: string; slug?: string }>({});
  const [pending, setPending] = useState(false);
  const guard = useDiscardChangesGuard({
    isDirty: name !== (current?.name ?? "") || slug !== (current?.slug ?? ""),
    onDiscard: onClose
  });

  const submit = async () => {
    const nameIssue = GenericResourceNameSchema.safeParse(name).error?.issues[0]?.message;
    const slugIssue = slug.trim()
      ? slugSchema().safeParse(slug.trim()).error?.issues[0]?.message
      : undefined;
    if (nameIssue || slugIssue) {
      setErrors({ name: nameIssue, slug: slugIssue });
      return;
    }
    setPending(true);
    try {
      if (current) {
        await update.mutateAsync({
          subOrgId: current.id,
          name: name.trim(),
          slug: slug.trim() || undefined
        });
        saved("Sub-organization updated");
      } else {
        const { organization } = await create.mutateAsync({
          name: name.trim(),
          ...(slug.trim() && { slug: slug.trim() })
        });
        saved("Sub-organization created");
        onClose();
        onCreated?.(organization);
        return;
      }
      onClose();
    } catch (error) {
      failed(
        current ? "Failed to update sub-organization" : "Failed to create sub-organization",
        error
      );
    } finally {
      setPending(false);
    }
  };

  return (
    <>
      <Dialog open={Boolean(editing)} onOpenChange={(open) => !open && guard.requestDiscard()}>
        <DialogContent pending={pending}>
          <DialogHeader>
            <DialogTitle>
              {current ? "Edit sub-organization" : "Create sub-organization"}
            </DialogTitle>
          </DialogHeader>
          <form
            id={formId}
            noValidate
            autoComplete="off"
            onSubmit={(event) => {
              event.preventDefault();
              submit();
            }}
          >
            <Stack gap={16}>
              <Field label="Name" error={errors.name}>
                <Input
                  value={name}
                  placeholder="Acme Corp"
                  invalid={Boolean(errors.name)}
                  onChange={(event) => {
                    setName(event.target.value);
                    if (!slugTouched.current)
                      setSlug(slugify(event.target.value, { lowercase: true }));
                  }}
                />
              </Field>
              <Field
                label="Slug"
                optional
                error={errors.slug}
                description={current ? undefined : "Generated from the name when left empty."}
              >
                <Input
                  mono
                  value={slug}
                  placeholder="acme-corp"
                  invalid={Boolean(errors.slug)}
                  onChange={(event) => {
                    slugTouched.current = true;
                    setSlug(event.target.value);
                  }}
                />
              </Field>
            </Stack>
          </form>
          <DialogFooter>
            <Button
              variant="outline"
              disabledReason={
                pending
                  ? `Wait for the sub-organization to ${current ? "save" : "be created"}`
                  : undefined
              }
              onClick={guard.requestDiscard}
            >
              Cancel
            </Button>
            <Button type="submit" form={formId} loading={pending}>
              {current ? "Save" : "Create sub-organization"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <DiscardChangesAlertDialog {...guard.discardDialogProps} />
    </>
  );
};
