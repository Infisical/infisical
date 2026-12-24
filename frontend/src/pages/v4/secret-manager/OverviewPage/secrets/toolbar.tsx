import { type ReactNode, type Ref, useId, useRef, useState } from "react";
import { Count } from "@infisical/cipher/ui/badge";
import { Breadcrumb } from "@infisical/cipher/ui/breadcrumb";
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
import { Icon, type IconSource } from "@infisical/cipher/ui/icon";
import { Popover, PopoverAnchor, PopoverContent } from "@infisical/cipher/ui/popover";
import { RowButton } from "@infisical/cipher/ui/row-link";
import { TableCell, TableRow } from "@infisical/cipher/ui/table";
import { Textarea } from "@infisical/cipher/ui/textarea";
import { Tooltip } from "@infisical/cipher/ui/tooltip";
import type { LinkOptions } from "@tanstack/react-router";
import { ClipboardPasteIcon, ListPlusIcon } from "lucide-react";

import { parsePastedEnv } from "@app/components/utilities/parseSecrets";
import type { SecretsAddResourceAction } from "@app/lib/analytics";

import { copyText } from "../../../clipboard";
import { ProviderIcon } from "../../../components/provider-icon";
import { v4Path } from "../../../links";
import { ResourceKindIcon } from "../../resource-kind-icon";
import { withoutDefaults } from "../../search-defaults";
import { useRequestBreadth } from "../bridge/scopes";
import type { ResourceKind, Scope, Secret } from "../secrets-model";
import { useOpenEdit } from "./batch/open-edits";
import { changeKey, type UnsavedChange, useHeldDraft, useUnsavedEdit } from "./batch/unsaved-edits";
import {
  type ExternalImportSource,
  externalImportSources
} from "./external-import/external-import";
import { NameField } from "./name-field";
import { annotationChange, useOverviewAnalytics } from "./overview-analytics";
import { CommentForm, MetadataForm, TagForm } from "./row-actions/annotations";
import { ReferenceEditor } from "./secret-references";
import { AnnotateMenu, Annotations } from "./secret-row";

import styles from "./overview.module.css";

export const filterKinds: { value: ResourceKind; label: string }[] = [
  { value: "secret", label: "Secrets" },
  { value: "folder", label: "Folders" },
  { value: "dynamic", label: "Dynamic secrets" },
  { value: "rotation", label: "Secret rotations" },
  { value: "import", label: "Secret imports" },
  { value: "honey", label: "Honey tokens" },
  { value: "proxy", label: "Proxied services" }
];

export function ResourceFilterMenu({
  types,
  onToggleType,
  tags,
  selectedTags,
  onToggleTag,
  onClearTags
}: {
  types: string[];
  onToggleType: (kind: ResourceKind) => void;
  tags: string[];
  selectedTags: string[];
  onToggleTag: (tag: string) => void;
  onClearTags: () => void;
}) {
  const active = types.length + selectedTags.length;
  return (
    <DropdownMenu>
      <Tooltip content="Filter resources">
        <DropdownMenuTrigger asChild>
          <Button variant="outline" aria-label="Filter resources">
            <Icon name="funnel" size="var(--cipher-size-icon-small)" />
            {active > 0 && <Count tone="ink">{active}</Count>}
          </Button>
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent align="end">
        <DropdownMenuLabel>Filter by resource</DropdownMenuLabel>
        {filterKinds.map((kind) => (
          <DropdownMenuCheckboxItem
            key={kind.value}
            checked={types.includes(kind.value)}
            onCheckedChange={() => onToggleType(kind.value)}
          >
            <ResourceKindIcon kind={kind.value} />
            {kind.label}
          </DropdownMenuCheckboxItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Tags</DropdownMenuLabel>
        {tags.length === 0 && (
          <DropdownMenuItem disabledReason="No tags in this project">No tags</DropdownMenuItem>
        )}
        {tags.map((tag) => (
          <DropdownMenuCheckboxItem
            key={tag}
            checked={selectedTags.includes(tag)}
            onCheckedChange={() => onToggleTag(tag)}
          >
            {tag}
          </DropdownMenuCheckboxItem>
        ))}
        {tags.length > 0 && (
          <DropdownMenuItem
            disabledReason={selectedTags.length ? undefined : "No tag filters set"}

            onSelect={onClearTags}
          >
            <Icon name="x" />
            Clear tag filters
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

type HeaderEnvironment = { value: string; label: string };

export function EnvironmentItems({
  label = "Environment",
  environments,
  blockOf,
  onSelect
}: {
  label?: string;
  environments: HeaderEnvironment[];
  blockOf?: (environment: string) => string | undefined;
  onSelect: (environment: HeaderEnvironment) => void;
}) {
  return (
    <>
      <DropdownMenuLabel>{label}</DropdownMenuLabel>
      {environments.map((environment) => {
        const block = blockOf?.(environment.value);
        return (
          <DropdownMenuItem
            key={environment.value}
            disabledReason={block}

            onSelect={() => onSelect(environment)}
          >
            {environment.label}
          </DropdownMenuItem>
        );
      })}
    </>
  );
}

export const environmentChoice = (
  environments: HeaderEnvironment[],
  disabledReason?: string,
  blockOf?: (environment: string) => string | undefined
) => {
  const blocks = environments.map((environment) => blockOf?.(environment.value));
  return {
    blocks,
    reason:
      disabledReason ??
      (environments.length && blocks.every(Boolean) ? blocks[0] : undefined) ??
      (environments.length ? undefined : "No environment to choose")
  };
};

export function EnvironmentMenuItem({
  label,
  environmentsLabel,
  icon,
  environments,
  disabledReason,
  blockOf,
  onSelect
}: {
  label: string;
  environmentsLabel?: string;
  icon: ReactNode;
  environments: HeaderEnvironment[];
  disabledReason?: string;
  blockOf?: (environment: string) => string | undefined;
  onSelect: (environment: HeaderEnvironment) => void;
}) {
  const { reason } = environmentChoice(environments, disabledReason, blockOf);
  if (reason || environments.length === 1)
    return (
      <DropdownMenuItem
        disabledReason={reason}

        onSelect={() => onSelect(environments[0])}
      >
        {icon}
        {label}
      </DropdownMenuItem>
    );
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        {icon}
        {label}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent>
        <EnvironmentItems
          label={environmentsLabel}
          environments={environments}
          blockOf={blockOf}
          onSelect={onSelect}
        />
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

const secretCount = (count: number) => `${count} ${count === 1 ? "secret" : "secrets"}`;

export type ExportCount = { status: "loading" | "loaded" | "failed"; count: number };

export const exportBlockOf = ({ status, count }: ExportCount) => {
  if (status === "loading") return "Checking for secrets";
  if (status === "loaded" && !count) return "No secrets in this folder";
  return undefined;
};

export function ExportMenu({
  disabledReason,
  environments,
  countOf,
  onExport
}: {
  disabledReason?: string;
  environments: HeaderEnvironment[];
  countOf: (environment: string) => ExportCount;
  onExport: (environment: string, action: "clipboard" | "download") => void;
}) {
  const exportItems = (environment: string) => (
    <>
      <DropdownMenuItem onSelect={() => onExport(environment, "clipboard")}>
        <Icon name="copy" />
        Copy to clipboard
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => onExport(environment, "download")}>
        <Icon name="download" />
        Download as .env
      </DropdownMenuItem>
    </>
  );
  const counted = environments.map((environment) => {
    const result = countOf(environment.value);
    return { ...environment, ...result, block: exportBlockOf(result) };
  });
  const blocks = counted.map((environment) => environment.block);
  let reason = disabledReason;
  if (!reason && blocks.every(Boolean))
    reason = blocks.includes("Checking for secrets")
      ? "Checking for secrets"
      : "No secrets in this folder";
  const countLabel = (environment: (typeof counted)[number]) =>
    environment.status === "loaded" ? (
      <DropdownMenuLabel>{secretCount(environment.count)}</DropdownMenuLabel>
    ) : null;
  return (
    <DropdownMenu>
      {reason ? (
        <Button
          variant="outline"
          icon="download"
          iconOnly
          aria-label="Export secrets"
          disabledReason={reason}
        >
          Export secrets
        </Button>
      ) : (
        <Tooltip content="Export secrets">
          <span className={styles.actionSlot}>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" icon="download" iconOnly aria-label="Export secrets">
                Export secrets
              </Button>
            </DropdownMenuTrigger>
          </span>
        </Tooltip>
      )}
      <DropdownMenuContent align="end">
        {counted.length === 1 ? (
          <>
            {countLabel(counted[0])}
            {exportItems(counted[0].value)}
          </>
        ) : (
          <>
            <DropdownMenuLabel>Environment</DropdownMenuLabel>
            {counted.map((environment) =>
              environment.block ? (
                <DropdownMenuItem key={environment.value} disabledReason={environment.block}>
                  {environment.label}
                </DropdownMenuItem>
              ) : (
                <DropdownMenuSub key={environment.value}>
                  <DropdownMenuSubTrigger>{environment.label}</DropdownMenuSubTrigger>
                  <DropdownMenuSubContent>
                    {countLabel(environment)}
                    {exportItems(environment.value)}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              )
            )}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export type AddNewBlocks = Partial<Record<ResourceKind | "upload" | "copy" | "sync", string>>;

const addResourceActions = {
  secret: "secret",
  folder: "folder",
  dynamic: "dynamic-secret",
  rotation: "secret-rotation",
  honey: "honey-token"
} satisfies Partial<Record<ResourceKind, SecretsAddResourceAction>>;

export function AddNewMenu({
  writeBlock,
  accessBlocks = {},
  environments,
  environmentBlockOf,
  copyBlock,
  onAdd,
  onUpload,
  onCopySecrets,
  onAddSync,
  onAddProxiedService,
  trigger,
  importSources = [],
  onImportFrom
}: {
  writeBlock?: string;
  accessBlocks?: AddNewBlocks;
  environments: HeaderEnvironment[];
  environmentBlockOf: (kind: "import" | "secret", environment: string) => string | undefined;
  copyBlock?: string;
  onAdd: (kind: ResourceKind, environment?: string) => void;
  onUpload: () => void;
  onCopySecrets: () => void;
  onAddSync: () => void;
  onAddProxiedService: () => void;
  trigger?: ReactNode;
  importSources?: ExternalImportSource[];
  onImportFrom?: (source: ExternalImportSource, environment: HeaderEnvironment) => void;
}) {
  const overviewAnalytics = useOverviewAnalytics();
  const menuSource = trigger ? "object-type" : "toolbar";
  const selected = (action: SecretsAddResourceAction) =>
    overviewAnalytics.addResourceActionSelected(menuSource, action);
  const item = (
    kind: Extract<ResourceKind, keyof typeof addResourceActions>,
    label: string,
    icon: ReactNode
  ) => {
    const reason = writeBlock ?? accessBlocks[kind];
    return (
      <DropdownMenuItem
        disabledReason={reason}
        onSelect={() => {
          selected(addResourceActions[kind]);
          onAdd(kind);
        }}
      >
        {icon}
        {label}
      </DropdownMenuItem>
    );
  };
  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (open) overviewAnalytics.addResourceMenuOpened(menuSource, "root");
      }}
    >
      <DropdownMenuTrigger asChild>
        {trigger ?? (
          <Button layout="trigger" variant="accent">
            Add new
          </Button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align={trigger ? "start" : "end"}>
        <DropdownMenuLabel>Basic</DropdownMenuLabel>
        {item("secret", "New secret", <ResourceKindIcon kind="secret" />)}
        {item("folder", "New folder", <ResourceKindIcon kind="folder" />)}
        <DropdownMenuItem
          disabledReason={writeBlock ?? accessBlocks.upload}
          onSelect={() => {
            selected("upload-secrets");
            onUpload();
          }}
        >
          <Icon name="upload" />
          Upload secrets
        </DropdownMenuItem>
        <EnvironmentMenuItem
          label="Import secrets"
          environmentsLabel="Import into"
          icon={<ResourceKindIcon kind="import" />}
          environments={environments}
          disabledReason={writeBlock ?? accessBlocks.import}
          blockOf={(environment) => environmentBlockOf("import", environment)}
          onSelect={(environment) => {
            selected("secret-import");
            onAdd("import", environment.value);
          }}
        />
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Advanced</DropdownMenuLabel>
        {item("dynamic", "Add dynamic secret", <ResourceKindIcon kind="dynamic" />)}
        {item("rotation", "Add secret rotation", <ResourceKindIcon kind="rotation" />)}
        <DropdownMenuItem
          onSelect={() => {
            selected("proxied-service");
            onAddProxiedService();
          }}
        >
          <ResourceKindIcon kind="proxy" />
          Add proxied service
        </DropdownMenuItem>
        {item("honey", "Add honey token", <ResourceKindIcon kind="honey" />)}
        <DropdownMenuSub
          onOpenChange={(open) => {
            if (open) overviewAnalytics.addResourceMenuOpened(menuSource, "more");
          }}
        >
          <DropdownMenuSubTrigger>
            <Icon icon={ListPlusIcon} />
            More
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuItem
              disabledReason={accessBlocks.copy ?? copyBlock}
              onSelect={() => {
                selected("copy-secrets");
                onCopySecrets();
              }}
            >
              <Icon icon={ClipboardPasteIcon} />
              Copy secrets
            </DropdownMenuItem>
            <DropdownMenuItem
              disabledReason={writeBlock ?? accessBlocks.sync}
              onSelect={() => {
                selected("secret-sync");
                onAddSync();
              }}
            >
              <Icon name="sync" />
              New secret sync
            </DropdownMenuItem>
            {importSources.length > 0 && <DropdownMenuSeparator />}
            {importSources.map((source) => {
              const { label, icon } = externalImportSources[source];
              return (
                <EnvironmentMenuItem
                  key={source}
                  label={label}
                  environmentsLabel="Import into"
                  icon={<ProviderIcon icon={icon} alt="" data-menu-icon="" />}
                  environments={environments}
                  disabledReason={writeBlock ?? accessBlocks.secret}
                  blockOf={(environment) => environmentBlockOf("secret", environment)}
                  onSelect={(environment) => {
                    selected(source === "vault" ? "import-from-vault" : "import-from-doppler");
                    onImportFrom?.(source, environment);
                  }}
                />
              );
            })}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const OVERVIEW_ROUTE = v4Path(
  "/organizations/$orgId/projects/secret-management/$projectId/overview"
);

export function FolderBreadcrumbBar({
  path,
  actions,
  environments,
  manageAccessBlock,
  accessBlockOf,
  onManageAccess,
  report
}: {
  path: string;
  actions?: ReactNode;
  environments: HeaderEnvironment[];
  manageAccessBlock?: string;
  accessBlockOf: (environment: string) => string | undefined;
  onManageAccess: (environment: string) => void;
  report: (message: string, tone: "ok" | "bad") => void;
}) {
  const overviewAnalytics = useOverviewAnalytics();
  const segments = path.split("/").filter(Boolean);
  const folderLink = (secretPath: string): LinkOptions => ({
    from: OVERVIEW_ROUTE,
    to: ".",
    search: (previous) =>
      withoutDefaults(
        { ...previous, secretPath, search: "" },
        { secretPath: "/", search: "", environments: [] }
      )
  });
  const folderMenu = (
    <>
      <DropdownMenuItem
        onSelect={async () => {
          if (await copyText(path, "Failed to copy folder path to clipboard.")) {
            report("Folder path copied to clipboard", "ok");
          }
        }}
      >
        <Icon name="copy" />
        Copy path
      </DropdownMenuItem>
      <EnvironmentMenuItem
        label="Manage access"
        icon={<Icon name="users" />}
        environments={environments}
        disabledReason={manageAccessBlock}
        blockOf={accessBlockOf}
        onSelect={(environment) => onManageAccess(environment.value)}
      />
    </>
  );
  return (
    <div
      className={styles.pathBar}
      data-nested={segments.length > 0 || undefined}
      onClickCapture={(event) => {
        if ((event.target as Element).closest("a[href]"))
          overviewAnalytics.interaction({
            action: "folder-navigation",
            source: "breadcrumb",
            resourceType: "folder"
          });
      }}
    >
      <Breadcrumb
        aria-label="Folder path"
        className={styles.crumbs}
        trailingDivider
        items={[
          {
            label: <Icon name="home" label="Root folder" />,
            link: segments.length ? folderLink("/") : undefined,
            menu: segments.length ? undefined : folderMenu
          },
          ...segments.map((segment, index) => {
            const current = index === segments.length - 1;
            return {
              label: segment,
              link: current ? undefined : folderLink(`/${segments.slice(0, index + 1).join("/")}`),
              menu: current ? folderMenu : undefined
            };
          })
        ]}
      />
      {actions && <span className={styles.pathActions}>{actions}</span>}
    </div>
  );
}

export function EnvironmentAction({
  label,
  icon,
  environments,
  disabledReason,
  blockOf,
  onSelect
}: {
  label: string;
  icon: IconSource;
  environments: HeaderEnvironment[];
  disabledReason?: string;
  blockOf?: (environment: string) => string | undefined;
  onSelect: (environment: HeaderEnvironment) => void;
}) {
  const { reason } = environmentChoice(environments, disabledReason, blockOf);
  if (reason)
    return (
      <Button variant="ghost" icon={icon} iconOnly disabledReason={reason}>
        {label}
      </Button>
    );
  if (environments.length === 1)
    return (
      <Tooltip content={label}>
        <Button variant="ghost" icon={icon} iconOnly onClick={() => onSelect(environments[0])}>
          {label}
        </Button>
      </Tooltip>
    );
  return (
    <DropdownMenu>
      <Tooltip content={label}>
        <span className={styles.actionSlot}>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" icon={icon} iconOnly>
              {label}
            </Button>
          </DropdownMenuTrigger>
        </span>
      </Tooltip>
      <DropdownMenuContent align="start">
        <EnvironmentItems environments={environments} blockOf={blockOf} onSelect={onSelect} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export type QuickAddAnnotations = Pick<Secret, "comment" | "tags" | "metadata">;
type QuickAddAnnotation = "comment" | "tags" | "metadata";
const noAnnotations: QuickAddAnnotations = { comment: "", tags: [], metadata: [] };
const validName = /^[A-Za-z_][A-Za-z0-9_]*$/;
type QuickAddErrors = { name?: string; value?: string };
const ruleFailureHeading = "Secret validation failed:\n";

const quickAddServerErrors = (message: string, name: string): QuickAddErrors => {
  if (!message.startsWith(ruleFailureHeading))
    return message.includes("already exists") && message.includes(`'${name}'`)
      ? { name: message }
      : { value: message };
  const failures = message.slice(ruleFailureHeading.length).split("\n\n");
  const isNameFailure = (failure: string) => failure.startsWith(`Secret "${name}": key `);
  const describe = (matching: string[]) =>
    matching.length ? `${ruleFailureHeading}${matching.join("\n\n")}` : undefined;
  return {
    name: describe(failures.filter(isNameFailure)),
    value: describe(failures.filter((failure) => !isNameFailure(failure)))
  };
};

function QuickAddValue({
  ref,
  scope,
  multiple,
  readOnly,
  value,
  errorId,
  onChange,
  onSave,
  onReset
}: {
  ref: Ref<HTMLTextAreaElement & HTMLInputElement>;
  scope: Scope;
  multiple: boolean;
  readOnly: boolean;
  value: string;
  errorId?: string;
  onChange: (value: string) => void;
  onSave: () => void;
  onReset: () => void;
}) {
  const [editing, setEditing] = useState(false);
  useRequestBreadth(editing);
  return (
    <ReferenceEditor
      ref={ref}
      multiline
      masked
      value={value}
      scope={scope}
      onValueChange={onChange}
      onKeyDown={(event) => {
        if (readOnly) return;
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          onSave();
        }
        if (event.key === "Escape") onReset();
      }}
    >
      {(control) => (
        <Textarea
          {...control}
          onFocusCapture={() => setEditing(true)}
          onBlurCapture={() => setEditing(false)}
          readOnly={readOnly}
          rows={1}
          className={styles.inlineInput}
          aria-label="New secret value"
          aria-invalid={Boolean(errorId) || undefined}
          aria-describedby={errorId}
          placeholder={multiple ? "Add a secret value (applies to all)" : "Add a secret value"}
          autoComplete="off"
          spellCheck={false}
        />
      )}
    </ReferenceEditor>
  );
}

export function QuickAddRow({
  scope,
  multiple,
  environments,
  colSpan,
  existing,
  tagOptions,
  tagsBlock,
  canCreateTags,
  onCreate,
  onQueue,
  onPasteSecrets,
  typeMenu
}: {
  scope: Scope;
  multiple: boolean;
  environments: string[];
  colSpan: number;
  existing: string[];
  tagOptions: string[];
  tagsBlock?: string;
  canCreateTags: boolean;
  onCreate: (
    key: string,
    value: string,
    annotations: QuickAddAnnotations,
    onFieldError: (message: string) => void
  ) => Promise<boolean>;
  onQueue?: (key: string, value: string, annotations: QuickAddAnnotations) => void;
  onPasteSecrets: (parsed: ReturnType<typeof parsePastedEnv>) => void;
  typeMenu: ReactNode;
}) {
  const [key, setKey] = useState("");
  const [value, setValue] = useState("");
  const [errors, setErrors] = useState<QuickAddErrors>({});
  const errorId = useId();
  const [annotations, setAnnotations] = useState(noAnnotations);
  const [overlay, setOverlay] = useState<QuickAddAnnotation>();
  const [saving, setSaving] = useState(false);
  const valueRef = useRef<HTMLTextAreaElement & HTMLInputElement>(null);
  const keyRef = useRef<HTMLTextAreaElement>(null);
  const annotating = useRef(false);
  const resume = useRef<HTMLElement | null>(null);
  const annotated = Boolean(
    annotations.comment || annotations.tags.length || annotations.metadata.length
  );
  const dirty = Boolean(key || value || annotated);
  useOpenEdit(dirty && !saving, { survivesEnvironmentSwitch: true });
  const reset = () => {
    setKey("");
    setValue("");
    setErrors({});
    setAnnotations(noAnnotations);
  };
  const [draftPath, setDraftPath] = useState(scope.path);
  if (draftPath !== scope.path) {
    setDraftPath(scope.path);
    reset();
  }
  const name = key.trim();
  const pendingChanges = (): UnsavedChange[] =>
    environments.map((environment) => ({
      projectId: scope.project,
      environment,
      secretPath: scope.path,
      secretKey: name,
      secretValue: value,
      originalValue: "",
      isCreate: true,
      annotations
    }));
  const holdDrafts = useHeldDraft("quick-add", (draft) => {
    if (draft[0]?.secretPath !== scope.path) return;
    if (
      draft.length !== environments.length ||
      draft.some(({ environment }) => !environments.includes(environment))
    ) {
      holdDrafts(draft);
      return;
    }
    setKey(draft[0].secretKey);
    setValue(draft[0].secretValue);
    setAnnotations(draft[0].annotations ?? noAnnotations);
  });
  const { committing, release } = useUnsavedEdit(
    "quick-add",
    multiple && validName.test(name) && !existing.includes(name) && !saving,
    {
      getChanges: pendingChanges,
      settle: (committed, _review, submitted) => {
        release();
        const added = name
          ? pendingChanges().filter(
              (change) => !submitted.some((entry) => changeKey(entry) === changeKey(change))
            )
          : [];
        holdDrafts(
          [...submitted, ...added].filter(
            (change) => !committed.some((entry) => changeKey(entry) === changeKey(change))
          )
        );
        reset();
      },
      discard: () => {
        release();
        reset();
      }
    }
  );
  const overviewAnalytics = useOverviewAnalytics();
  const annotationSession = useRef<{ type: QuickAddAnnotation; initial: string }>(undefined);
  const annotationValue = (type: QuickAddAnnotation, from: QuickAddAnnotations) =>
    JSON.stringify(from[type]);
  const isEmptyAnnotation = (type: QuickAddAnnotation, from: QuickAddAnnotations) =>
    type === "comment" ? !from.comment : !from[type].length;
  const closeAnnotation = (saved?: QuickAddAnnotations) => {
    const session = annotationSession.current;
    if (!session) return;
    annotationSession.current = undefined;
    const change =
      saved && annotationValue(session.type, saved) !== session.initial
        ? annotationChange(
            isEmptyAnnotation(session.type, annotations),
            isEmptyAnnotation(session.type, saved)
          )
        : undefined;
    overviewAnalytics.annotation({
      annotationType: session.type,
      entryPoint: "quick-add",
      phase: change ? "staged" : "canceled",
      change
    });
  };
  const openAnnotation = (type: QuickAddAnnotation) => {
    if (annotationSession.current?.type === type) return;
    closeAnnotation();
    annotationSession.current = { type, initial: annotationValue(type, annotations) };
    overviewAnalytics.annotation({
      annotationType: type,
      entryPoint: "quick-add",
      phase: "opened"
    });
  };
  const finishAnnotating = () => {
    closeAnnotation();
    setOverlay(undefined);
    (resume.current ?? valueRef.current)?.focus();
    annotating.current = false;
  };
  const annotate = (patch: Partial<QuickAddAnnotations>) => {
    closeAnnotation({ ...annotations, ...patch });
    setAnnotations((current) => ({ ...current, ...patch }));
    finishAnnotating();
  };
  const nameProblem = () => {
    if (!name) return "Secret name is required";
    if (!validName.test(name))
      return "Use letters, numbers and underscores, starting with a letter or underscore";
    if (existing.includes(name)) return "A secret with this name already exists";
    return undefined;
  };
  const save = (queue = false) => {
    const problem = nameProblem();
    setErrors({ name: problem });
    if (problem) {
      if (!queue) keyRef.current?.focus();
      return;
    }
    if (queue && onQueue) {
      onQueue(name, value, annotations);
      reset();
      return;
    }
    setSaving(true);
    const savedFrom = document.activeElement;
    onCreate(name, value, annotations, (message) => {
      const failed = quickAddServerErrors(message, name);
      setErrors(failed);
      if (failed.name && document.activeElement === savedFrom) keyRef.current?.focus();
    })
      .then((ok) => {
        if (ok) reset();
      })
      .finally(() => setSaving(false));
  };
  return (
    <TableRow
      className={`${styles.row} ${styles.quickAdd}`}
      focused={Boolean(overlay)}
      onBlurCapture={(event) => {
        if (
          annotating.current ||
          saving ||
          !onQueue ||
          !key.trim() ||
          event.currentTarget.contains(event.relatedTarget as Node)
        )
          return;
        save(true);
      }}
    >
      <TableCell pin="start" selection divider={false}>
        <span className={styles.iconSlot}>
          {dirty ? (
            <Button
              variant="ghost"
              size="icon-row"
              iconOnly
              icon="plus"
              disabledReason="Finish or clear this secret first"
            >
              Add another resource type
            </Button>
          ) : (
            typeMenu
          )}
        </span>
      </TableCell>
      <TableCell pin="start" pinOffset="var(--cipher-size-row)" className={styles.nameCell}>
        <div className={styles.nameLine}>
          <NameField
            ref={keyRef}
            aria-label="New secret name"
            placeholder="Add a secret name or paste a .env"
            value={key}
            readOnly={committing}
            aria-invalid={Boolean(errors.name) || undefined}
            aria-describedby={errors.name ? `${errorId}-name` : undefined}
            onValueChange={(next) => {
              setKey(next);
              setErrors({});
            }}
            onPaste={(event) => {
              const { selectionStart, selectionEnd, value: current } = event.currentTarget;
              if (key && !(selectionStart === 0 && selectionEnd === current.length)) return;
              const entries = Object.entries(parsePastedEnv(event.clipboardData.getData("text")));
              if (!entries.length) return;
              event.preventDefault();
              if (entries.length > 1) {
                onPasteSecrets(Object.fromEntries(entries));
                return;
              }
              setKey(entries[0][0]);
              setValue(entries[0][1].value);
              setErrors({});
              setTimeout(() => valueRef.current?.focus(), 0);
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              valueRef.current?.focus();
            }}
          />
          <Annotations
            secret={{ name: key.trim(), ...annotations }}
            onOpen={(next) => {
              annotating.current = true;
              resume.current = keyRef.current;
              openAnnotation(next);
              setOverlay(next);
            }}
          />
          {key.trim() && (
            <Popover
              open={Boolean(overlay)}
              onOpenChange={(next) => {
                if (!next) finishAnnotating();
              }}
            >
              <PopoverAnchor asChild>
                <AnnotateMenu
                  revealed
                  label="new secret"
                  annotations={annotations}
                  tagsBlock={tagsBlock}
                  reminderBlock="Create the secret to add a reminder"
                  onOpenChange={(next) => {
                    if (!next) return;
                    annotating.current = true;
                    resume.current =
                      document.activeElement === valueRef.current
                        ? valueRef.current
                        : keyRef.current;
                  }}
                  onChoose={(kind) => {
                    if (kind && kind !== "reminder") {
                      openAnnotation(kind);
                      setOverlay(kind);
                    } else finishAnnotating();
                  }}
                />
              </PopoverAnchor>
              <PopoverContent
                draggable
                align="start"
                className={
                  overlay === "metadata" ? styles.metadataPopover : styles.annotationPopover
                }
                onCloseAutoFocus={(event) => event.preventDefault()}
              >
                {overlay === "comment" && (
                  <CommentForm
                    comment={annotations.comment}
                    canEdit
                    onClose={finishAnnotating}
                    onSave={(comment) => annotate({ comment })}
                  />
                )}
                {overlay === "tags" && (
                  <TagForm
                    tags={annotations.tags}
                    options={tagOptions}
                    canEdit
                    canCreate={canCreateTags}
                    onClose={finishAnnotating}
                    onSave={(tags) => annotate({ tags })}
                  />
                )}
                {overlay === "metadata" && (
                  <MetadataForm
                    metadata={annotations.metadata}
                    canEdit
                    onClose={finishAnnotating}
                    onSave={(metadata) => annotate({ metadata })}
                  />
                )}
              </PopoverContent>
            </Popover>
          )}
        </div>
        {errors.name && (
          <span id={`${errorId}-name`} role="alert" className={styles.fieldError}>
            {errors.name}
          </span>
        )}
      </TableCell>
      <TableCell
        pin={multiple ? "viewport" : undefined}
        colSpan={colSpan}
        className={styles.valueCell}
      >
        <div className={styles.nameLine}>
          <QuickAddValue
            ref={valueRef}
            scope={scope}
            multiple={multiple}
            readOnly={committing}
            value={value}
            errorId={errors.value && `${errorId}-value`}
            onChange={(next) => {
              setValue(next);
              setErrors((current) => ({ ...current, value: undefined }));
            }}
            onSave={save}
            onReset={reset}
          />
          {dirty && (
            <span className={styles.quickActions}>
              <Button
                variant="ghost"
                size="xs"
                disabledReason={committing ? "Wait for pending changes to save" : undefined}
                onClick={reset}
              >
                Undo
              </Button>
              <Button
                size="xs"
                loading={saving}
                disabledReason={committing ? "Wait for pending changes to save" : undefined}
                onClick={() => save()}
              >
                Save
              </Button>
            </span>
          )}
        </div>
        {errors.value && (
          <span id={`${errorId}-value`} role="alert" className={styles.fieldError}>
            {errors.value}
          </span>
        )}
      </TableCell>
    </TableRow>
  );
}

export function MobileAddRow({ typeMenu, onAdd }: { typeMenu: ReactNode; onAdd: () => void }) {
  return (
    <TableRow className={styles.row}>
      <TableCell selection divider={false}>
        <span className={styles.iconSlot}>{typeMenu}</span>
      </TableCell>
      <TableCell className={styles.nameCell}>
        <div className={`${styles.nameLine} ${styles.subtle}`}>
          <RowButton glyph={false} onClick={onAdd}>
            Add a secret
          </RowButton>
        </div>
      </TableCell>
    </TableRow>
  );
}

export function ResourceCount({ counts }: { counts: Partial<Record<ResourceKind, number>> }) {
  const order: ResourceKind[] = [
    "import",
    "folder",
    "dynamic",
    "rotation",
    "honey",
    "proxy",
    "secret"
  ];
  return (
    <span className={styles.resourceCount}>
      {order
        .filter((kind) => counts[kind])
        .map((kind) => (
          <Tooltip
            key={kind}
            content={`Total ${filterKinds
              .find((entry) => entry.value === kind)
              ?.label.toLowerCase()
              .replace(/s$/, "")} count matching filters`}
          >
            <span className={styles.countItem}>
              <ResourceKindIcon kind={kind} />
              {counts[kind]}
            </span>
          </Tooltip>
        ))}
    </span>
  );
}
