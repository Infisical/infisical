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
import { MetadataEntries, type MetadataEntry } from "../row-actions/annotations";
import type { TargetOutcome, TargetUpdate } from "../row-actions/types";
import { KeyEnvironmentTargets } from "./environment-targets";
import { KeyLookupError, LOOKUP_BLOCK } from "./lookup-error";
import { reportOutcomes } from "./outcomes";
import { eligibleTargets, type KeyTarget } from "./targets";
import type { KeyEntries } from "./use-key-entries";

import styles from "./key-scope.module.css";

export type KeyAnnotation = "comment" | "tags" | "metadata";

const sameTags = (a: readonly string[], b: readonly string[]) => {
  const other = new Set(b);
  return a.length === b.length && a.every((tag) => other.has(tag));
};

type Metadata = Secret["metadata"];

const sameMetadata = (a: Metadata, b: Metadata) =>
  a.length === b.length &&
  a.every((entry) =>
    b.some(
      (other) =>
        other.key === entry.key &&
        other.value === entry.value &&
        other.encrypted === entry.encrypted
    )
  );

const mergeMetadata = (current: Metadata, set: Metadata, replace: boolean): Metadata => {
  if (replace) return set;
  const byKey = new Map(set.map((entry) => [entry.key, entry]));
  const kept = current.map((entry) => byKey.get(entry.key) ?? entry);
  const known = new Set(current.map((entry) => entry.key));
  return [...kept, ...set.filter((entry) => !known.has(entry.key))];
};

const metadataErrors = (entries: MetadataEntry[]) => {
  const seen = new Set<string>();
  const errors: Record<string, string> = {};
  entries.forEach((entry) => {
    const key = entry.key.trim();
    if (!key && entry.value) errors[entry.id] = "Key is required";
    else if (key && seen.has(key)) errors[entry.id] = "Duplicate key";
    seen.add(key);
  });
  return errors;
};

const metadataBlock = (entries: MetadataEntry[], errors: Record<string, string>) => {
  if (Object.keys(errors).length) return "Fix the highlighted entries";
  if (!entries.some((entry) => entry.key.trim())) return "Add at least one entry first";
  return undefined;
};

function MetadataList({ metadata, removed = [] }: { metadata: Metadata; removed?: string[] }) {
  const gone = new Set(removed);
  if (!metadata.length) return <span className={styles.muted}>No metadata</span>;
  return (
    <span className={styles.tags}>
      {metadata.map((entry) => (
        <Badge
          key={entry.key}
          tone="outline"
          className={gone.has(entry.key) ? styles.removed : undefined}
        >
          {entry.key}
        </Badge>
      ))}
    </span>
  );
}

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

const blankEntry = (): MetadataEntry => ({
  id: crypto.randomUUID(),
  key: "",
  value: "",
  encrypted: false
});

function useMetadataChange({
  selected,
  chosen,
  labelOf
}: {
  selected: Secret[];
  chosen: Set<string>;
  labelOf: (environment: string) => string;
}) {
  const [entries, setEntries] = useState<MetadataEntry[]>(() => [blankEntry()]);
  const [replace, setReplace] = useState(false);
  const set = entries
    .filter((entry) => entry.key.trim())
    .map(({ key, value, encrypted }) => ({ key: key.trim(), value, encrypted }));
  const setKeys = new Set(set.map((entry) => entry.key));
  const next = (secret: Secret) => mergeMetadata(secret.metadata, set, replace);
  const removedFrom = (secret: Secret) =>
    replace
      ? secret.metadata.filter((entry) => !setKeys.has(entry.key)).map((entry) => entry.key)
      : [];
  const removals = selected
    .map((secret) => ({ secret, removed: removedFrom(secret) }))
    .filter((entry) => entry.removed.length);
  const overwrites = selected
    .map((secret) => ({
      secret,
      keys: secret.metadata
        .filter((entry) =>
          set.some(
            (other) =>
              other.key === entry.key &&
              (other.value !== entry.value || other.encrypted !== entry.encrypted)
          )
        )
        .map((entry) => entry.key)
    }))
    .filter((entry) => entry.keys.length);
  const errors = metadataErrors(entries);
  const block = metadataBlock(entries, errors);
  return {
    block,
    dirty: entries.some((entry) => entry.key || entry.value),
    updates: block
      ? []
      : selected
          .filter((secret) => !sameMetadata(secret.metadata, next(secret)))
          .map((secret) => ({ secret, patch: { metadata: next(secret) } })),
    detail: (secret: Secret) => (
      <MetadataList
        metadata={secret.metadata}
        removed={chosen.has(secret.environment) ? removedFrom(secret) : []}
      />
    ),
    fields: (
      <>
        <Field
          label="Metadata"
          description="Entries with a key that already exists replace its value. Encrypted metadata is not searchable in the UI or API."
        >
          <MetadataEntries entries={entries} errors={errors} canEdit onChange={setEntries} />
        </Field>
        <Switch checked={replace} onCheckedChange={setReplace} label="Replace existing metadata" />
        {overwrites.length > 0 && !block && (
          <Alert tone="warn" title="Saving overwrites existing values">
            <ul className={styles.changes}>
              {overwrites.map(({ secret, keys }) => (
                <li key={secret.environment}>
                  {`${keys.join(", ")} in ${labelOf(secret.environment)}`}
                </li>
              ))}
            </ul>
          </Alert>
        )}
        {replace && removals.length > 0 && !block && (
          <Alert tone="warn" title="Replacing removes existing metadata">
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
    )
  };
}

const commentDetail = (secret: Secret) => (
  <span className={secret.comment ? styles.truncate : styles.muted} title={secret.comment}>
    {secret.comment || "No comment"}
  </span>
);

function tagUpdates({
  selected,
  tags,
  replace,
  chosen
}: {
  selected: Secret[];
  tags: string[];
  replace: boolean;
  chosen: Set<string>;
}) {
  const tagSet = new Set(tags);
  const removedFrom = (secret: Secret) =>
    replace ? secret.tags.filter((tag) => !tagSet.has(tag)) : [];
  const next = (secret: Secret) => (replace ? tags : [...new Set([...secret.tags, ...tags])]);
  return {
    updates: selected
      .filter((secret) => !sameTags(secret.tags, next(secret)))
      .map((secret) => ({ secret, patch: { tags: next(secret) } })),
    removals: selected
      .map((secret) => ({ secret, removed: removedFrom(secret) }))
      .filter((entry) => entry.removed.length),
    detail: (secret: Secret) => (
      <TagList
        tags={secret.tags}
        removed={chosen.has(secret.environment) ? removedFrom(secret) : []}
      />
    )
  };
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
  const selected = targets.flatMap((target) =>
    target.secret && !target.block && chosenSet.has(target.environment.value) ? [target.secret] : []
  );
  const comments = new Set(selected.map((secret) => secret.comment));
  const [commentDraft, setCommentDraft] = useState<string>();
  const comment = commentDraft ?? (comments.size === 1 ? [...comments][0] : "");
  const [replace, setReplace] = useState(false);

  const metadata = useMetadataChange({ selected, chosen: chosenSet, labelOf });
  const tagChange = tagUpdates({ selected, tags, replace, chosen: chosenSet });
  const updates: TargetUpdate[] = {
    comment: selected
      .filter((secret) => secret.comment !== comment)
      .map((secret) => ({ secret, patch: { comment } })),
    tags: tagChange.updates,
    metadata: metadata.updates
  }[kind];
  const { removals } = tagChange;

  let saveBlock: string | undefined;
  const unresolved = lookup && (lookup.failed || !lookup.entries);
  if (unresolved) saveBlock = LOOKUP_BLOCK;
  else if (!selected.length) saveBlock = "Select at least one environment";
  else if (kind === "tags" && !tags.length) saveBlock = "Select at least one tag first";
  else if (kind === "metadata" && metadata.block) saveBlock = metadata.block;
  else if (!updates.length) saveBlock = "No changes to save";

  const noun = { comment: "comment", tags: "tags", metadata: "metadata" }[kind];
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

  const detailOf = {
    comment: commentDetail,
    tags: tagChange.detail,
    metadata: metadata.detail
  }[kind];
  const details: Record<string, ReactNode> = {};
  targets.forEach(({ secret }) => {
    if (secret) details[secret.environment] = detailOf(secret);
  });
  const affected = updates.length;
  const where = affected === 1 ? "1 environment" : `${affected} environments`;
  let saveLabel = affected > 1 ? `Save in ${where}` : `Save ${noun}`;
  if (kind === "comment" && !comment && affected) saveLabel = `Clear comment in ${where}`;
  const initialComment = comments.size === 1 ? [...comments][0] : "";
  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty: {
      comment: commentDraft !== undefined && commentDraft !== initialComment,
      tags: tags.length > 0,
      metadata: metadata.dirty
    }[kind],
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
        title={
          { comment: `Comment on ${name}`, tags: `Tag ${name}`, metadata: `Metadata on ${name}` }[
            kind
          ]
        }
        completeLabel={saveLabel}
        onComplete={save}
        steps={[
          {
            title: { comment: "Comment", tags: "Tags", metadata: "Metadata" }[kind],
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
                {kind === "metadata" && metadata.fields}
                {kind === "comment" && (
                  <CommentBody
                    selected={selected}
                    draft={comment}
                    onDraftChange={setCommentDraft}
                  />
                )}
                {kind === "tags" && (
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
