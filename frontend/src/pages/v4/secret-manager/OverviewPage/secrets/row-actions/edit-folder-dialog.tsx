import { useState } from "react";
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
import { Textarea } from "@infisical/cipher/ui/textarea";

import { MAX_DESCRIPTION_LINES, nameSchema } from "../flows/create-folder-flow";

import flowStyles from "../flows/flows.module.css";

export function EditFolderDialog({
  name: defaultName,
  description: defaultDescription,
  showDescriptionOverwriteWarning,
  onClose,
  onSave
}: {
  name: string;
  description: string;
  showDescriptionOverwriteWarning: boolean;
  onClose: () => void;
  onSave: (name: string, description: string) => Promise<void>;
}) {
  const [name, setName] = useState(defaultName);
  const [description, setDescription] = useState(defaultDescription);
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const submit = async () => {
    if (saving) return;
    const parsed = nameSchema.safeParse(name);
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message);
      return;
    }
    setSaving(true);
    try {
      await onSave(parsed.data, description.trim() ? description : "");
    } finally {
      setSaving(false);
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent pending={saving}>
        <DialogHeader>
          <DialogTitle>Edit folder</DialogTitle>
        </DialogHeader>
        <form
          id="edit-folder-dialog"
          noValidate
          className={flowStyles.form}
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <Field label="Name" error={error}>
            <Input
              autoFocus
              value={name}
              placeholder="Type your folder name"
              autoComplete="off"
              invalid={Boolean(error)}
              onChange={(event) => {
                setName(event.target.value);
                setError(undefined);
              }}
            />
          </Field>
          <Field
            label="Description"
            description={
              showDescriptionOverwriteWarning
                ? "Overwrites custom descriptions in each environment's folder."
                : undefined
            }
          >
            <Textarea
              value={description}
              placeholder="Folder description"
              rows={3}
              maxLength={255}
              className={flowStyles.fixedTextarea}
              onChange={(event) =>
                setDescription(
                  event.target.value.split("\n").slice(0, MAX_DESCRIPTION_LINES).join("\n")
                )
              }
            />
          </Field>
        </form>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="edit-folder-dialog" loading={saving}>
            Update folder
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
