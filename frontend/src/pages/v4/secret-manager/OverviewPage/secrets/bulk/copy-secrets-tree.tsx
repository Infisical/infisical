import { type ReactNode, useMemo, useState } from "react";
import { Badge } from "@infisical/cipher/ui/badge";
import { FileTree, type FileTreeNode } from "@infisical/cipher/ui/file-tree";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Tabs } from "@infisical/cipher/ui/tabs";
import { Tooltip } from "@infisical/cipher/ui/tooltip";

import {
  filterCopyPreviewSecrets,
  getRelativeCopyPath,
  isCopySecretSelectable,
  normalizeCopyPath
} from "@app/helpers/copySecrets";
import type { CopySecretsFolder, CopySecretsSource } from "@app/helpers/copySecrets.types";

import { ResourceKindIcon } from "../../../resource-kind-icon";

import styles from "./copy-secrets.module.css";

type FolderNode = {
  name: string;
  path: string;
  secrets: CopySecretsSource[];
  folders: FolderNode[];
  previewStatus?: "new";
  hasPreviewChanges: boolean;
};

export type PreviewFilter = "all" | "changes";

const getRestrictionLabel = (secret: CopySecretsSource) => {
  if (secret.isRotated) return "Managed rotation";
  if (secret.isHoneyToken) return "Honey token";
  if (secret.isValueHidden) return "No value access";
  return undefined;
};

const getRestrictionDescription = (secret: CopySecretsSource) => {
  if (secret.isRotated) return "Rotated secrets cannot be copied.";
  if (secret.isHoneyToken) return "Honey token secrets cannot be copied.";
  return "You can't read this value, so only the key is copied. Existing destination values are kept.";
};

const getPreviewLabel = (status: NonNullable<CopySecretsSource["previewStatus"]>) => {
  if (status === "new") return "New";
  if (status === "overwrite") return "Overwrite";
  return "Conflict";
};

const getPreviewDescription = (secret: CopySecretsSource) =>
  [
    secret.previewStatus === "conflict" &&
      "This key already exists. You choose to overwrite or skip it when you copy.",
    secret.isValueHidden && "Only the key is copied. Existing destination values are kept."
  ]
    .filter(Boolean)
    .join(" ");

const createTree = (
  secrets: CopySecretsSource[],
  folders: CopySecretsFolder[],
  sourcePath: string
): FolderNode => {
  const root: FolderNode = {
    name: normalizeCopyPath(sourcePath),
    path: normalizeCopyPath(sourcePath),
    secrets: [],
    folders: [],
    hasPreviewChanges: false
  };

  const ensureFolder = (path: string) => {
    const relativePath = getRelativeCopyPath(path, sourcePath);
    if (relativePath === null) return null;
    let node = root;
    relativePath
      .split("/")
      .filter(Boolean)
      .forEach((segment) => {
        let child = node.folders.find(({ name }) => name === segment);
        if (!child) {
          child = {
            name: segment,
            path: `${node.path === "/" ? "" : node.path}/${segment}`,
            secrets: [],
            folders: [],
            hasPreviewChanges: false
          };
          node.folders.push(child);
        }
        node = child;
      });
    return node;
  };
  folders.forEach((folder) => {
    const node = ensureFolder(folder.path);
    if (node) node.previewStatus = folder.previewStatus;
  });
  secrets.forEach((secret) => ensureFolder(secret.path)?.secrets.push(secret));

  const setPreviewChanges = (node: FolderNode): FolderNode => {
    const childFolders = node.folders.map(setPreviewChanges);
    return {
      ...node,
      folders: childFolders,
      hasPreviewChanges:
        Boolean(node.previewStatus) ||
        node.secrets.some(({ previewStatus }) => Boolean(previewStatus)) ||
        childFolders.some(({ hasPreviewChanges }) => hasPreviewChanges)
    };
  };

  return setPreviewChanges(root);
};

const FOLDER_PREFIX = "folder:";
const NO_FOLDER_PATHS: string[] = [];
const SECRET_PREFIX = "secret:";

const byName = <T extends { name: string }>(left: T, right: T) =>
  left.name.localeCompare(right.name);

const countSelectable = (node: FolderNode, counts: Map<string, number>): number => {
  const count =
    node.secrets.filter(isCopySecretSelectable).length +
    node.folders.reduce((sum, child) => sum + countSelectable(child, counts), 0);
  counts.set(node.path, count);
  return count;
};

const countAll = (node: FolderNode, counts: Map<string, number>): number => {
  const count =
    node.secrets.length + node.folders.reduce((sum, child) => sum + countAll(child, counts), 0);
  counts.set(node.path, count);
  return count;
};

function StatusBadge({
  name,
  label,
  description,
  tone
}: {
  name: string;
  label: string;
  description: string;
  tone: "soft" | "outline" | "warn";
}) {
  const badge = <Badge tone={tone}>{label}</Badge>;
  if (!description) return badge;
  return (
    <Tooltip content={description}>
      <button type="button" className={styles.badgeButton} aria-label={`${name}: ${label}`}>
        {badge}
      </button>
    </Tooltip>
  );
}

const toNodes = ({
  node,
  counts,
  isDisabled,
  isReadOnly,
  isChangePreview
}: {
  node: FolderNode;
  counts: Map<string, number>;
  isDisabled: boolean;
  isReadOnly: boolean;
  isChangePreview: boolean;
}): FileTreeNode => {
  let meta: ReactNode = `${counts.get(node.path) ?? 0} secrets`;
  if (node.previewStatus) meta = <Badge tone="outline">New folder</Badge>;
  return {
    id: `${FOLDER_PREFIX}${node.path}`,
    name: node.name,
    type: "folder",
    meta,
    muted: isChangePreview && !node.hasPreviewChanges,
    children: [
      ...[...node.secrets].sort(byName).map((secret): FileTreeNode => {
        const restrictionLabel = isReadOnly ? undefined : getRestrictionLabel(secret);
        return {
          id: `${SECRET_PREFIX}${secret.id}`,
          name: secret.name,
          type: "file",
          icon: "key",
          disabled: !isReadOnly && (isDisabled || !isCopySecretSelectable(secret)),
          muted: isChangePreview && !secret.previewStatus,
          meta: (restrictionLabel || secret.previewStatus) && (
            <>
              {restrictionLabel && (
                <StatusBadge
                  name={secret.name}
                  label={restrictionLabel}
                  description={getRestrictionDescription(secret)}
                  tone="soft"
                />
              )}
              {secret.previewStatus && (
                <StatusBadge
                  name={secret.name}
                  label={getPreviewLabel(secret.previewStatus)}
                  description={getPreviewDescription(secret)}
                  tone={secret.previewStatus === "new" ? "outline" : "warn"}
                />
              )}
            </>
          )
        };
      }),
      ...[...node.folders]
        .sort(byName)
        .map((folder) => toNodes({ node: folder, counts, isDisabled, isReadOnly, isChangePreview }))
    ]
  };
};

const collectFolderIds = (node: FileTreeNode, folders: string[]) => {
  if (node.type === "folder") folders.push(node.id);
  node.children?.forEach((child) => collectFolderIds(child, folders));
};

type FolderSelection = { secretIds: string[]; folderPaths: string[] };

const collectSelections = (
  node: FolderNode,
  selections: Map<string, FolderSelection>
): FolderSelection => {
  const children = node.folders.map((folder) => collectSelections(folder, selections));
  const selection = {
    secretIds: [
      ...node.secrets.filter(isCopySecretSelectable).map(({ id }) => id),
      ...children.flatMap(({ secretIds }) => secretIds)
    ],
    folderPaths: [
      ...(node.path === "/" ? [] : [node.path]),
      ...children.flatMap(({ folderPaths }) => folderPaths)
    ]
  };
  selections.set(node.path, selection);
  return selection;
};

export function CopySecretsTree({
  secrets,
  sourcePath,
  folders,
  selectedIds,
  selectedFolderPaths = NO_FOLDER_PATHS,
  isDisabled = false,
  isReadOnly = false,
  showChangesFilter = false,
  previewFilter: controlledPreviewFilter,
  onPreviewFilterChange,
  idPrefix = "copy-secrets",
  onSelectionChange
}: {
  secrets: CopySecretsSource[];
  sourcePath: string;
  folders: CopySecretsFolder[];
  selectedIds: string[];
  selectedFolderPaths?: string[];
  isDisabled?: boolean;
  isReadOnly?: boolean;
  showChangesFilter?: boolean;
  previewFilter?: PreviewFilter;
  onPreviewFilterChange?: (filter: PreviewFilter) => void;
  idPrefix?: string;
  onSelectionChange: (selectedIds: string[], folderPaths: string[]) => void;
}) {
  const [search, setSearch] = useState("");
  const [internalPreviewFilter, setInternalPreviewFilter] = useState<PreviewFilter>("changes");
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const previewFilter = controlledPreviewFilter ?? internalPreviewFilter;
  const rootPath = normalizeCopyPath(sourcePath);
  const scopedSecrets = useMemo(
    () => filterCopyPreviewSecrets({ secrets, rootPath: sourcePath }),
    [secrets, sourcePath]
  );
  const changedSecrets = useMemo(
    () =>
      filterCopyPreviewSecrets({
        secrets: scopedSecrets,
        rootPath: sourcePath,
        changesOnly: true
      }),
    [scopedSecrets, sourcePath]
  );
  const previewSecrets =
    showChangesFilter && previewFilter === "changes" ? changedSecrets : scopedSecrets;
  const query = search.trim().toLocaleLowerCase();
  const filteredSecrets = useMemo(
    () =>
      query
        ? previewSecrets.filter(
            ({ name, path }) =>
              name.toLocaleLowerCase().includes(query) || path.toLocaleLowerCase().includes(query)
          )
        : previewSecrets,
    [previewSecrets, query]
  );
  const scopedFolders = useMemo(
    () => folders.filter(({ path }) => getRelativeCopyPath(path, sourcePath) !== null),
    [folders, sourcePath]
  );
  const filteredFolders = useMemo(
    () =>
      scopedFolders.filter(
        (folder) =>
          (!showChangesFilter || previewFilter === "all" || folder.previewStatus) &&
          (!query || folder.path.toLocaleLowerCase().includes(query))
      ),
    [scopedFolders, showChangesFilter, previewFilter, query]
  );
  const { items, folderIds } = useMemo(() => {
    const counts = new Map<string, number>();
    if (isReadOnly) countAll(createTree(filteredSecrets, filteredFolders, sourcePath), counts);
    else countSelectable(createTree(scopedSecrets, scopedFolders, sourcePath), counts);
    const root = toNodes({
      node: createTree(filteredSecrets, filteredFolders, sourcePath),
      counts,
      isDisabled,
      isReadOnly,
      isChangePreview: showChangesFilter
    });
    const allFolders: string[] = [];
    collectFolderIds(root, allFolders);
    return { items: [root], folderIds: allFolders };
  }, [
    filteredSecrets,
    filteredFolders,
    scopedSecrets,
    scopedFolders,
    sourcePath,
    isDisabled,
    isReadOnly,
    showChangesFilter
  ]);
  // A folder selects everything under it, including what the filter hides, so its state and its
  // toggle come from the unfiltered tree.
  const folderSelections = useMemo(() => {
    const selections = new Map<string, FolderSelection>();
    if (!isReadOnly)
      collectSelections(createTree(scopedSecrets, scopedFolders, sourcePath), selections);
    return selections;
  }, [isReadOnly, scopedSecrets, scopedFolders, sourcePath]);
  const checkedIds = useMemo(() => {
    const secretSet = new Set(selectedIds);
    const folderSet = new Set(selectedFolderPaths);
    const fullFolders = [...folderSelections].flatMap(([path, { secretIds, folderPaths }]) =>
      secretIds.length + folderPaths.length > 0 &&
      secretIds.every((id) => secretSet.has(id)) &&
      folderPaths.every((folderPath) => folderSet.has(folderPath))
        ? [`${FOLDER_PREFIX}${path}`]
        : []
    );
    return [...selectedIds.map((id) => `${SECRET_PREFIX}${id}`), ...fullFolders];
  }, [selectedIds, selectedFolderPaths, folderSelections]);
  const applyCheckedChange = (ids: string[]) => {
    const previous = new Set(checkedIds);
    const next = new Set(ids);
    const secretSet = new Set(selectedIds);
    const folderSet = new Set(selectedFolderPaths);
    const toggle = (id: string, isChecked: boolean) => {
      if (id.startsWith(SECRET_PREFIX)) {
        const secretId = id.slice(SECRET_PREFIX.length);
        if (isChecked) secretSet.add(secretId);
        else secretSet.delete(secretId);
        return;
      }
      const selection = folderSelections.get(id.slice(FOLDER_PREFIX.length));
      selection?.secretIds.forEach((secretId) =>
        isChecked ? secretSet.add(secretId) : secretSet.delete(secretId)
      );
      selection?.folderPaths.forEach((path) =>
        isChecked ? folderSet.add(path) : folderSet.delete(path)
      );
    };
    previous.forEach((id) => !next.has(id) && toggle(id, false));
    next.forEach((id) => !previous.has(id) && toggle(id, true));
    onSelectionChange([...secretSet], [...folderSet]);
  };
  const selectionCountLabel = `${selectedIds.length} ${selectedIds.length === 1 ? "secret" : "secrets"} and ${selectedFolderPaths.length} ${selectedFolderPaths.length === 1 ? "folder" : "folders"} selected`;
  let countLabel = selectionCountLabel;
  if (isReadOnly) {
    let countUnit = previewSecrets.length === 1 ? "item" : "items";
    if (previewFilter === "changes") countUnit = "changes";
    countLabel = `${previewSecrets.length} ${countUnit}`;
  }

  let emptyMessage =
    scopedSecrets.length || scopedFolders.length
      ? "No secrets or folders match this filter."
      : "No accessible secrets or folders found.";
  if (showChangesFilter && previewFilter === "changes" && !previewSecrets.length) {
    emptyMessage = "No changes to preview.";
  }

  return (
    <div id={`${idPrefix}-selection`} className={styles.treePane}>
      <div className={styles.treeToolbar}>
        <Input
          icon="search"
          className={styles.grow}
          aria-label="Filter secrets and folders"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.preventDefault();
          }}
          placeholder="Filter keys or folders..."
        />
        {showChangesFilter && (
          <Tabs
            variant="segmented"
            label="Destination preview"
            value={previewFilter}
            onValueChange={(value) => {
              const nextFilter = value as PreviewFilter;
              setInternalPreviewFilter(nextFilter);
              onPreviewFilterChange?.(nextFilter);
            }}
            tabs={[
              { value: "all", label: "All", count: scopedSecrets.length + scopedFolders.length },
              {
                value: "changes",
                label: "Changes",
                count:
                  changedSecrets.length +
                  scopedFolders.filter((folder) => folder.previewStatus).length
              }
            ]}
          />
        )}
        {!showChangesFilter && isReadOnly && (
          <span className={styles.treeCount} aria-live="polite">
            {countLabel}
          </span>
        )}
        {!isReadOnly && (
          <span className={styles.treeCount} aria-live="polite">
            <span className={styles.srOnly}>{selectionCountLabel}</span>
            <span className={styles.countItem} aria-hidden>
              <Icon name="key" size="var(--cipher-size-icon-small)" />
              {selectedIds.length}
            </span>
            <span className={styles.countItem} aria-hidden>
              <ResourceKindIcon kind="folder" size="var(--cipher-size-icon-small)" />
              {selectedFolderPaths.length}
            </span>
          </span>
        )}
      </div>
      <div className={styles.treeScroll}>
        {filteredSecrets.length || filteredFolders.length ? (
          <FileTree
            label={`Secrets under ${rootPath}`}
            items={items}
            selectable="none"
            truncate="end"
            expanded={folderIds.filter((id) => !collapsed.has(id))}
            onExpandedChange={(ids) => {
              const open = new Set(ids);
              setCollapsed(new Set(folderIds.filter((id) => !open.has(id))));
            }}
            checkable={!isReadOnly}
            checkedIds={checkedIds}
            onCheckedChange={applyCheckedChange}
          />
        ) : (
          <div className={styles.treeEmpty}>{emptyMessage}</div>
        )}
      </div>
    </div>
  );
}
