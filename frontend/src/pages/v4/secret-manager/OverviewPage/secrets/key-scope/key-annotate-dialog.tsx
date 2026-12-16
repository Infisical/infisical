import { type ReactNode, useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Combobox } from "@infisical/cipher/ui/combobox";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { Field } from "@infisical/cipher/ui/field";
import { Switch } from "@infisical/cipher/ui/switch";
import { Textarea } from "@infisical/cipher/ui/textarea";

import { slugSchema } from "@app/lib/schemas/slugSchema";

import type { Secret } from "../../secrets-model";
import type { TargetOutcome, TargetUpdate } from "../row-actions/types";
import { KeyEnvironmentTargets } from "./environment-targets";
import { reportOutcomes } from "./outcomes";
import { eligibleTargets, type KeyTarget } from "./targets";

import styles from "./key-scope.module.css";

export type KeyAnnotation = "comment" | "tags";

const sameTags = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((tag) => b.includes(tag));

function TagList({ tags, removed = [] }: { tags: readonly string[]; removed?: readonly string[] }) {
  if (!tags.length) return <span className={styles.muted}>No tags</span>;
  return (
    <span className={styles.tags}>
      {tags.map((tag) => (
        <Badge
          key={tag}
          tone="outline"
          className={removed.includes(tag) ? styles.removed : undefined}
        >
          {tag}
        </Badge>
      ))}
    </span>
  );
}

function CommentBody({
  selected,
  draft,
  onDraftChange
}: {
  selected: Secret[];
  draft: string;
  onDraftChange: (value: string) => void;
}) {
  const differs = new Set(selected.map((secret) => secret.comment)).size > 1;
  return (
    <>
      {differs && (
        <Alert tone="warn" title="Comments differ across these environments">
          Saving replaces each existing comment with this one.
        </Alert>
      )}
      <Field label="Comment">
        <Textarea
          autoFocus
          className={styles.textarea}
          value={draft}
          placeholder={
            differs ? "Write a comment for every selected environment" : "Add a comment..."
          }
          onChange={(event) => onDraftChange(event.target.value)}
        />
      </Field>
    </>
  );
}

export function KeyAnnotateDialog({
  kind,
  name,
  projectId,
  path,
  targets,
  tagOptions,
  canCreateTags,
  labelOf,
  onUpdateTargets,
  onClose
}: {
  kind: KeyAnnotation;
  name: string;
  projectId: string;
  path: string;
  targets: KeyTarget[];
  tagOptions: string[];
  canCreateTags: boolean;
  labelOf: (environment: string) => string;
  onUpdateTargets: (updates: TargetUpdate[]) => Promise<TargetOutcome[]>;
  onClose: () => void;
}) {
  const [chosen, setChosen] = useState(() => eligibleTargets(targets));
  const [saving, setSaving] = useState(false);
  const selected = targets.flatMap((target) =>
    target.secret && !target.block && chosen.includes(target.environment.value)
      ? [target.secret]
      : []
  );
  const comments = new Set(selected.map((secret) => secret.comment));
  const [commentDraft, setCommentDraft] = useState<string>();
  const comment = commentDraft ?? (comments.size === 1 ? [...comments][0] : "");
  const [tags, setTags] = useState<string[]>([]);
  const [created, setCreated] = useState<string[]>([]);
  const [replace, setReplace] = useState(false);
  const [tagError, setTagError] = useState<string>();

  const nextTags = (secret: Secret) => (replace ? tags : [...new Set([...secret.tags, ...tags])]);
  const updates: TargetUpdate[] =
    kind === "comment"
      ? selected
          .filter((secret) => secret.comment !== comment)
          .map((secret) => ({ secret, patch: { comment } }))
      : selected
          .filter((secret) => !sameTags(secret.tags, nextTags(secret)))
          .map((secret) => ({ secret, patch: { tags: nextTags(secret) } }));
  const removals = replace
    ? selected
        .map((secret) => ({ secret, removed: secret.tags.filter((tag) => !tags.includes(tag)) }))
        .filter((entry) => entry.removed.length)
    : [];

  let saveBlock: string | undefined;
  if (!selected.length) saveBlock = "Select at least one environment";
  else if (kind === "tags" && !tags.length) saveBlock = "Select at least one tag first";
  else if (!updates.length) saveBlock = "No changes to save";

  const noun = kind === "comment" ? "comment" : "tags";
  const save = async () => {
    setSaving(true);
    const outcomes = await onUpdateTargets(updates);
    setSaving(false);
    reportOutcomes(outcomes, labelOf, {
      done: `Updated the ${noun} on ${name}`,
      failed: `Couldn't update the ${noun} on ${name}`
    });
    const failed = outcomes.filter((outcome) => outcome.status === "failed");
    if (failed.length) setChosen(failed.map((outcome) => outcome.environment));
    else onClose();
  };

  const createTag = (query: string) => {
    const parsed = slugSchema().safeParse(query.trim());
    if (!parsed.success) {
      setTagError("Tag must be slug-friendly");
      return;
    }
    setTagError(undefined);
    setCreated((current) => [...new Set([...current, parsed.data])]);
    setTags((current) => [...new Set([...current, parsed.data])]);
  };

  const details: Record<string, ReactNode> = {};
  targets.forEach(({ secret }) => {
    if (!secret) return;
    details[secret.environment] =
      kind === "comment" ? (
        <span className={secret.comment ? styles.truncate : styles.muted} title={secret.comment}>
          {secret.comment || "No comment"}
        </span>
      ) : (
        <TagList
          tags={secret.tags}
          removed={
            chosen.includes(secret.environment) && replace
              ? secret.tags.filter((tag) => !tags.includes(tag))
              : []
          }
        />
      );
  });
  const affected = updates.length;
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !saving) onClose();
      }}
    >
      <DialogContent className={styles.dialog}>
        <DialogHeader>
          <DialogTitle>{kind === "comment" ? `Comment on ${name}` : `Tag ${name}`}</DialogTitle>
        </DialogHeader>
        <form
          id="key-annotate"
          noValidate
          className={styles.body}
          onSubmit={(event) => {
            event.preventDefault();
            if (!saveBlock) save();
          }}
        >
          <KeyEnvironmentTargets
            name={name}
            projectId={projectId}
            path={path}
            targets={targets}
            value={chosen}
            onChange={setChosen}
            detailLabel={kind === "comment" ? "Current comment" : "Current tags"}
            details={details}
          />
          {kind === "comment" ? (
            <CommentBody selected={selected} draft={comment} onDraftChange={setCommentDraft} />
          ) : (
            <>
              <Field label="Tags" error={tagError}>
                <Combobox
                  multiple
                  label="Tags"
                  options={[...new Set([...tagOptions, ...created])]
                    .sort()
                    .map((tag) => ({ value: tag, label: tag }))}
                  value={tags}
                  placeholder="Select or create tags..."
                  noMatchText="No tags match search"
                  invalid={Boolean(tagError)}
                  onValueChange={(value) => {
                    setTags(value);
                    setTagError(undefined);
                  }}
                  onCreate={canCreateTags ? createTag : undefined}
                />
              </Field>
              <Switch
                checked={replace}
                onCheckedChange={setReplace}
                label="Replace existing tags"
              />
              {removals.length > 0 && tags.length > 0 && (
                <Alert tone="warn" title="Replacing removes existing tags">
                  <ul className={styles.changes}>
                    {removals.map(({ secret, removed }) => (
                      <li key={secret.environment}>
                        {`${removed.join(", ")} from ${labelOf(secret.environment)}`}
                      </li>
                    ))}
                  </ul>
                </Alert>
              )}
            </>
          )}
        </form>
        <DialogFooter>
          <Button
            variant="ghost"
            disabledReason={saving ? "Wait for the save to finish" : undefined}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button type="submit" form="key-annotate" loading={saving} disabledReason={saveBlock}>
            {affected > 1 ? `Save in ${affected} environments` : `Save ${noun}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
