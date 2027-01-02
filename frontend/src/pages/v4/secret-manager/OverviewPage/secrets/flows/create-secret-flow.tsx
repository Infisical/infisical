import { type ClipboardEvent, type ReactNode, useMemo, useRef, useState } from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger
} from "@infisical/cipher/ui/accordion";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { Button } from "@infisical/cipher/ui/button";
import { Field, FieldError, FieldLabel } from "@infisical/cipher/ui/field";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { MultiSelect } from "@infisical/cipher/ui/multi-select";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle
} from "@infisical/cipher/ui/sheet";
import { Switch } from "@infisical/cipher/ui/switch";
import { SmallText } from "@infisical/cipher/ui/text";
import { Textarea } from "@infisical/cipher/ui/textarea";
import { Tooltip } from "@infisical/cipher/ui/tooltip";

import { parsePastedEnv } from "@app/components/utilities/parseSecrets";
import { getKeyValue } from "@app/helpers/parseEnvVar";
import { slugSchema } from "@app/lib/schemas/slugSchema";

import type { Scope, Secret } from "../../secrets-model";
import { ReferenceEditor } from "../secret-references";
import { PasswordGenerator } from "./password-generator";
import { environmentLabel, folderExists, secretsAt } from "./shared";
import type { AddFlowProps, NewResource } from "./types";

import styles from "./flows.module.css";

type Metadata = { id: string; key: string; value: string; isEncrypted: boolean };
export type Entry = {
  id: string;
  key: string;
  value: string;
  comment: string;
  skipMultilineEncoding: boolean;
  tags: string[];
  metadata: Metadata[];
};

const blankEntry = (key = ""): Entry => ({
  id: crypto.randomUUID(),
  key,
  value: "",
  comment: "",
  skipMultilineEncoding: false,
  tags: [],
  metadata: []
});

const secretKeyOf = ({ environment, name }: Pick<Secret, "environment" | "name">) =>
  JSON.stringify([environment, name]);
const secretContentOf = ({
  value,
  comment,
  tags,
  metadata,
  skipMultilineEncoding
}: Pick<Secret, "value" | "comment" | "tags" | "metadata" | "skipMultilineEncoding">) =>
  JSON.stringify([value, comment, tags, metadata, Boolean(skipMultilineEncoding)]);

export type EntryDetail = {
  name: ReactNode;
  readOnly: boolean;
  readOnlyReason?: string;
  revealed: boolean;
  valueLocked: boolean;
  valueActions: ReactNode;
  valueNote?: string;
  valuePlaceholder?: string;
  afterValue?: ReactNode;
  tagsBlock?: string;
};

export function SecretEntryFields({
  entry,
  index,
  framed,
  errors,
  tagOptions,
  keyRef,
  editing,
  nameLocked,
  detail,
  scope,
  onPatch,
  onClearError,
  onPaste,
  onRemove,
  onCreateTag
}: {
  entry: Entry;
  index: number;
  framed?: boolean;
  errors: Record<string, string>;
  tagOptions: { value: string; label: string }[];
  keyRef?: (element: HTMLInputElement | null) => void;
  editing?: { valueCleared: boolean };
  nameLocked?: boolean;
  detail?: EntryDetail;
  scope?: Scope;
  onPatch: (value: Partial<Entry>) => void;
  onClearError: (key: string) => void;
  onPaste?: (event: ClipboardEvent<HTMLInputElement>) => void;
  onRemove?: () => void;
  onCreateTag?: (query: string) => void;
}) {
  const keyError = errors[`${entry.id}.key`];
  const spaced = entry.key.trim().includes(" ");
  const locked = nameLocked || Boolean(editing);
  const readOnly = Boolean(detail?.readOnly);
  const valueReadOnly = readOnly || Boolean(detail?.valueLocked);
  const valueError = errors[`${entry.id}.value`];
  const hasAdvanced =
    !readOnly || entry.tags.length > 0 || entry.metadata.length > 0 || entry.skipMultilineEncoding;
  return (
    <div className={styles.entry} data-framed={framed || undefined}>
      {detail ? (
        detail.name
      ) : (
        <div className={styles.entryHead}>
          <Field label="Key" error={keyError} wide className={styles.grow}>
            <Input
              ref={keyRef}
              value={entry.key}
              disabledReason={
                locked
                  ? "The name is shared across environments. Rename it from the secret's row."
                  : undefined
              }
              placeholder="Type a secret name or paste a .env"
              autoComplete="off"
              spellCheck={false}
              invalid={Boolean(keyError)}
              onPaste={onPaste}
              onChange={(event) => {
                onPatch({ key: event.target.value });
                onClearError(`${entry.id}.key`);
              }}
              trailing={
                <span className={styles.warnSlot}>
                  {spaced && (
                    <Tooltip
                      content={`Secret key contains whitespaces. If this is the desired format, you need to provide it as ${encodeURIComponent(entry.key.trim())} when making API requests.`}
                    >
                      <span className={styles.warnMark}>
                        <Icon name="alert" label="Secret key contains whitespaces" />
                      </span>
                    </Tooltip>
                  )}
                </span>
              }
            />
          </Field>
          {onRemove && (
            <span className={styles.entryRemove}>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                icon="trash"
                iconOnly
                onClick={onRemove}
              >
                {`Remove secret ${index + 1}`}
              </Button>
            </span>
          )}
        </div>
      )}
      <div className={styles.valueField}>
        <div className={styles.labelRow}>
          <FieldLabel htmlFor={`${entry.id}-value`}>Value</FieldLabel>
          <Tooltip
            content={
              <>
                You can add references to other secrets using the format{" "}
                <code className={styles.mono}>${"{secret_name}"}</code>
              </>
            }
          >
            <span className={styles.hint}>
              <Icon
                name="info"
                size="var(--cipher-size-icon-small)"
                label="About secret references"
              />
            </span>
          </Tooltip>
          <span className={styles.fieldActions}>
            {!valueReadOnly && (
              <PasswordGenerator
                trigger={
                  <Button type="button" variant="ghost" size="xs">
                    Generate
                  </Button>
                }
                onUsePassword={(value) => {
                  onPatch({ value });
                  onClearError(`${entry.id}.value`);
                }}
              />
            )}
            {detail?.valueActions}
          </span>
        </div>
        <ReferenceEditor
          multiline
          masked={!detail?.revealed}
          value={entry.value}
          scope={scope}
          readOnly={valueReadOnly}
          onValueChange={(value) => {
            onPatch({ value });
            onClearError(`${entry.id}.value`);
          }}
        >
          {(control) => (
            <Textarea
              {...control}
              id={`${entry.id}-value`}
              placeholder={detail?.valuePlaceholder ?? "Enter secret value..."}
              autoComplete="off"
              spellCheck={false}
              autoFocus={locked && !detail}
              readOnly={valueReadOnly}
              aria-invalid={Boolean(valueError) || undefined}
            />
          )}
        </ReferenceEditor>
        {valueError && <FieldError>{valueError}</FieldError>}
        {detail?.valueNote && <SmallText muted>{detail.valueNote}</SmallText>}
        {editing?.valueCleared && (
          <SmallText muted>Saving removes the value, not the secret.</SmallText>
        )}
      </div>
      {detail?.afterValue}
      {(!readOnly || entry.comment) && (
        <Field label="Comment" wide>
          <Textarea
            value={entry.comment}
            readOnly={readOnly}
            placeholder="Add a comment for this secret..."
            onChange={(event) => onPatch({ comment: event.target.value })}
          />
        </Field>
      )}
      {hasAdvanced && (
        <Accordion type="single" collapsible>
          <AccordionItem value="advanced">
            <AccordionTrigger>Advanced options</AccordionTrigger>
            <AccordionContent>
              <Stack gap={16}>
                <Field label="Tags" description={detail?.tagsBlock} wide>
                  <MultiSelect
                    label="Tags"
                    disabled={readOnly || Boolean(detail?.tagsBlock)}
                    options={tagOptions}
                    value={entry.tags}
                    placeholder="Select tags to assign to secret..."
                    searchable
                    onChange={(value) => onPatch({ tags: value })}
                    onCreate={onCreateTag}
                  />
                </Field>
                <div className={styles.switchRow}>
                  <span className={styles.labelRow}>
                    <FieldLabel htmlFor={`${entry.id}-multiline`}>
                      Enable multiline encoding
                    </FieldLabel>
                    <Tooltip content="When enabled, newlines in secret values are escaped as \n for environment variable output.">
                      <span className={styles.hint}>
                        <Icon
                          name="info"
                          size="var(--cipher-size-icon-small)"
                          label="About multiline encoding"
                        />
                      </span>
                    </Tooltip>
                  </span>
                  <Switch
                    id={`${entry.id}-multiline`}
                    checked={entry.skipMultilineEncoding}
                    disabled={readOnly}
                    onCheckedChange={(checked) => onPatch({ skipMultilineEncoding: checked })}
                  />
                </div>
                <Field
                  label="Metadata"
                  description="Encrypted metadata isn't searchable in the UI or API."
                  group
                  wide
                >
                  <div className={styles.metadata}>
                    {entry.metadata.length === 0 && (
                      <SmallText muted className={styles.emptyNote}>
                        No metadata entries.
                      </SmallText>
                    )}
                    {entry.metadata.map((item, itemIndex) => {
                      const itemError = errors[`${entry.id}.metadata.${item.id}`];
                      const update = (value: Partial<Metadata>) =>
                        onPatch({
                          metadata: entry.metadata.map((current) =>
                            current.id === item.id ? { ...current, ...value } : current
                          )
                        });
                      return (
                        <div key={item.id} className={styles.metadataRow}>
                          <div className={styles.grow}>
                            <Input
                              aria-label={`Metadata key ${itemIndex + 1}`}
                              value={item.key}
                              disabledReason={detail?.readOnlyReason}
                              placeholder="Enter key"
                              invalid={Boolean(itemError)}
                              onChange={(event) => {
                                update({ key: event.target.value });
                                onClearError(`${entry.id}.metadata.${item.id}`);
                              }}
                            />
                            {itemError && <FieldError>{itemError}</FieldError>}
                          </div>
                          <Input
                            aria-label={`Metadata value ${itemIndex + 1}`}
                            className={styles.grow}
                            value={item.value}
                            disabledReason={detail?.readOnlyReason}
                            placeholder="Enter value"
                            onChange={(event) => update({ value: event.target.value })}
                          />
                          <Tooltip content="Encrypt">
                            <span className={styles.metadataSwitch}>
                              <Switch
                                aria-label={`Encrypt metadata entry ${itemIndex + 1}`}
                                checked={item.isEncrypted}
                                disabled={readOnly}
                                onCheckedChange={(checked) => update({ isEncrypted: checked })}
                              />
                            </span>
                          </Tooltip>
                          {!readOnly && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              icon="trash"
                              iconOnly
                              onClick={() =>
                                onPatch({
                                  metadata: entry.metadata.filter(
                                    (current) => current.id !== item.id
                                  )
                                })
                              }
                            >
                              {`Remove metadata entry ${itemIndex + 1}`}
                            </Button>
                          )}
                        </div>
                      );
                    })}
                    {!readOnly && (
                      <span
                        className={styles.metadataAdd}
                        data-empty={!entry.metadata.length || undefined}
                      >
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          icon="plus"
                          onClick={() =>
                            onPatch({
                              metadata: [
                                ...entry.metadata,
                                {
                                  id: crypto.randomUUID(),
                                  key: "",
                                  value: "",
                                  isEncrypted: false
                                }
                              ]
                            })
                          }
                        >
                          Add entry
                        </Button>
                      </span>
                    )}
                  </div>
                </Field>
              </Stack>
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      )}
    </div>
  );
}

export function CreateSecretFlow({
  open,
  onOpenChange,
  scope,
  resources,
  initial,
  onCreate,
  onError,
  onUploadSecrets
}: AddFlowProps) {
  const { project, path } = scope;
  const lockedName = Boolean(initial?.name);
  const [selected, setSelected] = useState(
    () => initial?.environments ?? scope.visibleEnvironments.map((environment) => environment.value)
  );
  const [entries, setEntries] = useState(() => [blankEntry(initial?.name)]);
  const [createdTags, setCreatedTags] = useState<string[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [pristine] = useState(() => JSON.stringify({ selected, entries }));
  const savedContents = useRef(new Map<string, string>());
  const keyInputs = useRef<Record<string, HTMLInputElement | null>>({});
  const dirty = JSON.stringify({ selected, entries }) !== pristine;
  const tagOptions = useMemo(
    () =>
      [
        ...new Set([
          ...resources.flatMap((resource) =>
            resource.kind === "secret" && resource.project === project ? resource.tags : []
          ),
          ...createdTags
        ])
      ]
        .sort()
        .map((tag) => ({ value: tag, label: tag })),
    [resources, project, createdTags]
  );

  const patch = (id: string, value: Partial<Entry>) =>
    setEntries((current) =>
      current.map((entry) => (entry.id === id ? { ...entry, ...value } : entry))
    );
  const clearError = (key: string) =>
    setErrors((current) => {
      if (!(key in current)) return current;
      const rest = { ...current };
      delete rest[key];
      return rest;
    });
  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty: dirty,
    onDiscard: () => onOpenChange(false)
  });

  const handlePaste = (event: ClipboardEvent<HTMLInputElement>, entry: Entry) => {
    const content = event.clipboardData.getData("text");
    const { key, value } = getKeyValue(content, [":", "="]);
    const whole =
      event.currentTarget.selectionStart === 0 &&
      event.currentTarget.selectionEnd === event.currentTarget.value.length;
    if (entry.key && !whole) return;
    event.preventDefault();
    const parsed = Object.entries(parsePastedEnv(content));
    if (parsed.length > 1) {
      const [first, ...rest] = parsed.map(([parsedKey, parsedValue]) => ({
        ...blankEntry(parsedKey),
        value: parsedValue.value,
        comment: parsedValue.comments.join("\n")
      }));
      setEntries((current) => [
        ...current.map((item) => (item.id === entry.id ? { ...first, id: entry.id } : item)),
        ...rest
      ]);
      return;
    }
    patch(entry.id, value ? { key, value } : { key });
  };

  const toSecret = (
    entry: Entry,
    environment: string
  ): Extract<NewResource, { kind: "secret" }> => ({
    kind: "secret",
    project,
    environment,
    path,
    name: entry.key.trim(),
    value: { status: "present", value: entry.value },
    comment: entry.comment,
    tags: entry.tags,
    metadata: entry.metadata
      .filter((item) => item.key && item.value)
      .map(({ key, value, isEncrypted }) => ({ key, value, encrypted: isEncrypted })),
    version: 1,
    ...(entry.skipMultilineEncoding ? { skipMultilineEncoding: true } : {})
  });
  const folderFor = (environment: string): NewResource[] => {
    if (folderExists(resources, project, environment, path)) return [];
    const segments = path.split("/").filter(Boolean);
    return [
      {
        kind: "folder",
        project,
        environment,
        path: `/${segments.slice(0, -1).join("/")}`,
        name: segments.at(-1) ?? "",
        description: ""
      }
    ];
  };
  const exists = (environment: string, key: string) =>
    savedContents.current.has(secretKeyOf({ environment, name: key })) ||
    secretsAt(resources, project, environment, path).some((secret) => secret.name === key);
  // An entry edited after it was saved counts as unsaved, so the edit is reported instead of dropped.
  const unsavedEntries = (environment: string) =>
    entries.filter((entry) => {
      const secret = toSecret(entry, environment);
      return savedContents.current.get(secretKeyOf(secret)) !== secretContentOf(secret);
    });

  const save = async (created: NewResource[], title: string) => {
    setSaving(true);
    try {
      return await onCreate(created, { title }, (secret) => {
        savedContents.current.set(secretKeyOf(secret), secretContentOf(secret));
      });
    } finally {
      setSaving(false);
    }
  };

  const submit = async () => {
    if (saving) return;
    const issues: Record<string, string> = {};
    if (!selected.length) issues.environments = "Required";
    const seen = new Set<string>();
    entries.forEach((entry) => {
      const key = entry.key.trim();
      if (!key) issues[`${entry.id}.key`] = "Key is required";
      else if (seen.has(key)) issues[`${entry.id}.key`] = "Key must be unique";
      seen.add(key);
      entry.metadata.forEach((item) => {
        if (!item.key) issues[`${entry.id}.metadata.${item.id}`] = "Key is required";
      });
    });
    setErrors(issues);
    if (Object.keys(issues).length) return;

    if (selected.length === 1 && entries.length > 1) {
      const [environment] = selected;
      const additions = unsavedEntries(environment);
      if (!additions.length) {
        onOpenChange(false);
        return;
      }
      const taken = additions
        .map((entry) => entry.key.trim())
        .filter((key) => exists(environment, key));
      if (taken.length) {
        onError({
          title: "Secrets were not created",
          description: `${taken.join(", ")} already ${taken.length > 1 ? "exist" : "exists"} in ${environmentLabel(environment)}. No secrets were created.`
        });
        return;
      }
      const saved = await save(
        [...folderFor(environment), ...additions.map((entry) => toSecret(entry, environment))],
        `${additions.length} ${additions.length === 1 ? "secret" : "secrets"} created`
      );
      if (saved) onOpenChange(false);
      return;
    }

    const created: NewResource[] = [];
    const failed: string[] = [];
    const updated = new Set<string>();
    selected.forEach((environment) => {
      const additions = unsavedEntries(environment).filter((entry) => {
        if (!exists(environment, entry.key.trim())) return true;
        failed.push(`${entry.key.trim()} already exists in ${environmentLabel(environment)}.`);
        return false;
      });
      if (!additions.length) return;
      updated.add(environment);
      created.push(
        ...folderFor(environment),
        ...additions.map((entry) => toSecret(entry, environment))
      );
    });
    if (updated.size) {
      const saved = await save(
        created,
        `Secrets created in ${updated.size > 1 ? "environments" : "environment"}: ${[...updated].join(", ")}`
      );
      if (!saved) return;
    }
    if (failed.length) {
      onError({ title: "Some secrets were not created", description: failed.join(" ") });
      return;
    }
    onOpenChange(false);
  };

  return (
    <>
      <Sheet
        open={open}
        onOpenChange={(next) => {
          if (!next) requestDiscard();
        }}
      >
        <SheetContent
          size="md"
          pending={saving}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            if (!lockedName) keyInputs.current[entries[0].id]?.focus();
          }}
        >
          <SheetHeader>
            <SheetTitle>{lockedName ? "Add value" : "Create secret"}</SheetTitle>
          </SheetHeader>
          <SheetBody inert={saving}>
            {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */}
            <form
              id="create-secret-flow"
              noValidate
              className={styles.form}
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
              <Field label="Environments" error={errors.environments} wide>
                <MultiSelect
                  label="Environments"
                  options={scope.environments}
                  value={selected}
                  placeholder="Select environments to create secret in..."
                  invalid={Boolean(errors.environments)}
                  searchable
                  onChange={(value) => {
                    setSelected(value);
                    clearError("environments");
                  }}
                />
              </Field>
              {entries.map((entry, index) => (
                <SecretEntryFields
                  key={entry.id}
                  entry={entry}
                  index={index}
                  framed={entries.length > 1}
                  errors={errors}
                  tagOptions={tagOptions}
                  scope={{
                    project: scope.project,
                    environment: selected[0] ?? "",
                    path: scope.path
                  }}
                  nameLocked={lockedName}
                  keyRef={(element) => {
                    keyInputs.current[entry.id] = element;
                  }}
                  onPatch={(value) => patch(entry.id, value)}
                  onClearError={clearError}
                  onPaste={lockedName ? undefined : (event) => handlePaste(event, entry)}
                  onRemove={
                    entries.length > 1
                      ? () =>
                          setEntries((current) => current.filter((item) => item.id !== entry.id))
                      : undefined
                  }
                  onCreateTag={(query) => {
                    const parsed = slugSchema().safeParse(query.trim());
                    if (!parsed.success) return;
                    setCreatedTags((current) => [...current, parsed.data]);
                    patch(entry.id, { tags: [...entry.tags, parsed.data] });
                  }}
                />
              ))}
              {!lockedName && (
                <Button
                  type="button"
                  variant="outline"
                  icon="plus"
                  onClick={() => {
                    const next = blankEntry();
                    setEntries((current) => [...current, next]);
                    setTimeout(() => keyInputs.current[next.id]?.focus(), 0);
                  }}
                >
                  Add more
                </Button>
              )}
            </form>
          </SheetBody>
          <SheetFooter>
            <Inline justify={lockedName ? "end" : "between"}>
              {!lockedName && (
                <Button
                  type="button"
                  variant="outline"
                  icon="upload"
                  disabledReason={saving ? "Wait for the save to finish" : undefined}
                  onClick={() => {
                    onOpenChange(false);
                    onUploadSecrets();
                  }}
                >
                  Upload or Paste
                </Button>
              )}
              <Inline gap={8}>
                <Button
                  type="button"
                  variant="ghost"
                  disabledReason={saving ? "Wait for the save to finish" : undefined}
                  onClick={requestDiscard}
                >
                  Cancel
                </Button>
                <Button type="submit" form="create-secret-flow" loading={saving}>
                  Create
                </Button>
              </Inline>
            </Inline>
          </SheetFooter>
        </SheetContent>
      </Sheet>
      <DiscardChangesAlertDialog {...discardDialogProps} />
    </>
  );
}
