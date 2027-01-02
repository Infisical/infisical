import { useState } from "react";
import { Button } from "@infisical/cipher/ui/button";
import { Combobox } from "@infisical/cipher/ui/combobox";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { Field } from "@infisical/cipher/ui/field";
import { Icon } from "@infisical/cipher/ui/icon";
import { Switch } from "@infisical/cipher/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from "@infisical/cipher/ui/table";

import { slugSchema } from "@app/lib/schemas/slugSchema";

import { ResourceKindIcon } from "../../../resource-kind-icon";
import type { Secret } from "../../secrets-model";
import type { OverlayHostProps } from "../row-actions/types";

import styles from "./bulk-dialogs.module.css";

type Props = OverlayHostProps & { targets?: Secret[]; onCompleted?: () => void };

function BulkTagDialogContent({
  open,
  targets,
  scope,
  resources,
  onClose,
  onApply,
  onCompleted
}: Props & { targets: Secret[]; open: boolean }) {
  const [tags, setTags] = useState<string[]>([]);
  const [createdTags, setCreatedTags] = useState<string[]>([]);
  const [isReplaceMode, setIsReplaceMode] = useState(false);
  const [createError, setCreateError] = useState<string>();
  const [saving, setSaving] = useState(false);

  const projectTags = [
    ...new Set(
      resources.flatMap((resource) =>
        resource.kind === "secret" && resource.project === scope.project ? resource.tags : []
      )
    )
  ];
  const tagOptions = [...new Set([...projectTags, ...createdTags])]
    .sort()
    .map((tag) => ({ value: tag, label: tag }));

  const selectedResources = [...new Set(targets.map(({ name }) => name))].map((name) => ({
    name,
    envSlugs: new Set(targets.filter((secret) => secret.name === name).map((s) => s.environment))
  }));
  const selectedSecretCount = selectedResources.length;

  const handleCreateTag = (inputValue: string) => {
    const parsedSlug = slugSchema().safeParse(inputValue);
    if (!parsedSlug.success) {
      setCreateError("Tag must be slug-friendly");
      return;
    }
    if (projectTags.includes(parsedSlug.data)) {
      setCreateError("Tag already exists");
      return;
    }
    setCreateError(undefined);
    setCreatedTags((current) => [...current, parsedSlug.data]);
    setTags((current) => [...new Set([...current, parsedSlug.data])]);
  };

  const onSubmit = async () => {
    if (!tags.length || saving) return;
    const ids = new Set(targets.map(({ id }) => id));
    setSaving(true);
    const saved = await onApply(
      (current) =>
        current.map((resource) => {
          if (resource.kind !== "secret" || !ids.has(resource.id)) return resource;
          return {
            ...resource,
            tags: isReplaceMode ? [...tags] : [...new Set([...resource.tags, ...tags])],
            updatedAt: new Date().toISOString()
          };
        }),
      { title: "Successfully updated tags on selected secrets" },
      { failureTitle: "Couldn't update tags" }
    ).finally(() => setSaving(false));
    if (!saved) return;
    onClose();
    onCompleted?.();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent className={styles.tagDialog} pending={saving}>
        <DialogHeader>
          <DialogTitle>Bulk tag secrets</DialogTitle>
          <DialogDescription>
            {`Applies to ${selectedSecretCount} selected secret${selectedSecretCount !== 1 ? "s" : ""} in every environment.`}
          </DialogDescription>
        </DialogHeader>
        <form
          id="bulk-tag-dialog"
          noValidate
          className={styles.stack}
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit();
          }}
        >
          {selectedResources.length > 0 && (
            <div className={styles.selection}>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className={styles.typeColumn}>Type</TableHead>
                    <TableHead>Name</TableHead>
                    {scope.visibleEnvironments.map((environment) => (
                      <TableHead key={environment.value} className={styles.envColumn}>
                        {environment.label}
                      </TableHead>
                    ))}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {selectedResources.map(({ name, envSlugs }) => (
                    <TableRow key={name}>
                      <TableCell>
                        <span className={styles.kind}>
                          <ResourceKindIcon kind="secret" />
                        </span>
                      </TableCell>
                      <TableCell className={styles.nameCell} title={name}>
                        {name}
                      </TableCell>
                      {scope.visibleEnvironments.map((environment) => (
                        <TableCell key={environment.value} className={styles.envColumn}>
                          {envSlugs.has(environment.value) ? (
                            <span className={styles.tagged}>
                              <Icon name="tag" label="Will be tagged" />
                            </span>
                          ) : (
                            <span className={styles.missing}>
                              <Icon name="minus" label="Not in this environment" />
                            </span>
                          )}
                        </TableCell>
                      ))}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
          <Field label="Tags" error={createError}>
            <Combobox
              multiple
              label="Tags"
              options={tagOptions}
              value={tags}
              placeholder="Select or create tags..."
              noMatchText="No tags match search"
              invalid={Boolean(createError)}
              onValueChange={(value) => {
                setTags(value);
                setCreateError(undefined);
              }}
              onCreate={handleCreateTag}
            />
          </Field>
          <Switch
            checked={isReplaceMode}
            onCheckedChange={setIsReplaceMode}
            label="Replace existing tags"
            description="Removes existing tags from the selected secrets first."
          />
        </form>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="ghost">Cancel</Button>
          </DialogClose>
          <Button
            type="submit"
            form="bulk-tag-dialog"
            loading={saving}
            disabledReason={tags.length ? undefined : "Select at least one tag first"}
          >
            Apply tags
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function BulkTagDialog(props: Props) {
  const { targets } = props;
  const [last, setLast] = useState(targets);
  const [session, setSession] = useState(0);
  if (targets && targets !== last) {
    setLast(targets);
    setSession(session + 1);
  }
  if (!last) return null;
  return <BulkTagDialogContent key={session} {...props} targets={last} open={Boolean(targets)} />;
}
