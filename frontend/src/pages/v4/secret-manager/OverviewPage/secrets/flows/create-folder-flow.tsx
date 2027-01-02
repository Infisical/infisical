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
import { z } from "zod";

import type { AddFlowProps } from "./types";

import styles from "./flows.module.css";

export const nameSchema = z
  .string()
  .trim()
  .max(255, "Name cannot exceed 255 characters")
  .regex(/^[a-zA-Z0-9-_]+$/, "Name can only contain letters, numbers, dashes, and underscores");
export const MAX_DESCRIPTION_LINES = 10;

export function CreateFolderFlow({
  open,
  onOpenChange,
  scope,
  resources,
  onCreate,
  onNotice
}: AddFlowProps) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);

  const submit = async () => {
    if (saving) return;
    const parsed = nameSchema.safeParse(name);
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message);
      return;
    }
    const folderName = parsed.data;
    const missing = scope.visibleEnvironments.filter(
      (environment) =>
        !resources.some(
          (resource) =>
            resource.kind === "folder" &&
            resource.project === scope.project &&
            resource.environment === environment.value &&
            resource.path === scope.path &&
            resource.name === folderName
        )
    );
    if (!missing.length) {
      onOpenChange(false);
      onNotice({ title: "Folder already exists in all environments" });
      return;
    }
    setSaving(true);
    try {
      const saved = await onCreate(
        missing.map((environment) => ({
          kind: "folder",
          project: scope.project,
          environment: environment.value,
          path: scope.path,
          name: folderName,
          description: description.trim() ? description : ""
        })),
        { title: "Successfully created folder" }
      );
      if (saved) onOpenChange(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent pending={saving}>
        <DialogHeader>
          <DialogTitle>Add folder</DialogTitle>
        </DialogHeader>
        <form
          id="create-folder-flow"
          noValidate
          inert={saving}
          className={styles.form}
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
          <Field label="Description">
            <Textarea
              value={description}
              placeholder="Folder description"
              rows={3}
              maxLength={255}
              className={styles.fixedTextarea}
              onChange={(event) =>
                setDescription(
                  event.target.value.split("\n").slice(0, MAX_DESCRIPTION_LINES).join("\n")
                )
              }
            />
          </Field>
        </form>
        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            disabledReason={saving ? "Wait for the save to finish" : undefined}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button type="submit" form="create-folder-flow" loading={saving}>
            Add folder
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
