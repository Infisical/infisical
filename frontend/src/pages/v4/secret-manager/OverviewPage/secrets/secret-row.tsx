import {
  type ComponentProps,
  type KeyboardEvent,
  memo,
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState
} from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from "@infisical/cipher/ui/alert-dialog";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger
} from "@infisical/cipher/ui/dropdown-menu";
import { Icon } from "@infisical/cipher/ui/icon";
import { Tile } from "@infisical/cipher/ui/item";
import { Stack } from "@infisical/cipher/ui/layout";
import { Popover, PopoverAnchor, PopoverContent } from "@infisical/cipher/ui/popover";
import { RowButton } from "@infisical/cipher/ui/row-link";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  type RowAction,
  RowActions,
  RowContextMenu,
  TableActionsCell,
  TableRow,
  TableRowIndicators
} from "@infisical/cipher/ui/table";
import { Textarea } from "@infisical/cipher/ui/textarea";
import { Tooltip } from "@infisical/cipher/ui/tooltip";
import {
  BellIcon,
  CodeXmlIcon,
  CopyPlusIcon,
  EditIcon,
  EyeOffIcon,
  ForwardIcon,
  GitBranchIcon,
  Link2Icon,
  MessageSquareIcon,
  PencilLineIcon,
  TagsIcon,
  UsersIcon,
  WorkflowIcon,
  WrapTextIcon
} from "lucide-react";

import {
  ProjectPermissionActions,
  ProjectPermissionSecretActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";

import { failed } from "../../../access/toast";
import { copyText } from "../../../clipboard";
import { useV4Adapter } from "../../../data/adapters";
import { type KindOverlay, ResourceKindIcon } from "../../resource-kind-icon";
import { useRequestBreadth } from "../bridge/scopes";
import { useValueLoader } from "../bridge/values";
import { valueKey } from "../bridge/view-model";
import { readableValue, type Scope, type Secret, selectionKey } from "../secrets-model";
import { useOpenEdit } from "./batch/open-edits";
import type { PendingType } from "./batch/pending";
import { isSaveShortcut } from "./batch/save-shortcut";
import {
  draftKey,
  type UnsavedChange,
  useHeldDraft,
  useUnsavedEdit,
  useUnsavedEditsState
} from "./batch/unsaved-edits";
import { DrawerMenu, RowDrawer } from "./drawer/row-drawer";
import { type LeaveDrawer, SecretDrawer } from "./drawer/secret-drawer";
import { environmentLabel } from "./flows/shared";
import { KeyAnnotateDialog, type KeyAnnotation } from "./key-scope/key-annotate-dialog";
import { eligibleTargets, keyTargets } from "./key-scope/targets";
import { useKeyEntries } from "./key-scope/use-key-entries";
import { NameField } from "./name-field";
import {
  annotationChange,
  type FlowFinish,
  type FlowSession,
  useOverviewAnalytics
} from "./overview-analytics";
import {
  ChildSelectCell,
  ChildSelectHead,
  type EnvironmentStatus,
  ExpandToggle,
  PendingMenuItems,
  managerKey,
  ROW_ACTION_SLOTS,
  type RowActionProps,
  type RowContext,
  RowStateBadges,
  type SecretManager,
  SelectCell,
  StateBadge,
  StatusCell,
  stopRowClick,
  sameRow
} from "./overview-cells";
import { usePlanGates } from "./plan-gates";
import { useReferenceCheck } from "./reference-check";
import { referenceSources, type ReferenceSourceOption } from "./reference-shortcut";
import { ReferenceSourcePicker } from "./reference-source-picker";
import { managerActions } from "./resource-rows";
import { AccessInsightsSheet } from "./row-actions/access-insights-sheet";
import { AddValueSheet } from "./row-actions/add-value-sheet";
import { CommentForm, MetadataForm, ReminderSheet, TagForm } from "./row-actions/annotations";
import { ConfirmDependentsDialog } from "./row-actions/confirm-dependents-dialog";
import { EditSecretSheet } from "./row-actions/edit-secret-sheet";
import { ReferencesDialog, useDependents } from "./row-actions/references-dialog";
import { RenameSecretDialog } from "./row-actions/rename-secret-dialog";
import { ShareSecretSheet } from "./row-actions/share-secret-sheet";
import type { SecretUpdate, TargetOutcome, TargetUpdate } from "./row-actions/types";
import { VersionHistorySheet } from "./row-actions/version-history-sheet";
import { hasReference, ReferenceEditor, ReferenceText, ResolvedValue } from "./secret-references";

import styles from "./overview.module.css";

const mask = "••••••••••••••••";
const overlayOf = (secret: Secret): KindOverlay | undefined => {
  if (secret.managedBy) return "rotation";
  if (secret.honeyToken) return "honey";
  return undefined;
};
export type SecretRowHandlers = {
  onCreateIn: (environment: string, key: string) => void;
  onSearchCommits: (environment: string, key: string) => void;
  onAddValue: (
    environment: string,
    key: string,
    value: string,
    onFieldError: (message: string) => void
  ) => Promise<boolean>;
  onDeleteTargets: (secrets: Secret[], mode?: "key") => void;
  onUpdate: SecretUpdate;
  onUpdateTargets: (updates: TargetUpdate[]) => Promise<TargetOutcome[]>;
  onCopySecret: (secret: Secret) => void;
  copySecretBlock?: string;
  onNavigate: (environment: string, path: string, key: string) => void;
  onRefresh: () => void;
  tagOptions: string[];
  tagFiltered: boolean;
  autoCapitalize: boolean;
  secretNames: string[];
  secretNameTaken: (name: string) => Promise<boolean>;
  onNameEdit: (secret: Secret, settle: () => Promise<boolean>) => () => void;
  onRename: (
    secrets: Secret[],
    name: string,
    onFieldError: (message: string) => void
  ) => Promise<boolean>;
};
type Overlay =
  | "edit"
  | "comment"
  | "tags"
  | "metadata"
  | "reminder"
  | "history"
  | "references"
  | "access"
  | "share"
  | "resolved";
const popovers: Overlay[] = ["comment", "tags", "metadata", "resolved"];
const popoverClass: Partial<Record<Overlay, string>> = {
  metadata: styles.metadataPopover,
  resolved: styles.resolvedPopover
};

const copy = async (
  value: string,
  done: string,
  failure: string,
  report: (message: string, tone: "ok" | "bad") => void,
  finish?: FlowFinish
) => {
  if (await copyText(value, failure)) {
    finish?.("clipboard-written");
    report(done, "ok");
  } else finish?.("failed");
};

type CopyTarget = "name" | "value";
type CopyEntryPoint = "cell-icon" | "row-menu";

function useTrackedCopy(ctx: RowContext) {
  const overviewAnalytics = useOverviewAnalytics();
  return (secret: Secret, target: CopyTarget, entryPoint: CopyEntryPoint, value: string) => {
    const pendingType = ctx.pending?.[secret.id];
    const finish = overviewAnalytics.start(
      { action: "copy", resourceType: "secret", source: "row" },
      {
        destination: "clipboard",
        countBucket: "1",
        provenance: pendingType === "create" || pendingType === "update" ? "pending" : "committed",
        copyTarget: target,
        copyEntryPoint: entryPoint
      }
    );
    return target === "name"
      ? copy(
          value,
          `Copied the name ${value}.`,
          "Could not copy the name. Check clipboard permissions.",
          ctx.report,
          finish
        )
      : copy(
          value,
          `Copied ${secret.name}.`,
          `Could not copy ${secret.name}. Check clipboard permissions.`,
          ctx.report,
          finish
        );
  };
}

function CopyCellButton({
  label,
  tooltip,
  onCopy
}: {
  label: string;
  tooltip: string;
  onCopy: () => void;
}) {
  return (
    <span className={styles.copySlot}>
      <Tooltip content={tooltip}>
        <Button
          variant="ghost"
          size="icon-row"
          iconOnly
          tabIndex={-1}
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            event.stopPropagation();
            onCopy();
          }}
        >
          <Icon name="copy" />
          <span className="sr-only">{label}</span>
        </Button>
      </Tooltip>
    </span>
  );
}

const copyableValue = (secret: Secret) =>
  secret.value.status !== "unreadable" && readableValue(secret) !== "";

export function SecretValue({ secret, visible }: { secret?: Secret; visible: boolean }) {
  const [focused, setFocused] = useState(false);
  const loader = useValueLoader();
  const shown = visible || focused;
  const loading = secret?.value.status === "loading";
  useEffect(() => {
    if (secret && shown && loading) loader.request([secret]);
  }, [shown, loading, secret?.id, secret?.version]);
  if (!secret) return <span className={styles.subtle}>Not set in this environment</span>;
  const value = loading ? mask : readableValue(secret);
  if (value === undefined)
    return (
      <span className={styles.nameLine}>
        <Tooltip
          content={
            secret.value.status === "failed"
              ? secret.value.message
              : "You do not have access to view the current value."
          }
        >
          <span className={styles.hint}>
            <Icon icon={EyeOffIcon} label="Value hidden" />
          </span>
        </Tooltip>
        <code className={styles.value} data-masked>
          {mask}
        </code>
      </span>
    );
  return (
    <span
      className={styles.value}
      data-masked={(value !== "" && (!shown || loading)) || undefined}
      role="textbox"
      aria-readonly
      tabIndex={0}
      aria-label={`Value of ${secret.name}, focus to reveal`}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
    >
      {value === "" && <span className={styles.emptyValue}>Empty</span>}
      {value !== "" && (shown && !loading ? <ReferenceText value={value} scope={secret} /> : mask)}
    </span>
  );
}

type InlineSave = (value: string, onFieldError: (message: string) => void) => Promise<boolean>;

function useFocusAtEnd() {
  const field = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const element = field.current;
    if (!element) return;
    element.focus();
    element.setSelectionRange(element.value.length, element.value.length);
  }, []);
  return field;
}

function InlineEditor({
  label,
  scope,
  initial,
  placeholder,
  saveLabel,
  undoLabel,
  dirtyFromStart,
  draft: restored,
  unsaved,
  onSave,
  onCancel,
  idle,
  sources,
  compact,
  focusRequest,
  ignoreCleanEnter
}: {
  label: string;
  scope: Scope;
  initial: string;
  placeholder?: string;
  saveLabel: string;
  undoLabel: string;
  dirtyFromStart?: boolean;
  draft?: string;
  unsaved?: {
    key: string;
    change: (draft: string) => UnsavedChange;
    settle: (committed: UnsavedChange, draft: string) => void;
  };
  onSave: InlineSave;
  onCancel: () => void;
  idle?: ReactNode;
  sources?: ReferenceSourceOption[];
  compact?: boolean;
  focusRequest?: number;
  ignoreCleanEnter?: boolean;
}) {
  useRequestBreadth(true);
  const [draft, setDraft] = useState(restored ?? initial);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const field = useFocusAtEnd();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const registry = useUnsavedEditsState()?.registry;
  useEffect(() => {
    if (focusRequest) field.current?.focus();
  }, [focusRequest]);
  const dirty = dirtyFromStart || draft !== initial;
  useOpenEdit(dirty && !saving, { survivesEnvironmentSwitch: Boolean(registry && unsaved) });
  const { committing, release } = useUnsavedEdit(unsaved?.key, dirty && !saving, {
    getChanges: () => (unsaved ? [unsaved.change(draft)] : []),
    settle: ([committed]) => {
      if (!unsaved || !committed) return;
      if (committed.secretValue === draft) release();
      unsaved.settle(committed, draft);
    },
    discard: () => {
      release();
      onCancel();
    }
  });
  const cancel = () => {
    release();
    onCancel();
  };
  const save = () => {
    if (saving || committing) return;
    const submitted = unsaved?.change(draft);
    setSaving(true);
    onSave(draft, setError)
      .catch(() => false)
      .then((ok) => {
        if (!ok && submitted && !mounted.current) registry?.holdDrafts([submitted]);
      })
      .finally(() => setSaving(false));
  };
  const pick = (value: string) => {
    setDraft(value);
    setError("");
    requestAnimationFrame(() => field.current?.focus());
  };
  const control = {
    readOnly: saving || committing,
    className: styles.inlineInput,
    "aria-invalid": Boolean(error) || undefined,
    "aria-label": label,
    placeholder,
    autoComplete: "off",
    spellCheck: false
  };
  return (
    <div
      ref={root}
      className={styles.inlineEdit}
      data-invalid={error ? "" : undefined}
      data-stacked={compact || undefined}
      data-dirty={dirty || undefined}
    >
      <ReferenceEditor
        ref={field}
        value={draft}
        scope={scope}
        multiline
        onValueChange={(next) => {
          setDraft(next);
          setError("");
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter" && !event.shiftKey && (dirty || ignoreCleanEnter)) {
            event.preventDefault();
            if (dirty) save();
          }
          if (event.key === "Escape") {
            event.preventDefault();
            cancel();
          }
        }}
        onBlur={(event) => {
          const next = event.relatedTarget as HTMLElement | null;
          if (dirty || root.current?.contains(next) || next?.closest("[role=menu]")) return;
          onCancel();
        }}
      >
        {(editor) => <Textarea {...editor} {...control} rows={1} />}
      </ReferenceEditor>
      {dirty ? (
        <span className={styles.quickActions}>
          <Button
            variant="ghost"
            size="xs"
            disabledReason={committing ? "Wait for pending changes to save" : undefined}
            onClick={cancel}
          >
            {undoLabel}
          </Button>
          <Button
            size="xs"
            loading={saving}
            disabledReason={committing ? "Wait for pending changes to save" : undefined}
            onClick={save}
          >
            {saveLabel}
          </Button>
        </span>
      ) : (
        (idle ??
        (sources?.length ? (
          <ReferenceSourcePicker
            sources={sources}
            compact={compact}
            onPick={pick}
            onEscape={cancel}
          />
        ) : undefined))
      )}
      {error && (
        <span role="alert" className={styles.fieldError}>
          {error}
        </span>
      )}
    </div>
  );
}

function Indicators({ secret }: { secret: Secret }) {
  if (!secret.skipMultilineEncoding) return null;
  return (
    <TableRowIndicators>
      <Tooltip content="Multi-line encoding disabled">
        <span className={styles.hint}>
          <Icon icon={WrapTextIcon} label="Multi-line encoding disabled" />
        </span>
      </Tooltip>
    </TableRowIndicators>
  );
}

const pendingSecretActions: Record<PendingType, ProjectPermissionSecretActions> = {
  create: ProjectPermissionSecretActions.Create,
  update: ProjectPermissionSecretActions.Edit,
  delete: ProjectPermissionSecretActions.Delete
};

type Annotation = "comment" | "tags" | "metadata";

export function Annotations({
  secret,
  onOpen
}: {
  secret: Pick<Secret, "name" | "comment" | "tags" | "metadata">;
  onOpen: (overlay: Annotation, origin: HTMLElement) => void;
}) {
  const marks = [
    secret.comment && {
      overlay: "comment",
      icon: MessageSquareIcon,
      label: "View comment",
      hint: secret.comment
    },
    secret.tags.length > 0 && {
      overlay: "tags",
      icon: TagsIcon,
      label: "View tags",
      hint: secret.tags.join(", ")
    },
    secret.metadata.length > 0 && {
      overlay: "metadata",
      icon: CodeXmlIcon,
      label: "View metadata",
      hint: `${secret.metadata.length} metadata entr${secret.metadata.length > 1 ? "ies" : "y"}`
    }
  ].filter(Boolean) as {
    overlay: Annotation;
    icon: typeof TagsIcon;
    label: string;
    hint: string;
  }[];
  if (!marks.length) return null;
  return (
    <span className={styles.annotations}>
      {marks.map((mark) => (
        <Tooltip key={mark.overlay} content={mark.hint}>
          <Button
            variant="ghost"
            size="icon-row"
            iconOnly
            data-annotation={mark.overlay}
            onClick={(event) => {
              event.stopPropagation();
              onOpen(mark.overlay, event.currentTarget);
            }}
          >
            <Icon icon={mark.icon} />
            <span className="sr-only">{`${mark.label} for ${secret.name}`}</span>
          </Button>
        </Tooltip>
      ))}
    </span>
  );
}

export type AnnotationKind = Annotation | "reminder";

export function AnnotateMenu({
  ref,
  label,
  annotations,
  tagsBlock,
  reminderBlock,
  revealed,
  onOpenChange,
  onChoose,
  ...rest
}: {
  ref?: Ref<HTMLSpanElement>;
  label: string;
  annotations: Pick<Secret, "comment" | "tags" | "metadata"> & { reminder?: unknown };
  tagsBlock?: string;
  reminderBlock?: string;
  revealed?: boolean;
  onOpenChange?: (open: boolean) => void;
  onChoose: (kind: AnnotationKind | undefined, origin: HTMLElement | null) => void;
}) {
  const chosen = useRef<AnnotationKind>(undefined);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <span
      ref={ref}
      className={styles.annotateSlot}
      data-revealed={revealed || open || undefined}
      {...rest}
    >
      <DropdownMenu
        open={open}
        onOpenChange={(next) => {
          if (next) chosen.current = undefined;
          setOpen(next);
          onOpenChange?.(next);
        }}
      >
        <Tooltip content="Annotate">
          <DropdownMenuTrigger asChild>
            <Button
              ref={trigger}
              variant="ghost"
              size="icon-row"
              iconOnly
              tabIndex={-1}
              onClick={(event) => event.stopPropagation()}
            >
              <Icon icon={PencilLineIcon} />
              <span className="sr-only">{`Annotate ${label}`}</span>
            </Button>
          </DropdownMenuTrigger>
        </Tooltip>
        <DropdownMenuContent
          align="start"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            onChoose(chosen.current, trigger.current);
          }}
        >
          <DropdownMenuLabel>Annotate</DropdownMenuLabel>
          <DropdownMenuItem
            onSelect={() => {
              chosen.current = "comment";
            }}
          >
            <Icon icon={MessageSquareIcon} />
            {annotations.comment ? "Edit comment" : "Add comment"}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabledReason={tagsBlock}

            onSelect={() => {
              chosen.current = "tags";
            }}
          >
            <Icon name="tag" />
            {annotations.tags.length ? "Edit tags" : "Add tags"}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabledReason={reminderBlock}

            onSelect={() => {
              chosen.current = "reminder";
            }}
          >
            <Icon icon={BellIcon} />
            {annotations.reminder ? "Edit reminder" : "Add reminder"}
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => {
              chosen.current = "metadata";
            }}
          >
            <Icon icon={CodeXmlIcon} />
            {annotations.metadata.length ? "Edit metadata" : "Add metadata"}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  );
}

// TODO: replace with Cipher's inline editable cell once it ships; Cipher has none yet.
function CellEditor({
  label,
  initial,
  scope,
  multiline,
  placeholder,
  transform,
  validate,
  onCommit,
  onDone,
  onEdit,
  holdCommit,
  onDraftChange
}: {
  label: string;
  initial: string;
  scope: Scope;
  multiline?: boolean;
  placeholder?: string;
  transform?: (value: string) => string;
  validate?: (value: string) => string | undefined | Promise<string | undefined>;
  onCommit: (value: string) => void;
  onDone: () => void;
  onEdit?: (settle: () => Promise<boolean>) => () => void;
  holdCommit?: (value: string) => boolean;
  onDraftChange?: () => void;
}) {
  useRequestBreadth(Boolean(multiline));
  const [draft, setDraft] = useState(initial);
  const [error, setError] = useState("");
  const field = useFocusAtEnd();
  const attempt = useRef(0);
  const settled = useRef<Promise<boolean> | boolean>(true);
  const whenSettled = useCallback(async () => {
    const latest = settled.current;
    const accepted = await latest;
    return latest === settled.current ? accepted : settled.current;
  }, []);
  useEffect(() => onEdit?.(whenSettled), [onEdit, whenSettled]);
  useOpenEdit((multiline ? draft : draft.trim()) !== initial, { settle: whenSettled });
  const settle = async () => {
    const next = multiline ? draft : draft.trim();
    if (next === initial) {
      onDone();
      return true;
    }
    attempt.current += 1;
    const { current: started } = attempt;
    const problem = await validate?.(next);
    if (started !== attempt.current) return false;
    if (problem) {
      setError(problem);
      return false;
    }
    if (holdCommit?.(next)) return false;
    onCommit(next);
    onDone();
    return true;
  };
  const finish = () => {
    settled.current = settle();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      finish();
    }
    if (isSaveShortcut(event)) finish();
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      attempt.current += 1;
      settled.current = true;
      onDone();
    }
  };
  const change = (value: string) => {
    attempt.current += 1;
    settled.current = false;
    setDraft(transform ? transform(value) : value);
    setError("");
    onDraftChange?.();
  };
  return (
    <div className={styles.inlineEdit} data-invalid={error ? "" : undefined}>
      {multiline ? (
        <ReferenceEditor
          ref={field}
          value={draft}
          scope={scope}
          multiline
          onValueChange={change}
          onKeyDown={onKeyDown}
          onBlur={finish}
        >
          {(control) => (
            <Textarea
              {...control}
              rows={1}
              className={styles.inlineInput}
              aria-invalid={Boolean(error) || undefined}
              aria-label={label}
              placeholder={placeholder}
              autoComplete="off"
              spellCheck={false}
            />
          )}
        </ReferenceEditor>
      ) : (
        <NameField
          ref={field}
          value={draft}
          aria-invalid={Boolean(error) || undefined}
          aria-label={label}
          placeholder={placeholder}
          onValueChange={change}
          onKeyDown={onKeyDown}
          onBlur={finish}
        />
      )}
      {error && (
        <span role="alert" className={styles.fieldError}>
          {error}
        </span>
      )}
    </div>
  );
}

function DependentsCellEditor({
  secret,
  ...editor
}: ComponentProps<typeof CellEditor> & { secret: Secret }) {
  const { dependents, isPending } = useDependents(secret);
  const [held, setHeld] = useState<string>();
  const { onCommit, onDone } = editor;
  useEffect(() => {
    if (held === undefined || isPending || dependents.length) return;
    onCommit(held);
    onDone();
  }, [held, isPending, dependents.length, onCommit, onDone]);
  return (
    <>
      <CellEditor
        {...editor}
        holdCommit={(value) => {
          if (!isPending && !dependents.length) return false;
          setHeld(value);
          return true;
        }}
        onDraftChange={() => setHeld(undefined)}
      />
      <ConfirmDependentsDialog
        open={held !== undefined && !isPending && dependents.length > 0}
        dependents={dependents}
        onOpenChange={(open) => {
          if (!open) setHeld(undefined);
        }}
        onConfirm={() => {
          if (held === undefined) return;
          editor.onCommit(held);
          editor.onDone();
        }}
      />
    </>
  );
}

// TODO: replace with Cipher's inline editable cell once it ships; Cipher has none yet.
function EditableCell({
  canEdit,
  load,
  editor,
  dependentsOf,
  trailing,
  children,
  ...cell
}: Omit<ComponentProps<typeof TableCell>, "onClick"> & {
  canEdit: boolean;
  load: () => Promise<string | undefined>;
  editor: Omit<ComponentProps<typeof CellEditor>, "initial" | "onDone">;
  dependentsOf?: Secret;
  trailing?: ReactNode;
}) {
  const [initial, setInitial] = useState<string>();
  const begin = async () => {
    if (!canEdit || initial !== undefined) return;
    const loaded = await load();
    if (loaded !== undefined) setInitial(loaded);
  };
  return (
    <TableCell
      {...cell}
      data-editable={canEdit || undefined}
      tabIndex={canEdit && initial === undefined ? 0 : undefined}
      onClick={() => begin()}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key !== "Enter" && event.key !== "F2") return;
        event.preventDefault();
        begin();
      }}
    >
      <div className={styles.nameLine}>
        {initial === undefined && children}
        {initial !== undefined && dependentsOf && (
          <DependentsCellEditor
            {...editor}
            secret={dependentsOf}
            initial={initial}
            onDone={() => setInitial(undefined)}
          />
        )}
        {initial !== undefined && !dependentsOf && (
          <CellEditor {...editor} initial={initial} onDone={() => setInitial(undefined)} />
        )}
        {trailing}
      </div>
    </TableCell>
  );
}

const canEditInline = (secret: Secret, ctx: RowContext) => {
  const pendingType = ctx.pending?.[secret.id];
  const denied = ctx.blockFor?.(
    ProjectPermissionSub.Secrets,
    pendingType === "create"
      ? ProjectPermissionSecretActions.Create
      : ProjectPermissionSecretActions.Edit,
    {
      environment: secret.environment,
      secretPath: secret.path,
      secretName: secret.name,
      secretTags: ["*"]
    },
    "edit this secret"
  );
  return (
    !ctx.writeBlock &&
    !denied &&
    !secret.honeyToken &&
    !secret.managedBy &&
    pendingType !== "delete"
  );
};

const EDIT_DENIED = "You don't have permission to edit this secret.";

type DrawerTools = {
  actions: ReactNode;
  readOnlyReason?: string;
  tagsBlock?: string;
  canCreateTags: boolean;
};

function SecretActionsRow({
  secret,
  ctx,
  handlers,
  onAddOverride,
  open,
  origin,
  setOpen,
  row,
  renderDrawer,
  children
}: {
  secret: Secret;
  ctx: RowContext;
  handlers: SecretRowHandlers;
  onAddOverride: () => void;
  open: Overlay | undefined;
  origin?: HTMLElement;
  setOpen: (overlay: Overlay | undefined, origin?: HTMLElement) => void;
  row?: ComponentProps<typeof TableRow> & { [key: `data-${string}`]: unknown };
  renderDrawer?: (tools: DrawerTools) => ReactNode;
  children?: ReactNode;
}) {
  const pending = useRef<() => void>(undefined);
  const rowRef = useRef<HTMLTableRowElement>(null);
  const actions = useRef<HTMLDivElement>(null);
  const drawerMenu = useRef<HTMLButtonElement>(null);
  const [seen, setSeen] = useState<Overlay[]>([]);
  if (open && !seen.includes(open)) setSeen([...seen, open]);
  const overviewAnalytics = useOverviewAnalytics();
  const trackedCopy = useTrackedCopy(ctx);
  const editSession = useRef<FlowSession>(undefined);
  useEffect(() => {
    const session = editSession;
    return () => session.current?.cancel();
  }, []);
  const annotationSession = useRef<{
    type: AnnotationKind;
    entryPoint: "name-cell-icon" | "annotate-menu";
  }>(undefined);
  const annotationValue = (
    type: AnnotationKind,
    from: Partial<Pick<Secret, AnnotationKind>> = secret
  ) => JSON.stringify(type === "reminder" ? (from.reminder ?? null) : (from[type] ?? null));
  const isEmptyAnnotation = (
    type: AnnotationKind,
    from: Partial<Pick<Secret, AnnotationKind>> = secret
  ) => {
    if (type === "comment") return !from.comment;
    if (type === "reminder") return !from.reminder;
    return !from[type]?.length;
  };
  const reportAnnotation = (
    session: NonNullable<typeof annotationSession.current>,
    saved?: Partial<Pick<Secret, AnnotationKind>>,
    savedPhase: "submitted" | "staged" = "submitted"
  ) => {
    const change =
      saved &&
      session.type in saved &&
      annotationValue(session.type, saved) !== annotationValue(session.type)
        ? annotationChange(isEmptyAnnotation(session.type), isEmptyAnnotation(session.type, saved))
        : undefined;
    overviewAnalytics.annotation({
      annotationType: session.type,
      entryPoint: session.entryPoint,
      phase: change ? savedPhase : "canceled",
      change
    });
  };
  const closeAnnotation = (saved?: Partial<Pick<Secret, AnnotationKind>>) => {
    const session = annotationSession.current;
    if (!session) return;
    annotationSession.current = undefined;
    reportAnnotation(session, saved);
  };
  const annotationOpen =
    open === "comment" || open === "tags" || open === "metadata" || open === "reminder"
      ? open
      : undefined;
  useEffect(() => {
    if (annotationSession.current?.type === annotationOpen) return;
    closeAnnotation();
    if (!annotationOpen) return;
    annotationSession.current = {
      type: annotationOpen,
      entryPoint: origin?.hasAttribute("data-annotation") ? "name-cell-icon" : "annotate-menu"
    };
    overviewAnalytics.annotation({
      annotationType: annotationOpen,
      entryPoint: annotationSession.current.entryPoint,
      phase: "opened"
    });
  }, [annotationOpen]);
  useEffect(() => () => closeAnnotation(), []);
  const loader = useValueLoader();
  const adapter = useV4Adapter("secrets");
  const createReminder = adapter.useCreateReminder(secret.id);
  const deleteReminder = adapter.useDeleteReminder(secret.id);
  const redactVersion = adapter.useRedactSecretVersion();
  useRequestBreadth(open === "references" || open === "edit");
  const value = readableValue(secret);
  const unreadable = secret.value.status === "unreadable";
  const withValue = (run: (loaded: string) => void) => {
    if (value !== undefined) {
      run(value);
      return;
    }
    loader.ensure([secret]).then((values) => {
      const loaded =
        values[
          valueKey(secret.environment, secret.path, secret.name, false, secret.version, secret.id)
        ];
      if (typeof loaded === "string") run(loaded);
      else ctx.report(`Could not read ${secret.name}.`, "bad");
    });
  };
  const label = environmentLabel(secret.environment);
  const denied = (
    sub: ProjectPermissionSub,
    action: string,
    fields: Record<string, unknown> = {}
  ) =>
    ctx.blockFor?.(
      sub,
      action,
      {
        environment: secret.environment,
        secretPath: secret.path,
        secretName: secret.name,
        secretTags: ["*"],
        ...fields
      },
      action
    )
      ? "Access denied"
      : undefined;
  const describeDenied = (secretTags: string[]) =>
    denied(ProjectPermissionSub.Secrets, ProjectPermissionSecretActions.DescribeSecret, {
      secretTags
    }) &&
    denied(ProjectPermissionSub.Secrets, ProjectPermissionSecretActions.DescribeAndReadValue, {
      secretTags
    })
      ? "You need permission to view this secret"
      : undefined;
  const editDenied = denied(ProjectPermissionSub.Secrets, ProjectPermissionSecretActions.Edit);
  const canEdit = !ctx.writeBlock && !editDenied;
  const tagsDenied = denied(ProjectPermissionSub.Tags, ProjectPermissionActions.Read)
    ? "You need permission to view tags"
    : undefined;
  const canCreateTags = !denied(ProjectPermissionSub.Tags, ProjectPermissionActions.Create);
  const historyDenied = denied(ProjectPermissionSub.Commits, ProjectPermissionActions.Read)
    ? "You need permission to view version history"
    : undefined;
  const pendingType = ctx.pending?.[secret.id];
  const pendingSaveBlock =
    pendingType && denied(ProjectPermissionSub.Secrets, pendingSecretActions[pendingType]);
  let overrideBlock =
    secret.override !== undefined ? "Override already exists" : describeDenied(["*"]);
  if (ctx.mobile && pendingType === "create")
    overrideBlock = "Commit the secret to add an override";
  const openRef = useRef(open);
  useEffect(() => {
    openRef.current = open;
  }, [open]);
  const update: SecretUpdate = (target, patch, feedback) => {
    const session = annotationSession.current;
    annotationSession.current = undefined;
    let phase: "submitted" | "staged" = "submitted";
    return handlers
      .onUpdate(target, patch, feedback, undefined, {
        immediate: true,
        keepDraft: true,
        onStaged: () => {
          phase = "staged";
        }
      })
      .then((ok) => {
        if (session) reportAnnotation(session, patch, phase);
        if (openRef.current !== open) return ok;
        if (ok) setOpen(undefined);
        else annotationSession.current = session;
        return ok;
      });
  };
  let editBlock = ctx.writeBlock ?? editDenied;
  if (secret.honeyToken)
    editBlock = "Honey token secrets are managed by Infisical and can't be edited";
  if (secret.managedBy)
    editBlock = "Rotated secrets are managed by their secret rotation and can't be edited";
  let readOnlyReason = editBlock && !ctx.writeBlock && editDenied ? EDIT_DENIED : editBlock;
  if (pendingType === "create")
    readOnlyReason = ctx.writeBlock ?? (pendingSaveBlock && EDIT_DENIED);
  if (pendingType === "delete")
    readOnlyReason = "Marked for deletion. Discard the pending change to edit this secret.";
  let deleteBlock =
    ctx.writeBlock ?? denied(ProjectPermissionSub.Secrets, ProjectPermissionSecretActions.Delete);
  if (secret.honeyToken) deleteBlock = "Cannot delete honey token secret";
  if (secret.managedBy) deleteBlock = "Cannot delete rotated secret";
  let copyBlock: string | undefined;
  if (unreadable) copyBlock = "You need permission to read this value";
  else if (value === "") copyBlock = "No secret value";
  let { copySecretBlock } = handlers;
  if (secret.honeyToken) copySecretBlock = "Cannot copy honey token secret";
  if (secret.managedBy) copySecretBlock = "Cannot copy rotated secret";
  copySecretBlock ??= describeDenied(secret.tags);
  let resolvedBlock: string | undefined;
  if (unreadable) resolvedBlock = "You need permission to read this value";
  else if (pendingType) resolvedBlock = "Save pending changes to view resolved value";
  else if (value !== undefined && !hasReference(value)) resolvedBlock = "No references to resolve";
  let referencesBlock: string | undefined;
  if (unreadable) referencesBlock = "You need permission to read this value";
  else if (value === "") referencesBlock = "Create secret to view references";
  const popover = open && popovers.includes(open) ? open : undefined;
  const anchored = Boolean(popover && origin);
  const anchor = {
    get current() {
      if (!popover || !origin) return actions.current;
      if (origin.isConnected) return origin;
      return (
        rowRef.current?.querySelector<HTMLElement>(`[data-annotation="${popover}"]`) ??
        actions.current
      );
    }
  };
  const later = (action: () => void) => () => {
    pending.current = action;
  };
  const { guard } = usePlanGates();
  const select = (overlay: Overlay) =>
    later(() =>
      overlay === "share" || overlay === "references"
        ? withValue(() => setOpen(overlay))
        : setOpen(overlay)
    );
  const saved = (title: string) => ({ title });
  let managerKind: SecretManager["kind"] | undefined;
  if (secret.managedBy) managerKind = "rotation";
  else if (secret.honeyToken) managerKind = "honey";
  const manager =
    managerKind && ctx.managers?.[managerKey(managerKind, secret.environment, secret.name)];
  const managed = manager ? managerActions(manager, ctx) : undefined;
  const managerLabel = managerKind === "rotation" ? "Secret rotation" : "Honey token";
  const managerMissing = `Its ${managerLabel.toLowerCase()} isn't in this list. Clear the search or check the other pages.`;
  const rotateAction: RowAction = managed?.inline[0] ?? {
    label: "Rotate secret",
    icon: "sync",
    disabledReason: managerMissing,
    onSelect: () => undefined
  };
  const managerMenu = managerKind && (
    <>
      <DropdownMenuSeparator />
      {!manager && (
        <DropdownMenuItem disabledReason={managerMissing}>
          <ResourceKindIcon kind={managerKind} />
          {managerLabel}
        </DropdownMenuItem>
      )}
      {managed && ctx.mobile && (
        <>
          <DropdownMenuLabel>{managerLabel}</DropdownMenuLabel>
          {managed.inline.map((action) => (
            <DropdownMenuItem
              key={action.label}
              disabledReason={action.disabledReason}
              onSelect={action.onSelect}
            >
              <Icon
                {...(typeof action.icon === "string"
                  ? { name: action.icon }
                  : { icon: action.icon })}
              />
              {action.label}
            </DropdownMenuItem>
          ))}
          {managed.menu}
        </>
      )}
      {managed && !ctx.mobile && (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <ResourceKindIcon kind={managerKind} />
            {managerLabel}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent>{managed.menu}</DropdownMenuSubContent>
        </DropdownMenuSub>
      )}
    </>
  );
  const editValueAction: RowAction = {
    label: "Edit value",
    icon: EditIcon,
    disabledReason: editBlock,
    onSelect: () =>
      withValue(() => {
        editSession.current ??= overviewAnalytics.open({
          action: "update",
          resourceType: "secret",
          source: "row"
        });
        setOpen("edit");
      })
  };
  const rowActions: RowActionProps = {
    label: ctx.single ? secret.name : `${secret.name} in ${label}`,
    inline: [managerKind === "rotation" ? rotateAction : editValueAction],
    menu: (
      <>
        <PendingMenuItems id={secret.id} ctx={ctx} saveBlock={pendingSaveBlock} />
        {!ctx.mobile && (
          <DropdownMenuItem
            disabledReason={copyBlock}
            onSelect={() => withValue((loaded) => trackedCopy(secret, "value", "row-menu", loaded))}
          >
            <Icon name="copy" />
            Copy value
          </DropdownMenuItem>
        )}
        {ctx.single && (
          <DropdownMenuItem onSelect={() => trackedCopy(secret, "name", "row-menu", secret.name)}>
            <Icon name="copy" />
            Copy secret name
          </DropdownMenuItem>
        )}
        {(ctx.single || !ctx.mobile || pendingType) && <DropdownMenuSeparator />}
        {ctx.mobile ? (
          <DropdownMenuItem
            disabledReason={
              pendingType === "create" ? "Commit the secret to add a reminder" : undefined
            }
            onSelect={select("reminder")}
          >
            <Icon icon={BellIcon} />
            {secret.reminder ? "View reminder" : "Add reminder"}
          </DropdownMenuItem>
        ) : (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <Icon icon={PencilLineIcon} />
              Annotate
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuItem onSelect={select("comment")}>
                <Icon icon={MessageSquareIcon} />
                {secret.comment ? "View comment" : "Add comment"}
              </DropdownMenuItem>
              <DropdownMenuItem
                disabledReason={tagsDenied}

                onSelect={select("tags")}
              >
                <Icon name="tag" />
                {secret.tags.length ? "View tags" : "Add tags"}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={select("reminder")}>
                <Icon icon={BellIcon} />
                {secret.reminder ? "View reminder" : "Add reminder"}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={select("metadata")}>
                <Icon icon={CodeXmlIcon} />
                {secret.metadata.length ? "View metadata" : "Add metadata"}
              </DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Insights</DropdownMenuLabel>
        <DropdownMenuItem
          disabledReason={resolvedBlock}

          onSelect={later(() =>
            withValue((loaded) =>
              hasReference(loaded)
                ? setOpen("resolved")
                : ctx.report(`${secret.name} has no references to resolve.`, "ok")
            )
          )}
        >
          <Icon name="braces" />
          View resolved value
        </DropdownMenuItem>
        <DropdownMenuItem
          disabledReason={referencesBlock}

          onSelect={select("references")}
        >
          <Icon icon={WorkflowIcon} />
          Secret references
        </DropdownMenuItem>
        <DropdownMenuItem
          disabledReason={historyDenied}

          onSelect={select("history")}
        >
          <Icon name="history" />
          Version history
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={later(() => guard("accessInsights", () => setOpen("access")))}>
          <Icon icon={UsersIcon} />
          View access
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Manage</DropdownMenuLabel>
        {!ctx.mobile && (
          <DropdownMenuCheckboxItem
            checked={Boolean(secret.skipMultilineEncoding)}
            disabled={!canEdit}
            description={ctx.writeBlock ?? editDenied}
            onCheckedChange={() =>
              handlers.onUpdate(
                secret,
                { skipMultilineEncoding: !secret.skipMultilineEncoding },
                saved(
                  `Multi-line encoding ${secret.skipMultilineEncoding ? "disabled" : "enabled"}`
                ),
                undefined,
                { immediate: true, keepDraft: true }
              )
            }
          >
            <Icon icon={WrapTextIcon} />
            Multi-line encoding
          </DropdownMenuCheckboxItem>
        )}
        <DropdownMenuItem
          disabledReason={overrideBlock}

          onSelect={later(onAddOverride)}
        >
          <Icon icon={GitBranchIcon} />
          Add override
        </DropdownMenuItem>
        <DropdownMenuItem
          disabledReason={unreadable ? "You need permission to read this value" : undefined}

          onSelect={select("share")}
        >
          <Icon icon={ForwardIcon} />
          Share secret
        </DropdownMenuItem>
        <DropdownMenuItem
          disabledReason={copySecretBlock}

          onSelect={() => handlers.onCopySecret(secret)}
        >
          <Icon icon={CopyPlusIcon} />
          Copy to environment
        </DropdownMenuItem>
        {managerMenu}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          variant="destructive"
          disabledReason={deleteBlock}

          onSelect={() => handlers.onDeleteTargets([secret])}
        >
          <Icon name="trash" />
          Delete secret
        </DropdownMenuItem>
      </>
    )
  };
  const overlays = (
    <>
      {open === "edit" && (
        <EditSecretSheet
          secret={secret}
          environmentLabel={label}
          tagOptions={handlers.tagOptions}
          title={ctx.single ? undefined : "Edit value"}
          saveLabel={ctx.single ? undefined : "Save"}
          onClose={() => {
            editSession.current?.cancel();
            editSession.current = undefined;
            setOpen(undefined);
          }}
          canCreateTags={canCreateTags}
          onSave={(patch) => {
            editSession.current = undefined;
            return handlers
              .onUpdate(
                secret,
                patch,
                saved(ctx.single ? `Updated ${secret.name}` : `Updated ${secret.name} in ${label}`),
                undefined,
                { immediate: true }
              )
              .then((ok) => {
                if (ok) setOpen(undefined);
                return ok;
              });
          }}
        />
      )}
      {open === "reminder" && (
        <ReminderSheet
          open
          secretId={secret.id}
          projectId={secret.project}
          secretName={secret.name}
          environmentLabel={label}
          reminder={secret.reminder}
          canEdit={canEdit}
          onOpenChange={(next) => {
            if (!next) setOpen(undefined);
          }}
          onSave={(reminder, channels) => {
            closeAnnotation({ reminder });
            const request = reminder
              ? createReminder.mutateAsync({
                  secretId: secret.id,
                  message: reminder.message,
                  repeatDays: reminder.repeatDays ?? null,
                  fromDate: reminder.fromDate ? new Date(reminder.fromDate) : null,
                  nextReminderDate: reminder.nextReminderDate
                    ? new Date(reminder.nextReminderDate)
                    : null,
                  channels
                })
              : deleteReminder.mutateAsync({
                  secretId: secret.id,
                  reminderId: secret.reminder?.id ?? ""
                });
            return request.then(
              () => {
                setOpen(undefined);
                handlers.onRefresh();
                ctx.report(
                  reminder
                    ? `${secret.reminder ? "Updated" : "Created"} the reminder on ${secret.name}.`
                    : `Deleted the reminder on ${secret.name}.`,
                  "ok"
                );
              },
              (error) => {
                failed(
                  reminder ? "Failed to save the reminder" : "Failed to delete the reminder",
                  error
                );
              }
            );
          }}
        />
      )}
      {seen.includes("history") && (
        <VersionHistorySheet
          open={open === "history"}
          secret={secret}
          environmentLabel={label}
          canRead={!unreadable}
          editBlock={editBlock}
          onOpenChange={(next) => setOpen(next ? "history" : undefined)}
          onCopy={(version) =>
            copy(
              version,
              "Version value copied to clipboard",
              "Could not copy the value. Check clipboard permissions.",
              ctx.report
            )
          }
          onRestore={(version, restored) =>
            handlers.onUpdate(
              secret,
              { value: version.redacted ? "" : restored },
              saved(`Restored ${secret.name} to version ${version.version}`),
              undefined,
              { immediate: true }
            )
          }
          onRedact={(version) =>
            redactVersion.mutateAsync({ versionId: version.id ?? "", secretId: secret.id }).then(
              () => ctx.report(`Redacted version ${version.version} of ${secret.name}.`, "ok"),
              (error) => failed("Failed to redact the version", error)
            )
          }
        />
      )}
      {open === "references" && (
        <ReferencesDialog
          open
          secret={secret}
          onOpenChange={(next) => setOpen(next ? "references" : undefined)}
          onNavigate={handlers.onNavigate}
        />
      )}
      {seen.includes("access") && (
        <AccessInsightsSheet
          open={open === "access"}
          secret={secret}
          environmentLabel={label}
          onOpenChange={(next) => setOpen(next ? "access" : undefined)}
        />
      )}
      {seen.includes("share") && (
        <ShareSecretSheet
          open={open === "share"}
          value={value ?? ""}
          onOpenChange={(next) => setOpen(next ? "share" : undefined)}
        />
      )}
    </>
  );
  const runLater = (event: Event) => {
    const run = pending.current;
    pending.current = undefined;
    if (!run) return;
    event.preventDefault();
    run();
  };
  if (renderDrawer)
    return (
      <>
        {renderDrawer({
          readOnlyReason,
          tagsBlock: tagsDenied,
          canCreateTags,
          actions: (
            <Popover
              open={popover === "resolved"}
              onOpenChange={(next) => {
                if (!next) setOpen(undefined);
              }}
            >
              <DrawerMenu ref={drawerMenu} label={rowActions.label} onCloseAutoFocus={runLater}>
                {rowActions.menu}
              </DrawerMenu>
              <PopoverAnchor virtualRef={drawerMenu} />
              <PopoverContent align="end" className={popoverClass.resolved}>
                <ResolvedValue secret={secret} />
              </PopoverContent>
            </Popover>
          )
        })}
        {overlays}
      </>
    );
  return (
    <RowContextMenu {...rowActions}>
      <TableRow
        {...row}
        ref={rowRef}
        focused={Boolean(popover)}
        onFocus={(event) => {
          const run = pending.current;
          if (event.target !== event.currentTarget || !run) return;
          pending.current = undefined;
          run();
        }}
      >
        {children}
        <TableActionsCell slots={ROW_ACTION_SLOTS}>
          <Popover
            open={Boolean(popover)}
            onOpenChange={(next) => {
              if (!next) setOpen(undefined);
            }}
          >
            <RowActions
              ref={actions}
              lazy
              {...rowActions}
              menuLabel="More secret actions"
              onOpenChange={(next) => {
                if (next) pending.current = undefined;
              }}
              onMenuCloseAutoFocus={runLater}
            />
            <PopoverAnchor virtualRef={anchor} />
            <PopoverContent
              draggable
              align={anchored ? "start" : "end"}
              className={(popover && popoverClass[popover]) ?? styles.annotationPopover}
              onCloseAutoFocus={(event) => event.preventDefault()}
            >
              {popover === "comment" && (
                <CommentForm
                  comment={secret.comment}
                  canEdit={canEdit}
                  onClose={() => setOpen(undefined)}
                  onSave={(comment) =>
                    update(secret, { comment }, saved(`Updated the comment on ${secret.name}`))
                  }
                />
              )}
              {popover === "tags" && (
                <TagForm
                  tags={secret.tags}
                  options={handlers.tagOptions}
                  canEdit={canEdit}
                  canCreate={canCreateTags}
                  onClose={() => setOpen(undefined)}
                  onSave={(tags) =>
                    update(secret, { tags }, saved(`Updated tags on ${secret.name}`))
                  }
                />
              )}
              {popover === "resolved" && <ResolvedValue secret={secret} />}
              {popover === "metadata" && (
                <MetadataForm
                  metadata={secret.metadata}
                  canEdit={canEdit}
                  onClose={() => setOpen(undefined)}
                  onSave={(metadata) =>
                    update(secret, { metadata }, saved(`Updated metadata on ${secret.name}`))
                  }
                />
              )}
            </PopoverContent>
          </Popover>
          {overlays}
        </TableActionsCell>
      </TableRow>
    </RowContextMenu>
  );
}

function EnvironmentValueEditor({
  secret,
  label,
  initial,
  draft,
  onUpdate,
  onRebase,
  onDone
}: {
  secret: Secret;
  label: string;
  initial: string;
  draft?: string;
  onUpdate: SecretUpdate;
  onRebase: (value: string) => void;
  onDone: () => void;
}) {
  const { dependents, isPending } = useDependents(secret);
  const [held, setHeld] = useState<{
    value: string;
    onFieldError: (message: string) => void;
    resolve: (ok: boolean | Promise<boolean>) => void;
  }>();
  const commit: InlineSave = (value, onFieldError) =>
    onUpdate(secret, { value }, { title: `Updated ${secret.name} in ${label}` }, onFieldError).then(
      (ok) => {
        if (ok) onDone();
        return ok;
      }
    );
  const release = (confirmed: boolean) => {
    if (!held) return;
    setHeld(undefined);
    held.resolve(confirmed ? commit(held.value, held.onFieldError) : false);
  };
  useEffect(() => {
    if (held && !isPending && !dependents.length) release(true);
  }, [held, isPending, dependents.length]);
  return (
    <>
      <InlineEditor
        label={`Value of ${secret.name} in ${label}`}
        scope={secret}
        initial={initial}
        draft={draft}
        placeholder={secret.value.status === "unreadable" ? "Enter a new value" : "Secret value"}
        saveLabel="Save"
        undoLabel="Discard"
        unsaved={{
          key: draftKey(secret.project, secret.environment, secret.path, secret.name),
          change: (value) => ({
            projectId: secret.project,
            environment: secret.environment,
            secretPath: secret.path,
            secretKey: secret.name,
            secretValue: value,
            originalValue: initial,
            isCreate: false
          }),
          settle: (committed, value) =>
            committed.secretValue === value ? onDone() : onRebase(committed.secretValue)
        }}
        onCancel={onDone}
        onSave={(value, onFieldError) =>
          !isPending && !dependents.length
            ? commit(value, onFieldError)
            : new Promise((resolve) => {
                setHeld({ value, onFieldError, resolve });
              })
        }
      />
      <ConfirmDependentsDialog
        open={Boolean(held) && !isPending && dependents.length > 0}
        dependents={dependents}
        onOpenChange={(open) => {
          if (!open) release(false);
        }}
        onConfirm={() => release(true)}
      />
    </>
  );
}

function EnvironmentValueCell({
  secret,
  label,
  visible,
  ctx,
  onUpdate,
  onOpenSheet
}: {
  secret: Secret;
  label: string;
  visible: boolean;
  ctx: RowContext;
  onUpdate: SecretUpdate;
  onOpenSheet?: () => void;
}) {
  const [editing, setEditing] = useState<{ initial: string; draft?: string }>();
  const loader = useValueLoader();
  const trackedCopy = useTrackedCopy(ctx);
  const canEdit = canEditInline(secret, ctx);
  useHeldDraft(draftKey(secret.project, secret.environment, secret.path, secret.name), ([held]) => {
    if (held) setEditing({ initial: held.originalValue, draft: held.secretValue });
  });
  const begin = async () => {
    if (!canEdit || editing) return;
    if (onOpenSheet) {
      onOpenSheet();
      return;
    }
    const current = readableValue(secret);
    if (current !== undefined || secret.value.status === "unreadable") {
      setEditing({ initial: current ?? "" });
      return;
    }
    const values = await loader.ensure([secret]);
    const loaded =
      values[
        valueKey(secret.environment, secret.path, secret.name, false, secret.version, secret.id)
      ];
    if (typeof loaded === "string") setEditing({ initial: loaded });
    else ctx.report(`Could not read ${secret.name}.`, "bad");
  };
  const copyValue = async () => {
    const current = readableValue(secret);
    if (current !== undefined) {
      trackedCopy(secret, "value", "cell-icon", current);
      return;
    }
    const values = await loader.ensure([secret]);
    const loaded =
      values[
        valueKey(secret.environment, secret.path, secret.name, false, secret.version, secret.id)
      ];
    if (typeof loaded === "string") trackedCopy(secret, "value", "cell-icon", loaded);
    else ctx.report(`Could not read ${secret.name}.`, "bad");
  };
  return (
    <TableCell
      colSpan={2}
      className={styles.valueCell}
      data-editable={canEdit || undefined}
      tabIndex={canEdit && !editing ? 0 : undefined}
      onClick={() => begin()}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key !== "Enter" && event.key !== "F2") return;
        event.preventDefault();
        begin();
      }}
    >
      <div className={styles.nameLine}>
        {editing ? (
          <EnvironmentValueEditor
            secret={secret}
            label={label}
            initial={editing.initial}
            draft={editing.draft}
            onUpdate={onUpdate}
            onRebase={(value) => setEditing((current) => current && { ...current, initial: value })}
            onDone={() => setEditing(undefined)}
          />
        ) : (
          <>
            <SecretValue secret={secret} visible={visible} />
            {copyableValue(secret) && (
              <CopyCellButton
                label={`Copy the value of ${secret.name} in ${label}`}
                tooltip="Copy value"
                onCopy={copyValue}
              />
            )}
            <Indicators secret={secret} />
          </>
        )}
      </div>
    </TableCell>
  );
}

function MissingValueCell({
  scope,
  name,
  environment,
  block,
  editing,
  sources,
  seed,
  focus,
  compact,
  onEditingChange,
  onOpenSheet,
  onAdd
}: {
  scope: Scope;
  name: string;
  environment: { value: string; label: string };
  block?: string;
  editing: boolean;
  sources: ReferenceSourceOption[];
  seed?: { reference?: string; nonce: number };
  focus?: number;
  compact?: boolean;
  onEditingChange: (editing: boolean) => void;
  onOpenSheet?: () => void;
  onAdd: SecretRowHandlers["onAddValue"];
}) {
  const checkReference = useReferenceCheck();
  const [restored, setRestored] = useState<string>();
  const key = draftKey(scope.project, environment.value, scope.path, name);
  useHeldDraft(key, ([held]) => {
    if (!held) return;
    setRestored(held.secretValue);
    onEditingChange(true);
  });
  const stop = () => {
    setRestored(undefined);
    onEditingChange(false);
  };
  const canAdd = !block;
  const begin = () => {
    if (!canAdd || editing) return;
    if (onOpenSheet) onOpenSheet();
    else onEditingChange(true);
  };
  return (
    <TableCell
      colSpan={2}
      className={styles.valueCell}
      data-editable={canAdd || undefined}
      tabIndex={canAdd && !editing ? 0 : undefined}
      aria-label={
        canAdd && !editing ? `Add a value for ${name} in ${environment.label}` : undefined
      }
      onClick={begin}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key !== "Enter" && event.key !== "F2") return;
        event.preventDefault();
        begin();
      }}
    >
      <div className={styles.nameLine}>
        {editing ? (
          <InlineEditor
            key={seed?.nonce}
            focusRequest={focus}
            label={`Value of ${name} in ${environment.label}`}
            scope={{ ...scope, environment: environment.value }}
            initial=""
            draft={restored ?? seed?.reference}
            ignoreCleanEnter
            compact={compact}
            sources={sources}
            placeholder={`Value in ${environment.label}`}
            saveLabel="Save"
            undoLabel="Discard"
            unsaved={{
              key,
              change: (value) => ({
                projectId: scope.project,
                environment: environment.value,
                secretPath: scope.path,
                secretKey: name,
                secretValue: value,
                originalValue: "",
                isCreate: true
              }),
              settle: (committed, value) => {
                if (committed.secretValue === value) stop();
              }
            }}
            onCancel={stop}
            onSave={async (value, onFieldError) => {
              const problem = await checkReference(value, {
                ...scope,
                environment: environment.value,
                key: name
              });
              if (problem) {
                onFieldError(problem);
                return false;
              }
              const ok = await onAdd(environment.value, name, value, onFieldError);
              if (ok) stop();
              return ok;
            }}
          />
        ) : (
          <SecretValue visible={false} />
        )}
      </div>
    </TableCell>
  );
}

function OverrideValue({
  secret,
  creating,
  visible,
  onStopCreating,
  onUpdate
}: {
  secret: Secret;
  creating: boolean;
  visible: boolean;
  onStopCreating: () => void;
  onUpdate: SecretUpdate;
}) {
  const [editing, setEditing] = useState(false);
  const loader = useValueLoader();
  const saved = (title: string) => ({ title });
  const value = secret.override ?? "";
  useEffect(() => {
    if (visible) loader.request([secret], true);
  }, [visible, secret.id]);
  if (creating || editing)
    return (
      <InlineEditor
        label={`Personal override for ${secret.name}`}
        scope={secret}
        initial={creating ? "" : value}
        placeholder="Enter personal override..."
        dirtyFromStart={creating}
        ignoreCleanEnter
        saveLabel={creating ? "Create" : "Save"}
        undoLabel={creating ? "Cancel" : "Undo"}
        onCancel={() => {
          setEditing(false);
          onStopCreating();
        }}
        onSave={(override, onFieldError) =>
          onUpdate(
            secret,
            { override },
            saved(`${creating ? "Created" : "Updated"} your personal override for ${secret.name}`),
            onFieldError
          ).then((ok) => {
            if (!ok) return false;
            setEditing(false);
            onStopCreating();
            return true;
          })
        }
      />
    );
  return (
    <div className={`${styles.nameLine} ${styles.overrideValue}`}>
      <span
        className={styles.value}
        data-masked={!visible || undefined}
        role="textbox"
        tabIndex={0}
        aria-label={`Personal override for ${secret.name}, focus to edit`}
        onFocus={() => {
          loader.ensure([secret], true).then(() => setEditing(true));
        }}
      >
        {visible ? <ReferenceText value={value || " "} scope={secret} /> : mask}
      </span>
    </div>
  );
}

function RemoveOverrideDialog({
  secret,
  open,
  onOpenChange,
  onUpdate
}: {
  secret: Secret;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onUpdate: SecretUpdate;
}) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent tone="danger">
        <AlertDialogHeader>
          <AlertDialogTitle>Remove override</AlertDialogTitle>
          <AlertDialogDescription>The shared secret value is used instead.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={() =>
              onUpdate(
                secret,
                { override: undefined },
                { title: `Removed your personal override for ${secret.name}` }
              )
            }
          >
            Remove
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function OverrideRow({
  secret,
  label,
  creating,
  ctx,
  onUpdate,
  children
}: {
  secret: Secret;
  label: string;
  creating: boolean;
  ctx: RowContext;
  onUpdate: SecretUpdate;
  children: ReactNode;
}) {
  const [removing, setRemoving] = useState(false);
  const loader = useValueLoader();
  const block = creating ? "Create the override first" : undefined;
  const rowActions: RowActionProps = {
    label,
    menu: (
      <DropdownMenuItem
        variant="destructive"
        disabledReason={block}

        onSelect={() => setRemoving(true)}
      >
        <Icon name="trash" />
        Remove override
      </DropdownMenuItem>
    ),
    inline: [
      {
        label: "Copy override",
        icon: "copy",
        disabledReason: block,
        onSelect: () =>
          loader.ensure([secret], true).then((values) => {
            const loaded =
              values[
                valueKey(secret.environment, secret.path, secret.name, true, 0, secret.overrideId)
              ];
            return copy(
              typeof loaded === "string" ? loaded : (secret.override ?? ""),
              "Personal override copied to clipboard",
              "Could not copy the override. Check clipboard permissions.",
              ctx.report
            );
          })
      }
    ]
  };
  return (
    <RowContextMenu {...rowActions}>
      <TableRow className={`${styles.row} ${styles.topAligned} ${styles.overrideRow}`}>
        {children}
        <TableActionsCell slots={ROW_ACTION_SLOTS}>
          <RowActions lazy {...rowActions} />
          <RemoveOverrideDialog
            secret={secret}
            open={removing}
            onOpenChange={setRemoving}
            onUpdate={onUpdate}
          />
        </TableActionsCell>
      </TableRow>
    </RowContextMenu>
  );
}

function OverrideMark() {
  return (
    <Tooltip content="Has personal override">
      <span className={styles.hint}>
        <Icon icon={GitBranchIcon} label="Has personal override" />
      </span>
    </Tooltip>
  );
}

function MobileSecretRow({
  rowKey,
  name,
  ctx,
  keys,
  overlay,
  pendingType,
  marks,
  onOpen
}: {
  rowKey: string;
  name: string;
  ctx: RowContext;
  keys: string[];
  overlay?: KindOverlay;
  pendingType?: PendingType;
  marks: ReactNode;
  onOpen: () => void;
}) {
  return (
    <TableRow
      data-recent={ctx.recent.includes(rowKey) || undefined}
      data-pending={pendingType}
      className={styles.row}
    >
      <SelectCell kind="secret" keys={keys} label={name} ctx={ctx} selectable overlay={overlay} />
      <TableCell className={styles.nameCell}>
        <div className={styles.nameLine}>
          <RowButton glyph={false} onClick={onOpen}>
            <span className={styles.truncate}>{name}</span>
          </RowButton>
          <span className={styles.mobileMarks}>{marks}</span>
        </div>
      </TableCell>
    </TableRow>
  );
}

function SecretDrawerHost({
  secret,
  label,
  ctx,
  handlers,
  badges,
  name,
  open,
  setOpen,
  load,
  onClose
}: Pick<ComponentProps<typeof SecretDrawer>, "secret" | "badges" | "name" | "load" | "onClose"> & {
  label: string;
  ctx: RowContext;
  handlers: SecretRowHandlers;
  open: Overlay | undefined;
  setOpen: (overlay: Overlay | undefined) => void;
}) {
  const [creatingOverride, setCreatingOverride] = useState(false);
  const [removing, setRemoving] = useState(false);
  const trackedCopy = useTrackedCopy(ctx);
  const leaveRef = useRef<LeaveDrawer>(null);
  return (
    <>
      <SecretActionsRow
        secret={secret}
        ctx={ctx}
        handlers={{
          ...handlers,
          onNavigate: (...target) => leaveRef.current?.(() => handlers.onNavigate(...target))
        }}
        onAddOverride={() => setCreatingOverride(true)}
        open={open}
        setOpen={setOpen}
        renderDrawer={(tools) => (
          <SecretDrawer
            {...tools}
            leaveRef={leaveRef}
            secret={secret}
            environmentLabel={label}
            badges={badges}
            name={name}
            pendingType={ctx.pending?.[secret.id]}
            tagOptions={handlers.tagOptions}
            creatingOverride={creatingOverride}
            load={load}
            onCopy={(value) => trackedCopy(secret, "value", "cell-icon", value)}
            onCopyOverride={(value) =>
              copy(
                value,
                "Personal override copied to clipboard",
                "Could not copy the override. Check clipboard permissions.",
                ctx.report
              )
            }
            onRemoveOverride={() => setRemoving(true)}
            onUpdate={handlers.onUpdate}
            onClose={onClose}
          />
        )}
      />
      <RemoveOverrideDialog
        secret={secret}
        open={removing}
        onOpenChange={setRemoving}
        onUpdate={handlers.onUpdate}
      />
    </>
  );
}

function SingleSecretRowView({
  rowKey,
  entries,
  ctx: rowContext,
  revealAll,
  handlers
}: {
  rowKey: string;
  entries: Secret[];
  ctx: RowContext;
  revealAll: boolean;
  handlers: SecretRowHandlers;
}) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const ctx = drawerOpen ? { ...rowContext, mobile: true } : rowContext;
  const [opened, setOpened] = useState<{ overlay: Overlay; origin?: HTMLElement }>();
  const setOverlay = (overlay: Overlay | undefined, origin?: HTMLElement) =>
    setOpened(overlay && { overlay, origin });
  const [creatingOverride, setCreatingOverride] = useState(false);
  const loader = useValueLoader();
  const trackedCopy = useTrackedCopy(ctx);
  const first = entries[0];
  const { name } = first;
  const showOverride = first.override !== undefined || creatingOverride;
  const pendingType = ctx.pending?.[first.id];
  const editable = canEditInline(first, ctx);
  const tagsBlock = ctx.blockFor?.(
    ProjectPermissionSub.Tags,
    ProjectPermissionActions.Read,
    { environment: first.environment, secretPath: first.path },
    "read tags"
  )
    ? "You need permission to view tags"
    : undefined;
  const loadValue = async () => {
    const current = readableValue(first);
    if (current !== undefined || first.value.status === "unreadable") return current ?? "";
    const stored = { ...first, name: ctx.renamedFrom?.[first.id] ?? first.name };
    const values = await loader.ensure([stored]);
    const loaded =
      values[
        valueKey(stored.environment, stored.path, stored.name, false, stored.version, stored.id)
      ];
    if (typeof loaded !== "string") ctx.report(`Could not read ${first.name}.`, "bad");
    return typeof loaded === "string" ? loaded : undefined;
  };
  const transformName = handlers.autoCapitalize
    ? (value: string) => value.toUpperCase()
    : undefined;
  const validateName = async (next: string) => {
    if (!next) return "Secret name is required";
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(next))
      return "Use letters, numbers and underscores, starting with a letter or underscore";
    if (handlers.secretNames.includes(next)) return "A secret with this name already exists";
    if (next === ctx.renamedFrom?.[first.id]) return undefined;
    if (await handlers.secretNameTaken(next)) return "A secret with this name already exists";
    return undefined;
  };
  if (ctx.mobile)
    return (
      <>
        <MobileSecretRow
          rowKey={rowKey}
          name={name}
          ctx={ctx}
          keys={[selectionKey(first)]}
          overlay={overlayOf(first)}
          pendingType={pendingType}
          marks={
            <>
              {first.override !== undefined && <OverrideMark />}
              <RowStateBadges rowKey={rowKey} resource={first} ctx={ctx} />
            </>
          }
          onOpen={() => setDrawerOpen(true)}
        />
        {drawerOpen && (
          <SecretDrawerHost
            secret={first}
            label={environmentLabel(first.environment)}
            ctx={ctx}
            handlers={handlers}
            badges={<RowStateBadges rowKey={rowKey} resource={first} ctx={ctx} />}
            name={{
              lock:
                first.override !== undefined
                  ? "Remove the personal override to rename this secret."
                  : undefined,
              transform: transformName,
              validate: validateName
            }}
            open={opened?.overlay}
            setOpen={setOverlay}
            load={loadValue}
            onClose={() => setDrawerOpen(false)}
          />
        )}
      </>
    );
  return (
    <>
      <SecretActionsRow
        secret={first}
        ctx={ctx}
        handlers={handlers}
        onAddOverride={() => setCreatingOverride(true)}
        open={opened?.overlay}
        origin={opened?.origin}
        setOpen={setOverlay}
        row={{
          "data-recent": ctx.recent.includes(rowKey) || undefined,
          "data-pending": pendingType,
          className: `${styles.row} ${styles.topAligned}`
        }}
      >
        <SelectCell
          kind="secret"
          keys={[selectionKey(first)]}
          label={name}
          ctx={ctx}
          selectable
          overlay={overlayOf(first)}
        />
        <EditableCell
          pin="start"
          pinOffset="var(--cipher-size-row)"
          className={styles.nameCell}
          data-override-rule={first.override !== undefined || undefined}
          canEdit={editable && first.override === undefined}
          load={async () => name}
          editor={{
            label: `Name of ${name}`,
            scope: first,
            placeholder: "Secret name",
            transform: transformName,
            validate: validateName,
            onCommit: (next) =>
              handlers.onUpdate(first, { name: next }, { title: `Renamed ${name}` }),
            onEdit: (settle) => handlers.onNameEdit(first, settle)
          }}
          trailing={
            pendingType !== "delete" && (
              <AnnotateMenu
                label={name}
                annotations={first}
                revealed={Boolean(opened?.origin && popovers.includes(opened.overlay))}
                tagsBlock={tagsBlock}
                reminderBlock={
                  pendingType === "create" ? "Commit the secret to add a reminder" : undefined
                }
                onChoose={(kind, origin) => {
                  if (kind) setOverlay(kind, origin ?? undefined);
                }}
              />
            )
          }
        >
          <span className={styles.truncate} title={name}>
            {name}
          </span>
          <Annotations secret={first} onOpen={setOverlay} />
          <RowStateBadges rowKey={rowKey} resource={first} ctx={ctx} />
          {pendingType !== "create" && (
            <CopyCellButton
              label={`Copy the name ${name}`}
              tooltip="Copy name"
              onCopy={() => trackedCopy(first, "name", "cell-icon", name)}
            />
          )}
        </EditableCell>
        <EditableCell
          className={styles.valueCell}
          canEdit={editable}
          load={loadValue}
          dependentsOf={first}
          editor={{
            multiline: true,
            label: `Value of ${name}`,
            scope: first,
            placeholder: first.value.status === "unreadable" ? "Enter a new value" : "Secret value",
            onCommit: (value) => handlers.onUpdate(first, { value }, { title: `Updated ${name}` })
          }}
        >
          <SecretValue secret={first} visible={revealAll} />
          {pendingType !== "create" && copyableValue(first) && (
            <CopyCellButton
              label={`Copy the value of ${name}`}
              tooltip="Copy value"
              onCopy={() =>
                loadValue().then((value) => {
                  if (value !== undefined) trackedCopy(first, "value", "cell-icon", value);
                })
              }
            />
          )}
          <Indicators secret={first} />
        </EditableCell>
      </SecretActionsRow>
      {showOverride && (
        <OverrideRow
          secret={first}
          label={`${name} override`}
          creating={creatingOverride}
          ctx={ctx}
          onUpdate={handlers.onUpdate}
        >
          <TableCell pin="start" selection divider={false}>
            <span className={styles.iconSlot}>
              <Icon icon={GitBranchIcon} label="Personal override" />
            </span>
          </TableCell>
          <TableCell
            pin="start"
            pinOffset="var(--cipher-size-row)"
            className={styles.nameCell}
            data-override-rule
          >
            <div className={styles.nameLine}>
              <span className={styles.truncate}>{name}</span>
            </div>
          </TableCell>
          <TableCell className={styles.valueCell}>
            <OverrideValue
              secret={first}
              creating={creatingOverride}
              visible={revealAll}
              onStopCreating={() => setCreatingOverride(false)}
              onUpdate={handlers.onUpdate}
            />
          </TableCell>
        </OverrideRow>
      )}
    </>
  );
}

function KeyAnnotate({
  kind,
  entries,
  ctx,
  handlers,
  importedIn,
  onClose
}: {
  kind: KeyAnnotation;
  entries: Secret[];
  ctx: RowContext;
  handlers: SecretRowHandlers;
  importedIn: Record<string, string>;
  onClose: () => void;
}) {
  const first = entries[0];
  const scoped = useKeyEntries({
    entries,
    environments: ctx.columns.map((environment) => environment.value),
    complete: !handlers.tagFiltered
  });
  const [opened, setOpened] = useState(false);
  if (!opened && (scoped.entries || scoped.failed)) setOpened(true);
  if (!opened && !scoped.entries && !scoped.failed) return null;
  return (
    <KeyAnnotateDialog
      kind={kind}
      lookup={scoped}
      name={first.name}
      projectId={first.project}
      path={first.path}
      targets={keyTargets({
        entries: scoped.entries ?? [],
        environments: ctx.columns,
        action: kind,
        ctx,
        importedFrom: (environment) => importedIn[environment]
      })}
      tagOptions={handlers.tagOptions}
      canCreateTags={
        !ctx.blockFor?.(
          ProjectPermissionSub.Tags,
          ProjectPermissionActions.Create,
          { environment: first.environment, secretPath: first.path },
          "create tags"
        )
      }
      labelOf={environmentLabel}
      onUpdateTargets={handlers.onUpdateTargets}
      onClose={onClose}
    />
  );
}

function EnvironmentTile({
  label,
  secret,
  imported,
  visible,
  pending,
  addBlock,
  onOpen
}: {
  label: string;
  secret?: Secret;
  imported?: string;
  visible: boolean;
  pending?: "create" | "update";
  addBlock?: string;
  onOpen: () => void;
}) {
  const loader = useValueLoader();
  const loading = secret?.value.status === "loading";
  useEffect(() => {
    if (secret && visible && loading) loader.request([secret]);
  }, [visible, loading, secret?.id, secret?.version]);
  const value = secret && readableValue(secret);
  let description: ReactNode = imported ?? "Not set";
  if (secret?.value.status === "unreadable") description = "No access to the value";
  else if (secret?.value.status === "failed") description = secret.value.message;
  else if (value === "") description = "Empty";
  else if (secret)
    description = <code className={styles.tileValue}>{visible && !loading ? value : mask}</code>;
  return (
    <Tile
      title={label}
      badge={
        <>
          {secret?.override !== undefined && <OverrideMark />}
          {secret?.managedBy && <ResourceKindIcon kind="rotation" label="Rotated secret" />}
          {secret?.honeyToken && <ResourceKindIcon kind="honey" label="Honey token secret" />}
          {pending && <StateBadge state={pending} />}
        </>
      }
      description={!secret && addBlock ? `${imported ?? "Not set"}. ${addBlock}` : description}
      disabled={!secret && Boolean(addBlock)}
      onClick={onOpen}
    />
  );
}

function SecretRowView({
  rowKey,
  entries,
  ctx: rowContext,
  revealAll,
  handlers,
  importedIn
}: {
  rowKey: string;
  entries: Secret[];
  ctx: RowContext;
  revealAll: boolean;
  handlers: SecretRowHandlers;
  importedIn: Record<string, string>;
}) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const ctx = drawerOpen ? { ...rowContext, mobile: true } : rowContext;
  const expanded = ctx.expanded.includes(rowKey);
  const setExpanded = (open: boolean) => ctx.onExpand(rowKey, open);
  const [visibleOverride, setVisibleOverride] = useState<{ base: boolean; value: boolean }>();
  const rowVisible = visibleOverride?.base === revealAll ? visibleOverride.value : revealAll;
  const setRowVisible = (value: boolean) => setVisibleOverride({ base: revealAll, value });
  const [overlays, setOverlays] = useState<
    Record<string, { overlay: Overlay; origin?: HTMLElement } | undefined>
  >({});
  const overlayFor = (environment: string) => (next: Overlay | undefined, origin?: HTMLElement) =>
    setOverlays((current) => ({ ...current, [environment]: next && { overlay: next, origin } }));
  const [renaming, setRenaming] = useState(false);
  const [annotating, setAnnotating] = useState<KeyAnnotation>();
  const trackedCopy = useTrackedCopy(ctx);
  const [creatingOverride, setCreatingOverride] = useState<string[]>([]);
  const [adding, setAdding] = useState<string[]>([]);
  const [focus, setFocus] = useState<Record<string, number>>({});
  const [seeds, setSeeds] = useState<Record<string, { reference?: string; nonce: number }>>({});
  const [addSheet, setAddSheet] = useState<{ environment: string; reference?: string }>();
  const [detail, setDetail] = useState<string>();
  const loader = useValueLoader();
  const setSeed = (environment: string, reference: string | undefined) =>
    setSeeds((current) => ({
      ...current,
      [environment]: { reference, nonce: (current[environment]?.nonce ?? 0) + 1 }
    }));
  const setAddingIn = (environment: string, next: boolean) =>
    setAdding((current) =>
      next
        ? [...current.filter((entry) => entry !== environment), environment]
        : current.filter((entry) => entry !== environment)
    );
  const first = entries[0];
  const { name } = first;
  const unsaved = useUnsavedEditsState();
  const pendingIn = (environment: string, present: boolean) => {
    if (!unsaved?.keys.has(draftKey(first.project, environment, first.path, name)))
      return undefined;
    return present ? "update" : "create";
  };
  const stopCreating = (environment: string) =>
    setCreatingOverride((current) => current.filter((entry) => entry !== environment));
  const startCreating = (environment: string) =>
    setCreatingOverride((current) => [...current, environment]);
  const status = (environment: string): EnvironmentStatus => {
    const secret = entries.find((entry) => entry.environment === environment);
    if (secret && readableValue(secret) === "") return "empty";
    if (secret) return "present";
    if (importedIn[environment]) return "imported";
    return "missing";
  };
  const editDeniedIn = entries
    .map((entry) =>
      ctx.blockFor?.(
        ProjectPermissionSub.Secrets,
        ProjectPermissionSecretActions.Edit,
        {
          environment: entry.environment,
          secretPath: entry.path,
          secretName: entry.name,
          secretTags: entry.tags.length ? entry.tags : ["*"]
        },
        "rename this secret"
      )
    )
    .find(Boolean);
  let renameBlock = ctx.writeBlock ?? editDeniedIn;
  if (!renameBlock && entries.some((entry) => entry.honeyToken || entry.managedBy))
    renameBlock = "Managed secrets can't be renamed";
  else if (!renameBlock && entries.some((entry) => entry.override !== undefined))
    renameBlock = "Remove personal overrides first";
  else if (!renameBlock && unsaved?.committing) renameBlock = "Wait for Save to finish";
  const visibleDeleteTargets = keyTargets({
    entries,
    environments: ctx.columns,
    action: "delete",
    ctx,
    importedFrom: (environment) => importedIn[environment]
  });
  const deleteKeyBlock =
    handlers.tagFiltered || eligibleTargets(visibleDeleteTargets).length
      ? ctx.writeBlock
      : (visibleDeleteTargets.find((target) => target.secret)?.block ??
        "No environment can delete this secret");
  const addBlockIn = (environment: string) =>
    ctx.writeBlock ??
    (ctx.blockFor?.(
      ProjectPermissionSub.Secrets,
      ProjectPermissionSecretActions.Create,
      { environment, secretPath: ctx.path, secretName: name, secretTags: ["*"] },
      "add a value"
    )
      ? "Access denied"
      : undefined);
  const groupActions: RowActionProps = {
    label: name,
    menu: (
      <>
        <DropdownMenuItem onSelect={() => trackedCopy(entries[0], "name", "row-menu", name)}>
          <Icon name="copy" />
          Copy secret name
        </DropdownMenuItem>
        <DropdownMenuItem
          disabledReason={renameBlock}

          onSelect={() => setRenaming(true)}
        >
          <Icon name="pencil" />
          Edit secret name
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <Icon icon={PencilLineIcon} />
            Annotate
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuItem onSelect={() => setAnnotating("comment")}>
              <Icon icon={MessageSquareIcon} />
              {entries.some((entry) => entry.comment) ? "Edit comment" : "Add comment"}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setAnnotating("tags")}>
              <Icon name="tag" />
              {entries.some((entry) => entry.tags.length) ? "Edit tags" : "Add tags"}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setAnnotating("metadata")}>
              <Icon icon={CodeXmlIcon} />
              {entries.some((entry) => entry.metadata.length) ? "Edit metadata" : "Add metadata"}
            </DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          variant="destructive"
          disabledReason={deleteKeyBlock}
          onSelect={() => handlers.onDeleteTargets(entries, "key")}
        >
          <Icon name="trash" />
          Delete secret
        </DropdownMenuItem>
      </>
    )
  };
  const dialogs = (
    <>
      {addSheet && (
        <AddValueSheet
          key={`${addSheet.environment}:${addSheet.reference ?? ""}`}
          scope={first}
          name={name}
          environment={
            ctx.environments.find((option) => option.value === addSheet.environment) ?? {
              value: addSheet.environment,
              label: addSheet.environment
            }
          }
          sources={referenceSources({
            target: { ...first, environment: addSheet.environment, key: name },
            entries,
            environments: ctx.environments
          })}
          reference={addSheet.reference}
          onAdd={(value, onFieldError) =>
            handlers.onAddValue(addSheet.environment, name, value, onFieldError)
          }
          onClose={() => setAddSheet(undefined)}
        />
      )}
      {renaming && (
        <RenameSecretDialog
          name={name}
          environmentCount={entries.length}
          autoCapitalize={handlers.autoCapitalize}
          onRename={(next, onFieldError) => handlers.onRename(entries, next, onFieldError)}
          onClose={() => setRenaming(false)}
        />
      )}
      {annotating && (
        <KeyAnnotate
          kind={annotating}
          entries={entries}
          ctx={ctx}
          handlers={handlers}
          importedIn={importedIn}
          onClose={() => setAnnotating(undefined)}
        />
      )}
    </>
  );
  if (ctx.mobile) {
    const detailSecret = entries.find((entry) => entry.environment === detail);
    const present = ctx.environments.filter(
      (environment) => status(environment.value) !== "missing"
    ).length;
    const total = ctx.environments.length;
    const hasDraft = ctx.environments.some((environment) => pendingIn(environment.value, true));
    return (
      <>
        <MobileSecretRow
          rowKey={rowKey}
          name={name}
          ctx={ctx}
          keys={entries.map(selectionKey)}
          marks={
            <>
              {entries.some((entry) => entry.override !== undefined) && <OverrideMark />}
              {present < total && (
                <Tooltip content={`Set in ${present} of ${total} environments`}>
                  <span className={styles.presence}>
                    <span aria-hidden>{`${present}/${total}`}</span>
                    <span className="sr-only">{`Set in ${present} of ${total} environments`}</span>
                  </span>
                </Tooltip>
              )}
              {hasDraft && <StateBadge state="update" />}
              <RowStateBadges rowKey={rowKey} resource={entries[0]} ctx={ctx} />
            </>
          }
          onOpen={() => setDrawerOpen(true)}
        />
        {drawerOpen && (
          <RowDrawer
            title={name}
            actions={
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  icon={rowVisible ? "eye-off" : "eye"}
                  onClick={() => setRowVisible(!rowVisible)}
                >
                  {rowVisible ? "Hide values" : "Reveal values"}
                </Button>
                <DrawerMenu label={name}>{groupActions.menu}</DrawerMenu>
              </>
            }
            onClose={() => setDrawerOpen(false)}
          >
            <Stack gap={8}>
              {ctx.environments.map((environment) => {
                const secret = entries.find((entry) => entry.environment === environment.value);
                return (
                  <EnvironmentTile
                    key={environment.value}
                    label={environment.label}
                    secret={secret}
                    imported={importedIn[environment.value]}
                    visible={rowVisible}
                    pending={pendingIn(environment.value, Boolean(secret))}
                    addBlock={addBlockIn(environment.value)}
                    onOpen={() =>
                      secret
                        ? setDetail(environment.value)
                        : setAddSheet({ environment: environment.value })
                    }
                  />
                );
              })}
            </Stack>
          </RowDrawer>
        )}
        {detailSecret && (
          <SecretDrawerHost
            key={detailSecret.id}
            secret={detailSecret}
            label={environmentLabel(detailSecret.environment)}
            ctx={ctx}
            handlers={handlers}
            open={overlays[detailSecret.environment]?.overlay}
            setOpen={overlayFor(detailSecret.environment)}
            load={async () => {
              const values = await loader.ensure([detailSecret]);
              const loaded =
                values[
                  valueKey(
                    detailSecret.environment,
                    detailSecret.path,
                    detailSecret.name,
                    false,
                    detailSecret.version,
                    detailSecret.id
                  )
                ];
              return typeof loaded === "string" ? loaded : undefined;
            }}
            onClose={() => setDetail(undefined)}
          />
        )}
        {dialogs}
      </>
    );
  }
  return (
    <>
      <RowContextMenu {...groupActions}>
        <TableRow
          data-recent={ctx.recent.includes(rowKey) || undefined}
          className={styles.row}
          data-expanded={expanded || undefined}
          data-has-selection={
            entries.some((entry) => ctx.selected.includes(selectionKey(entry))) || undefined
          }
          onClick={() => setExpanded(!expanded)}
        >
          <SelectCell
            kind="secret"
            keys={entries.map(selectionKey)}
            label={`${name} in every environment`}
            ctx={ctx}
            selectable
          />
          <TableCell pin="start" pinOffset="var(--cipher-size-row)" className={styles.nameCell}>
            <div className={styles.nameLine}>
              <span className={styles.name} title={name}>
                {name}
              </span>
              <RowStateBadges rowKey={rowKey} resource={entries[0]} ctx={ctx} />
              <CopyCellButton
                label={`Copy the name ${name}`}
                tooltip="Copy name"
                onCopy={() => trackedCopy(entries[0], "name", "cell-icon", name)}
              />
              <span className={styles.expandTrail}>
                <ExpandToggle
                  expanded={expanded}
                  label={name}
                  onToggle={() => setExpanded(!expanded)}
                />
              </span>
            </div>
          </TableCell>
          {ctx.columns.map((environment) => {
            if (expanded) return <TableCell key={environment.value} />;
            const secret = entries.find((entry) => entry.environment === environment.value);
            return (
              <StatusCell
                key={environment.value}
                status={status(environment.value)}
                label={secret ? undefined : importedIn[environment.value]}
                hasOverride={secret?.override !== undefined}
                pending={pendingIn(environment.value, Boolean(secret))}
                annotations={
                  secret && (
                    <Annotations
                      secret={secret}
                      onOpen={(next, origin) => {
                        setExpanded(true);
                        overlayFor(environment.value)(next, origin);
                      }}
                    />
                  )
                }
              />
            );
          })}
          <TableActionsCell slots={ctx.narrow ? 1 : ROW_ACTION_SLOTS} onClick={stopRowClick}>
            <RowActions lazy folded={ctx.narrow} {...groupActions} />
          </TableActionsCell>
        </TableRow>
      </RowContextMenu>
      {expanded && (
        <TableRow className={styles.nestedRow}>
          <TableCell pin="viewport" colSpan={ctx.columns.length + 3} className={styles.nestedCell}>
            <Table className={styles.nestedTable}>
              <colgroup>
                <col className={styles.colIcon} />
                <col className={styles.envName} />
                <col />
                <col className={styles.colReveal} />
                <col className={styles.colNestedActions} />
              </colgroup>
              <TableHeader>
                <TableRow>
                  <ChildSelectHead resources={entries} label={name} ctx={ctx} />
                  <TableHead className={styles.envName}>Environment</TableHead>
                  <TableHead>Value</TableHead>
                  <TableHead colSpan={2} className={styles.revealHead}>
                    <Button
                      variant="ghost"
                      size="xs"
                      icon="eye"
                      onClick={() => setRowVisible(!rowVisible)}
                    >
                      {rowVisible ? "Hide values" : "Reveal values"}
                    </Button>
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {ctx.environments.flatMap((environment) => {
                  const secret = entries.find((entry) => entry.environment === environment.value);
                  const imported = importedIn[environment.value];
                  const isAdding = adding.includes(environment.value);
                  const sources = secret
                    ? []
                    : referenceSources({
                        target: { ...first, environment: environment.value, key: name },
                        entries,
                        environments: ctx.environments
                      });
                  const addBlock = addBlockIn(environment.value);
                  const cells = (
                    <>
                      <ChildSelectCell
                        resource={secret}
                        label={`${name} in ${environment.label}`}
                        ctx={ctx}
                      />
                      <TableCell
                        className={styles.envName}
                        data-override-rule={secret?.override !== undefined || undefined}
                      >
                        <span className={styles.nameLine}>
                          <Badge tone="outline">{environment.label}</Badge>
                          {secret && (
                            <Annotations secret={secret} onOpen={overlayFor(environment.value)} />
                          )}
                          {!secret && imported && (
                            <Tooltip content={imported}>
                              <span className={styles.hint}>
                                <ResourceKindIcon kind="import" label={imported} />
                              </span>
                            </Tooltip>
                          )}
                          {secret?.managedBy && (
                            <ResourceKindIcon
                              kind="rotation"
                              size="var(--cipher-size-icon)"
                              label="Rotated secret"
                            />
                          )}
                          {secret?.honeyToken && (
                            <ResourceKindIcon
                              kind="honey"
                              size="var(--cipher-size-icon)"
                              label="Honey token secret"
                            />
                          )}
                        </span>
                      </TableCell>
                      {secret ? (
                        <EnvironmentValueCell
                          key={secret.id}
                          secret={secret}
                          label={environment.label}
                          visible={rowVisible}
                          ctx={ctx}
                          onUpdate={handlers.onUpdate}
                          onOpenSheet={
                            ctx.narrow
                              ? () =>
                                  loader
                                    .ensure([secret])
                                    .then(() => overlayFor(environment.value)("edit"))
                              : undefined
                          }
                        />
                      ) : (
                        <MissingValueCell
                          scope={first}
                          name={name}
                          environment={environment}
                          block={addBlock}
                          editing={isAdding}
                          sources={sources}
                          seed={seeds[environment.value]}
                          focus={focus[environment.value]}
                          compact={ctx.narrow}
                          onEditingChange={(next) => {
                            setAddingIn(environment.value, next);
                            if (!next && seeds[environment.value]?.reference)
                              setSeed(environment.value, undefined);
                          }}
                          onOpenSheet={
                            ctx.narrow
                              ? () => setAddSheet({ environment: environment.value })
                              : undefined
                          }
                          onAdd={handlers.onAddValue}
                        />
                      )}
                    </>
                  );
                  const typed = Boolean(pendingIn(environment.value, false));
                  const historyBlock = ctx.blockFor?.(
                    ProjectPermissionSub.Commits,
                    ProjectPermissionActions.Read,
                    { environment: environment.value, secretPath: ctx.path },
                    "view history"
                  )
                    ? "You need permission to view commit history"
                    : undefined;
                  let referenceBlock = addBlock;
                  if (!referenceBlock && !sources.length)
                    referenceBlock = `No other environment has ${name}`;
                  else if (!referenceBlock && typed)
                    referenceBlock = "Discard the typed value first";
                  const open = (reference?: string) => {
                    if (ctx.narrow) {
                      setAddSheet({ environment: environment.value, reference });
                      return;
                    }
                    if (reference || !isAdding) setSeed(environment.value, reference);
                    else
                      setFocus((current) => ({
                        ...current,
                        [environment.value]: (current[environment.value] ?? 0) + 1
                      }));
                    setAddingIn(environment.value, true);
                  };
                  const addValue: RowActionProps = {
                    label: `${name} in ${environment.label}`,
                    inline: [
                      {
                        label: "Add a value",
                        icon: EditIcon,
                        disabledReason: addBlock,
                        onSelect: () => open()
                      }
                    ],
                    menu: (
                      <>
                        <DropdownMenuItem disabledReason={addBlock} onSelect={() => open()}>
                          <Icon name="plus" />
                          Add a value
                        </DropdownMenuItem>
                        {referenceBlock ? (
                          <DropdownMenuItem disabledReason={referenceBlock}>
                            <Icon icon={Link2Icon} />
                            Reference a value
                          </DropdownMenuItem>
                        ) : (
                          <DropdownMenuSub
                            onOpenChange={(next) => {
                              if (next) loader.request(sources.map((option) => option.secret));
                            }}
                          >
                            <DropdownMenuSubTrigger>
                              <Icon icon={Link2Icon} />
                              Reference a value
                            </DropdownMenuSubTrigger>
                            <DropdownMenuSubContent>
                              {sources.map((option) => (
                                <DropdownMenuItem
                                  key={option.environment}
                                  disabledReason={option.block}
                                  onSelect={() => open(option.reference)}
                                >
                                  {option.label}
                                </DropdownMenuItem>
                              ))}
                            </DropdownMenuSubContent>
                          </DropdownMenuSub>
                        )}
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          disabledReason={historyBlock}
                          onSelect={() => handlers.onSearchCommits(environment.value, name)}
                        >
                          <Icon name="history" />
                          Search commit history
                        </DropdownMenuItem>
                      </>
                    )
                  };
                  const rows = [
                    secret ? (
                      <SecretActionsRow
                        key={environment.value}
                        secret={secret}
                        ctx={ctx}
                        handlers={handlers}
                        onAddOverride={() => startCreating(environment.value)}
                        open={overlays[environment.value]?.overlay}
                        origin={overlays[environment.value]?.origin}
                        setOpen={overlayFor(environment.value)}
                        row={{ className: `${styles.row} ${styles.topAligned}` }}
                      >
                        {cells}
                      </SecretActionsRow>
                    ) : (
                      <RowContextMenu key={environment.value} {...addValue}>
                        <TableRow className={`${styles.row} ${styles.topAligned}`}>
                          {cells}
                          <TableActionsCell slots={ROW_ACTION_SLOTS}>
                            <RowActions
                              lazy
                              {...addValue}
                              menuLabel="More secret actions"
                              onMenuCloseAutoFocus={(event) => {
                                if (isAdding) event.preventDefault();
                              }}
                            />
                          </TableActionsCell>
                        </TableRow>
                      </RowContextMenu>
                    )
                  ];
                  if (
                    secret &&
                    (secret.override !== undefined || creatingOverride.includes(environment.value))
                  )
                    rows.push(
                      <OverrideRow
                        key={`${environment.value}-override`}
                        secret={secret}
                        label={`${name} override in ${environment.label}`}
                        creating={creatingOverride.includes(environment.value)}
                        ctx={ctx}
                        onUpdate={handlers.onUpdate}
                      >
                        <TableCell selection divider={false} />
                        <TableCell className={styles.envName} data-override-rule />
                        <TableCell colSpan={2} className={styles.valueCell}>
                          <div className={styles.nameLine}>
                            <Icon icon={GitBranchIcon} size={14} label="Personal override" />
                            <OverrideValue
                              secret={secret}
                              creating={creatingOverride.includes(environment.value)}
                              visible={rowVisible}
                              onStopCreating={() => stopCreating(environment.value)}
                              onUpdate={handlers.onUpdate}
                            />
                          </div>
                        </TableCell>
                      </OverrideRow>
                    );
                  return rows;
                })}
              </TableBody>
            </Table>
          </TableCell>
        </TableRow>
      )}
      {dialogs}
    </>
  );
}

export const SecretRow = memo(
  (props: ComponentProps<typeof SecretRowView>) =>
    props.ctx.single ? <SingleSecretRowView {...props} /> : <SecretRowView {...props} />,
  sameRow
);
