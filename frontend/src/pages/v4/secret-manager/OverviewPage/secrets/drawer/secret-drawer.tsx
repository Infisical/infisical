import {
  type MouseEvent,
  type ReactNode,
  type Ref,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useMemo,
  useRef,
  useState
} from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Field, FieldLabel } from "@infisical/cipher/ui/field";
import { SmallText } from "@infisical/cipher/ui/text";
import { Textarea } from "@infisical/cipher/ui/textarea";

import { slugSchema } from "@app/lib/schemas/slugSchema";

import { useRequestBreadth } from "../../bridge/scopes";
import { useValueLoader } from "../../bridge/values";
import { readableValue, type Secret } from "../../secrets-model";
import { useOpenEdit } from "../batch/open-edits";
import type { PendingType } from "../batch/pending";
import { draftKey, useHeldDraft, useUnsavedEdit } from "../batch/unsaved-edits";
import { type Entry, SecretEntryFields } from "../flows/create-secret-flow";
import { NameField } from "../name-field";
import { ConfirmDependentsDialog } from "../row-actions/confirm-dependents-dialog";
import { entryPatch, toEntry } from "../row-actions/edit-secret-sheet";
import { useDependents } from "../row-actions/references-dialog";
import type { SecretPatch, SecretUpdate } from "../row-actions/types";
import { ReferenceEditor } from "../secret-references";
import { RowDrawer } from "./row-drawer";

import flowStyles from "../flows/flows.module.css";

type NameRules = {
  lock?: string;
  transform?: (name: string) => string;
  validate: (name: string) => Promise<string | undefined>;
};

export type LeaveDrawer = (proceed: () => void) => void;

const annotationsOnly = ({
  comment,
  tags,
  metadata,
  skipMultilineEncoding,
  ...rest
}: SecretPatch) => Object.keys(rest).length === 0;

const keepFocus = (event: MouseEvent) => event.preventDefault();

export function SecretDrawer({
  leaveRef,
  secret,
  environmentLabel,
  badges,
  actions,
  name,
  pendingType,
  readOnlyReason,
  tagOptions,
  tagsBlock,
  canCreateTags,
  creatingOverride,
  load,
  onCopy,
  onCopyOverride,
  onRemoveOverride,
  onUpdate,
  onClose
}: {
  leaveRef: Ref<LeaveDrawer>;
  secret: Secret;
  environmentLabel: string;
  badges?: ReactNode;
  actions: ReactNode;
  name?: NameRules;
  pendingType?: PendingType;
  readOnlyReason?: string;
  tagOptions: string[];
  tagsBlock?: string;
  canCreateTags: boolean;
  creatingOverride: boolean;
  load: () => Promise<string | undefined>;
  onCopy: (value: string) => void;
  onCopyOverride: (value: string) => void;
  onRemoveOverride: () => void;
  onUpdate: SecretUpdate;
  onClose: () => void;
}) {
  const loader = useValueLoader();
  const { dependents, isPending: dependentsPending } = useDependents(secret);
  const current = readableValue(secret);
  const unreadable = secret.value.status === "unreadable";
  const hasOverride = secret.override !== undefined;
  const [loaded, setLoaded] = useState<string>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [overrideLoaded, setOverrideLoaded] = useState(false);
  const [draft, setDraft] = useState<Partial<Entry>>({});
  const [overrideDraft, setOverrideDraft] = useState<string>();
  const [createdTags, setCreatedTags] = useState<string[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [revealed, setRevealed] = useState(false);
  const [confirm, setConfirm] = useState<SecretPatch>();
  const [saving, setSaving] = useState(false);
  const readOnly = Boolean(readOnlyReason);
  useRequestBreadth(!readOnly);

  const loadValue = useEffectEvent(() => {
    if (current !== undefined || unreadable) return;
    load().then((value) => {
      if (value === undefined) setLoadFailed(true);
      else setLoaded(value);
    });
  });
  useEffect(() => loadValue(), []);
  const loadOverride = useEffectEvent(() => {
    loader.ensure([secret], true).then(() => setOverrideLoaded(true));
  });
  useEffect(() => {
    if (hasOverride) loadOverride();
  }, [hasOverride]);

  const initial = useMemo(() => toEntry(secret, loaded), [secret, loaded]);
  const entry: Entry = { ...initial, ...draft };
  const loading = !unreadable && !loadFailed && current === undefined && loaded === undefined;
  const nextName = entry.key.trim();
  const overrideValue = overrideDraft ?? secret.override ?? "";
  const overrideChanged = creatingOverride
    ? !hasOverride
    : hasOverride && overrideDraft !== undefined && overrideDraft !== secret.override;
  const patch: SecretPatch = {
    ...entryPatch(entry, initial, secret),
    ...(nextName !== secret.name ? { name: nextName } : {}),
    ...(overrideChanged ? { override: overrideValue } : {})
  };
  const dirty = Object.keys(patch).length > 0;
  useOpenEdit(dirty && !saving);
  const checking = patch.value !== undefined && dependentsPending;
  const options = [...new Set([...tagOptions, ...createdTags, ...entry.tags])]
    .sort()
    .map((tag) => ({ value: tag, label: tag }));
  const edit = (value: Partial<Entry>) => setDraft((previous) => ({ ...previous, ...value }));
  const clearError = (key: string) =>
    setErrors((previous) => {
      const rest = { ...previous };
      delete rest[key];
      return rest;
    });

  const unsavedKey = draftKey(secret.project, secret.environment, secret.path, secret.name);
  useHeldDraft(unsavedKey, ([held]) => {
    if (held) edit({ value: held.secretValue });
  });
  const { release } = useUnsavedEdit(unsavedKey, patch.value !== undefined && !saving, {
    getChanges: () => [
      {
        projectId: secret.project,
        environment: secret.environment,
        secretPath: secret.path,
        secretKey: secret.name,
        secretValue: entry.value,
        originalValue: initial.value,
        isCreate: false
      }
    ],
    settle: () => {
      release();
      onClose();
    },
    discard: () => {
      release();
      onClose();
    }
  });
  const proceed = useRef<() => void>(undefined);
  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty: dirty,
    onDiscard: () => {
      release();
      onClose();
      proceed.current?.();
    }
  });
  const leave = (next?: () => void) => {
    proceed.current = next;
    requestDiscard();
  };
  useImperativeHandle(leaveRef, () => leave);

  const save = async (next: SecretPatch) => {
    setSaving(true);
    try {
      const saved = await onUpdate(
        secret,
        next,
        {
          title: name
            ? `Updated ${next.name ?? secret.name}`
            : `Updated ${secret.name} in ${environmentLabel}`
        },
        (message) =>
          setErrors({
            [`${entry.id}.${next.name && message.includes("already exists") ? "key" : "value"}`]:
              message
          }),
        { immediate: true, keepDraft: annotationsOnly(next) }
      );
      if (saved) onClose();
    } finally {
      setSaving(false);
      setConfirm(undefined);
    }
  };
  const submit = async () => {
    if (!dirty || checking || saving) return;
    const issues: Record<string, string> = {};
    entry.metadata.forEach((item) => {
      if (!item.key) issues[`${entry.id}.metadata.${item.id}`] = "Key is required";
    });
    if (patch.name !== undefined && name) {
      setSaving(true);
      const problem = await name.validate(patch.name).finally(() => setSaving(false));
      if (problem) issues[`${entry.id}.key`] = problem;
    }
    setErrors(issues);
    if (Object.keys(issues).length) return;
    if (patch.value !== undefined && dependents.length) {
      setConfirm(patch);
      return;
    }
    save(patch);
  };

  const showOverride = hasOverride || creatingOverride;
  const canSave = !readOnly || showOverride;
  const nameError = errors[`${entry.id}.key`];
  let valueNote: string | undefined;
  if (unreadable) valueNote = "You do not have access to view the current value.";
  else if (loadFailed) valueNote = `Could not read ${secret.name}.`;
  const copyButton = (label: string, disabledReason: string | undefined, onClick: () => void) => (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      iconOnly
      icon="copy"
      disabledReason={disabledReason}
      onMouseDown={keepFocus}
      onClick={onClick}
    >
      {label}
    </Button>
  );
  let title = secret.name;
  if (name) title = readOnly ? "Secret" : "Edit secret";
  let copyReason: string | undefined;
  if (loading) copyReason = "Wait for the value to load";
  else if (!entry.value) copyReason = "No secret value";

  return (
    <>
      <RowDrawer
        title={title}
        badges={
          <>
            <Badge tone="outline">{environmentLabel}</Badge>
            {badges}
          </>
        }
        actions={actions}
        pending={saving}
        onClose={() => leave()}
        footer={
          canSave && (
            <>
              <Button type="button" variant="ghost" onClick={() => leave()}>
                Cancel
              </Button>
              <Button
                type="submit"
                form="secret-drawer"
                disabledReason={dirty ? undefined : "No changes to save"}
                loading={saving || checking}
              >
                {pendingType === "create" ? "Update draft" : "Save"}
              </Button>
            </>
          )
        }
      >
        {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */}
        <form
          id="secret-drawer"
          noValidate
          className={flowStyles.form}
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
              event.preventDefault();
              submit();
            }
          }}
        >
          {readOnlyReason && <SmallText muted>{readOnlyReason}</SmallText>}
          <SecretEntryFields
            entry={entry}
            index={0}
            errors={errors}
            tagOptions={options}
            scope={secret}
            editing={{ valueCleared: patch.value !== undefined && !entry.value }}
            detail={{
              readOnly,
              readOnlyReason,
              valueLocked: loading || loadFailed,
              revealed,
              tagsBlock,
              valueNote,
              valuePlaceholder: unreadable ? "Enter a new value" : undefined,
              valueActions: !unreadable && !loadFailed && (
                <>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    icon={revealed ? "eye-off" : "eye"}
                    onMouseDown={keepFocus}
                    onClick={(event) => {
                      if (revealed) event.currentTarget.focus();
                      setRevealed(!revealed);
                    }}
                  >
                    {revealed ? "Hide" : "Reveal"}
                  </Button>
                  {copyButton("Copy value", copyReason, () => onCopy(entry.value))}
                </>
              ),
              name: name ? (
                <Field
                  label="Name"
                  error={nameError}
                  description={readOnly ? undefined : name.lock}
                  wide
                >
                  <NameField
                    boxed
                    value={entry.key}
                    readOnly={readOnly || Boolean(name.lock)}
                    placeholder="Secret name"
                    onValueChange={(value) => {
                      edit({ key: name.transform?.(value) ?? value });
                      clearError(`${entry.id}.key`);
                    }}
                  />
                </Field>
              ) : null,
              afterValue: showOverride && (
                <div className={flowStyles.valueField}>
                  <div className={flowStyles.labelRow}>
                    <FieldLabel htmlFor={`${entry.id}-override`}>Personal override</FieldLabel>
                    {hasOverride && (
                      <span className={flowStyles.fieldActions}>
                        {copyButton(
                          "Copy override",
                          overrideLoaded ? undefined : "Wait for the override to load",
                          () => onCopyOverride(overrideValue)
                        )}
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          iconOnly
                          icon="trash"
                          onClick={onRemoveOverride}
                        >
                          Remove override
                        </Button>
                      </span>
                    )}
                  </div>
                  <ReferenceEditor
                    multiline
                    masked={!revealed}
                    value={overrideValue}
                    scope={secret}
                    readOnly={hasOverride && !overrideLoaded}
                    onValueChange={setOverrideDraft}
                  >
                    {(control) => (
                      <Textarea
                        {...control}
                        id={`${entry.id}-override`}
                        rows={1}
                        readOnly={hasOverride && !overrideLoaded}
                        placeholder="Enter personal override..."
                        autoComplete="off"
                        spellCheck={false}
                      />
                    )}
                  </ReferenceEditor>
                </div>
              )
            }}
            onPatch={edit}
            onClearError={clearError}
            onCreateTag={
              canCreateTags
                ? (query) => {
                    const parsed = slugSchema().safeParse(query.trim());
                    if (!parsed.success) return;
                    setCreatedTags((previous) => [...previous, parsed.data]);
                    edit({ tags: [...entry.tags, parsed.data] });
                  }
                : undefined
            }
          />
        </form>
      </RowDrawer>
      <DiscardChangesAlertDialog {...discardDialogProps} />
      <ConfirmDependentsDialog
        open={Boolean(confirm)}
        dependents={dependents}
        pending={saving}
        onOpenChange={(open) => {
          if (!open) setConfirm(undefined);
        }}
        onConfirm={() => confirm && save(confirm)}
      />
    </>
  );
}
