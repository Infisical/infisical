import { type ReactNode, useRef, useState } from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import { Alert } from "@infisical/cipher/ui/alert";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { Badge } from "@infisical/cipher/ui/badge";
import { Combobox } from "@infisical/cipher/ui/combobox";
import { Field } from "@infisical/cipher/ui/field";
import { MultiStep } from "@infisical/cipher/ui/multi-step";
import { Switch } from "@infisical/cipher/ui/switch";
import { Textarea } from "@infisical/cipher/ui/textarea";

import { slugSchema } from "@app/lib/schemas/slugSchema";

import type { Secret } from "../../secrets-model";
import type { TargetOutcome, TargetUpdate } from "../row-actions/types";
import { KeyEnvironmentTargets } from "./environment-targets";
import { KeyLookupError, LOOKUP_BLOCK } from "./lookup-error";
import { reportOutcomes } from "./outcomes";
import { eligibleTargets, type KeyTarget } from "./targets";
import type { KeyEntries } from "./use-key-entries";

import styles from "./key-scope.module.css";

export type KeyAnnotation = "comment" | "tags";

const sameTags = (a: readonly string[], b: readonly string[]) => {
  const other = new Set(b);
  return a.length === b.length && a.every((tag) => other.has(tag));
};

function TagList({ tags, removed = [] }: { tags: readonly string[]; removed?: readonly string[] }) {
  const gone = new Set(removed);
  if (!tags.length) return <span className={styles.muted}>No tags</span>;
  return (
    <span className={styles.tags}>
      {tags.map((tag) => (
        <Badge key={tag} tone="outline" className={gone.has(tag) ? styles.removed : undefined}>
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
        <Alert tone="warn">
          Comments differ across these environments. Saving replaces each one.
        </Alert>
      )}
      <Field label="Comment">
        <Textarea
          rows={3}
          value={draft}
          placeholder="Add a comment..."
          onChange={(event) => onDraftChange(event.target.value)}
        />
      </Field>
    </>
  );
}

function TagFields({
  tags,
  replace,
  removals,
  tagOptions,
  canCreateTags,
  labelOf,
  onTagsChange,
  onReplaceChange
}: {
  tags: string[];
  replace: boolean;
  removals: { secret: Secret; removed: string[] }[];
  tagOptions: string[];
  canCreateTags: boolean;
  labelOf: (environment: string) => string;
  onTagsChange: (tags: string[]) => void;
  onReplaceChange: (replace: boolean) => void;
}) {
  const [created, setCreated] = useState<string[]>([]);
  const [error, setError] = useState<string>();
  const createTag = (query: string) => {
    const parsed = slugSchema().safeParse(query.trim());
    if (!parsed.success) {
      setError("Tag must be slug-friendly");
      return;
    }
    setError(undefined);
    setCreated((current) => [...new Set([...current, parsed.data])]);
    onTagsChange([...new Set([...tags, parsed.data])]);
  };
  return (
    <>
      <Field label="Tags" error={error}>
        <Combobox
          multiple
          label="Tags"
          options={[...new Set([...tagOptions, ...created])]
            .sort()
            .map((tag) => ({ value: tag, label: tag }))}
          value={tags}
          placeholder="Select or create tags..."
          noMatchText="No tags match search"
          invalid={Boolean(error)}
          onValueChange={(value) => {
            onTagsChange(value);
            setError(undefined);
          }}
          onCreate={canCreateTags ? createTag : undefined}
        />
      </Field>
      <Switch checked={replace} onCheckedChange={onReplaceChange} label="Replace existing tags" />
      {replace && removals.length > 0 && tags.length > 0 && (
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
  );
}

export function KeyAnnotateDialog({
  kind,
  name,
  projectId,
  path,
  targets,
  lookup,
  tagOptions,
  canCreateTags,
  labelOf,
  onUpdateTargets,
  onClose
}: {
  kind: KeyAnnotation;
  lookup?: KeyEntries;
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
  const [choice, setChosen] = useState<string[]>();
  const chosen = choice ?? eligibleTargets(targets);
  const [tags, setTags] = useState<string[]>([]);
  const completed = useRef(false);
  const chosenSet = new Set(chosen);
  const tagSet = new Set(tags);
  const selected = targets.flatMap((target) =>
    target.secret && !target.block && chosenSet.has(target.environment.value) ? [target.secret] : []
  );
  const comments = new Set(selected.map((secret) => secret.comment));
  const [commentDraft, setCommentDraft] = useState<string>();
  const comment = commentDraft ?? (comments.size === 1 ? [...comments][0] : "");
  const [replace, setReplace] = useState(false);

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
        .map((secret) => ({ secret, removed: secret.tags.filter((tag) => !tagSet.has(tag)) }))
        .filter((entry) => entry.removed.length)
    : [];

  let saveBlock: string | undefined;
  const unresolved = lookup && (lookup.failed || !lookup.entries);
  if (unresolved) saveBlock = LOOKUP_BLOCK;
  else if (!selected.length) saveBlock = "Select at least one environment";
  else if (kind === "tags" && !tags.length) saveBlock = "Select at least one tag first";
  else if (!updates.length) saveBlock = "No changes to save";

  const noun = kind === "comment" ? "comment" : "tags";
  const save = async () => {
    const submitted = comment;
    const outcomes = await onUpdateTargets(updates);
    reportOutcomes(outcomes, labelOf, {
      done: `Updated the ${noun} on ${name}`,
      failed: `Couldn't update the ${noun} on ${name}`
    });
    const failed = outcomes.filter((outcome) => outcome.status === "failed");
    if (failed.length) {
      setChosen(failed.map((outcome) => outcome.environment));
      if (kind === "comment") setCommentDraft(submitted);
      return false;
    }
    completed.current = true;
    onClose();
    return true;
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
            chosenSet.has(secret.environment) && replace
              ? secret.tags.filter((tag) => !tagSet.has(tag))
              : []
          }
        />
      );
  });
  const affected = updates.length;
  const where = affected === 1 ? "1 environment" : `${affected} environments`;
  let saveLabel = affected > 1 ? `Save in ${where}` : `Save ${noun}`;
  if (kind === "comment" && !comment && affected) saveLabel = `Clear comment in ${where}`;
  const initialComment = comments.size === 1 ? [...comments][0] : "";
  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty:
      kind === "comment"
        ? commentDraft !== undefined && commentDraft !== initialComment
        : tags.length > 0,
    onDiscard: onClose
  });
  return (
    <>
      <MultiStep
        variant="dialog"
        completeVariant="accent"
        open
        onOpenChange={(open) => {
          if (open) return;
          if (completed.current) onClose();
          else requestDiscard();
        }}
        title={kind === "comment" ? `Comment on ${name}` : `Tag ${name}`}
        completeLabel={saveLabel}
        onComplete={save}
        steps={[
          {
            title: kind === "comment" ? "Comment" : "Tags",
            disabledReason: saveBlock,
            content: (
              <div className={styles.body}>
                {unresolved ? (
                  <KeyLookupError
                    name={name}
                    lookup={{ ...lookup, retrying: lookup.retrying || !lookup.failed }}
                  />
                ) : (
                  <KeyEnvironmentTargets
                    name={name}
                    projectId={projectId}
                    path={path}
                    targets={targets}
                    value={chosen}
                    onChange={setChosen}
                    detailLabel="Current"
                    details={details}
                  />
                )}
                {kind === "comment" ? (
                  <CommentBody
                    selected={selected}
                    draft={comment}
                    onDraftChange={setCommentDraft}
                  />
                ) : (
                  <TagFields
                    tags={tags}
                    replace={replace}
                    removals={removals}
                    tagOptions={tagOptions}
                    canCreateTags={canCreateTags}
                    labelOf={labelOf}
                    onTagsChange={setTags}
                    onReplaceChange={setReplace}
                  />
                )}
              </div>
            )
          }
        ]}
      />
      <DiscardChangesAlertDialog {...discardDialogProps} />
    </>
  );
}
