import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState
} from "react";
import { useIsMobile } from "@infisical/cipher/hooks/use-mobile";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  DiscardChangesAlertDialog
} from "@infisical/cipher/ui/alert-dialog";
import { Button } from "@infisical/cipher/ui/button";
import { ButtonGroup, ButtonGroupText } from "@infisical/cipher/ui/button-group";
import { Checkbox } from "@infisical/cipher/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger
} from "@infisical/cipher/ui/dropdown-menu";
import { EmptyScope, EmptyState } from "@infisical/cipher/ui/empty";
import { FloatingActionBar } from "@infisical/cipher/ui/floating-action-bar";
import { Icon } from "@infisical/cipher/ui/icon";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { Pagination } from "@infisical/cipher/ui/pagination";
import { Skeleton } from "@infisical/cipher/ui/skeleton";
import {
  Table,
  TableActionsHead,
  TableBody,
  TableCell,
  TableHead,
  TableHeadButton,
  TableHeader,
  TableRow
} from "@infisical/cipher/ui/table";
import { Heading } from "@infisical/cipher/ui/text";
import { Tooltip } from "@infisical/cipher/ui/tooltip";
import { replaceEqualDeep } from "@tanstack/react-query";
import {
  Link,
  useBlocker,
  useNavigate,
  useParams,
  useRouter,
  useSearch
} from "@tanstack/react-router";
import { isAxiosError } from "axios";
import {
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
  EyeIcon,
  EyeOffIcon,
  GitCommitIcon,
  SaveIcon
} from "lucide-react";

import { PageTitle } from "@app/components/PageTitle";
import { OverviewFileDrop } from "@app/components/secrets/OverviewFileDrop";
import {
  ProjectPermissionActions,
  ProjectPermissionDynamicSecretActions,
  ProjectPermissionHoneyTokenActions,
  ProjectPermissionSecretActions,
  ProjectPermissionSecretFolderActions,
  ProjectPermissionSecretRotationActions,
  ProjectPermissionSecretSyncActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import {
  downloadTxtFile,
  formatSecretEnvFile,
  getSecretEnvFileEntryCount
} from "@app/helpers/download";
import { normalizeFolderPath } from "@app/helpers/folderAccess";
import { HONEY_TOKEN_DEFAULT_SECRET_NAMES } from "@app/helpers/honeyTokens";
import { useLocalStorageState } from "@app/hooks";
import { DashboardSecretsOrderBy } from "@app/hooks/api/dashboard/types";
import type { TCreateDynamicSecretDTO } from "@app/hooks/api/dynamicSecret/types";
import { OrderByDirection } from "@app/hooks/api/generic/types";
import { HoneyTokenManagedBy, HoneyTokenType } from "@app/hooks/api/honeyTokens/enums";
import { ProjectVersion } from "@app/hooks/api/projects/types";
import type { TProxiedServiceCredentialInput } from "@app/hooks/api/proxiedServices/types";
import { wasErrorReported } from "@app/hooks/api/reactQuery";
import { ReservedFolders } from "@app/hooks/api/secretFolders/types";
import type { SecretRotation } from "@app/hooks/api/secretRotationsV2/enums";
import type {
  TCreateSecretRotationV2DTO,
  TUpdateSecretRotationV2DTO
} from "@app/hooks/api/secretRotationsV2/types";
import type { SecretSync } from "@app/hooks/api/secretSyncs/enums";
import type { TCreateSecretSyncDTO } from "@app/hooks/api/secretSyncs/types";
import { ApiErrorTypes, type TApiErrors } from "@app/hooks/api/types";
import { type EnvironmentScrollProps, useEnvironmentScroll } from "@app/hooks/useEnvironmentScroll";
import { groupBy } from "@app/lib/fn/array";
import { hasSecretReadValueOrDescribePermission } from "@app/lib/fn/permission";

import { useProjectPermission } from "../../access/permissions";
import { dismissToast, errorMessage, toast, warned } from "../../access/toast";
import { copyText } from "../../clipboard";
import { usePageSize } from "../../components/use-page-size";
import { useSearchPending } from "../../components/use-search-pending";
import { useV4Adapter } from "../../data/adapters";
import type { ScopeState } from "../../data/secrets/contract";
import { orgHref, v4Path } from "../../links";
import { nameLabel, useProjectName } from "../../shell/resource-name";
import { withoutDefaults } from "../search-defaults";
import { TabSection } from "../SecretApprovalsPage/tabs";
import { useEnsureTags, useResourceApply } from "./bridge/apply";
import { toPendingChanges, toUnsavedPendingChanges } from "./bridge/commit";
import { BreadthContext, useScopeSecrets } from "./bridge/scopes";
import { useSecretValues } from "./bridge/values";
import { buildResources, toImportedSecret, valueKey } from "./bridge/view-model";
import {
  importName,
  readableValue,
  type Resource,
  type ResourceApplyOptions,
  resourceKey,
  type ResourceKind,
  selectionKey,
  scopeMatches,
  type Secret,
  setEnvironmentOptions
} from "./secrets-model";
import { SecretsActivationNudge, useSecretsActivationNudge } from "./secrets/activation-nudge";
import { AgentProxyMovedDialog } from "./secrets/agent-proxy-moved-dialog";
import { DependentsLookup } from "./secrets/batch/dependents-lookup";
import { DraftsElsewhereLine } from "./secrets/batch/drafts-elsewhere";
import { hasUnsettledEdit, OpenEditsContext, useOpenEdits } from "./secrets/batch/open-edits";
import {
  movePending,
  type PendingChange,
  pendingIn,
  pendingMarks,
  pendingTarget,
  rebasePending,
  stagePending,
  withPending
} from "./secrets/batch/pending";
import { commitLabel, ReviewSheet } from "./secrets/batch/review-sheet";
import { isSaveShortcut } from "./secrets/batch/save-shortcut";
import {
  changeKey,
  type UnsavedChange,
  UnsavedEditsContext,
  useUnsavedEdits
} from "./secrets/batch/unsaved-edits";
import { BulkTagDialog } from "./secrets/bulk/bulk-tag-dialog";
import { type CopySecretsInvocation, CopySecretsSheet } from "./secrets/bulk/copy-secrets-sheet";
import { MoveSecretsDialog } from "./secrets/bulk/move-secrets-dialog";
import { useChangeRequestToast } from "./secrets/change-request-toast";
import { ColumnResize } from "./secrets/column-resize";
import { CommitHistorySheet } from "./secrets/commits/commit-history-sheet";
import { createdSecretsShare } from "./secrets/created-share";
import { DeleteDialog } from "./secrets/delete-dialog";
import { type DeleteOutcome, formatList, outcomeKey, targetNoun } from "./secrets/delete-targets";
import { AddEnvironmentDialog, EnvironmentPicker } from "./secrets/environment-picker";
import {
  type ExternalImportSource,
  useExternalImports
} from "./secrets/external-import/external-import";
import { ExternalImportOverlay } from "./secrets/external-import/external-import-overlay";
import { addFlows, type ApplyFeedback, type FlowFeedback, type NewResource } from "./secrets/flows";
import { CreateFolderInDialog } from "./secrets/flows/create-folder-in-dialog";
import { childPath, environmentLabel } from "./secrets/flows/shared";
import {
  type ImportSecretsRequest,
  ImportSecretsSheet
} from "./secrets/import-secrets/import-secrets-sheet";
import {
  countBucket,
  flowOutcome,
  type FlowSession,
  OverviewAnalyticsProvider,
  useOverviewAnalyticsScope
} from "./secrets/overview-analytics";
import {
  managerKey,
  ROW_ACTION_SLOTS,
  type RowContext,
  type SecretManager,
  selectableKinds,
  TruncatedLabel,
  useStableHandlers
} from "./secrets/overview-cells";
import { PendingApprovalsBadge } from "./secrets/pending-approvals-badge";
import { usePlanGateHost } from "./secrets/plan-gates";
import { ProjectUpgradeState } from "./secrets/project-upgrade";
import { RequestAccessLine } from "./secrets/request-access-line";
import {
  DUPLICATE_KEY_REASON,
  FolderRow,
  ImportRow,
  type ImportSource,
  KindRow
} from "./secrets/resource-rows";
import { ConfirmDependentsDialog } from "./secrets/row-actions/confirm-dependents-dialog";
import { DynamicSecretActions } from "./secrets/row-actions/dynamic-secret-actions";
import { EditFolderDialog } from "./secrets/row-actions/edit-folder-dialog";
import { FolderActions } from "./secrets/row-actions/folder-actions";
import { HoneyTokenActions } from "./secrets/row-actions/honey-token-actions";
import { ImportActions } from "./secrets/row-actions/import-actions";
import { useManagedBlock } from "./secrets/row-actions/permissions";
import { ProxiedServiceActions } from "./secrets/row-actions/proxied-service-actions";
import type { Dependent } from "./secrets/row-actions/references-dialog";
import { RotationActions } from "./secrets/row-actions/rotation-actions";
import { ShareSecretSheet } from "./secrets/row-actions/share-secret-sheet";
import type { RowAction, SecretUpdate } from "./secrets/row-actions/types";
import { ResourceSearchInput, SearchAllFoldersSheet } from "./secrets/search/search-all-folders";
import { type ReferenceSource, ReferenceSourceProvider } from "./secrets/secret-references";
import { SecretRow, type SecretRowHandlers } from "./secrets/secret-row";
import { CreateSecretSyncSheet } from "./secrets/secret-sync/create-secret-sync-sheet";
import {
  useAddHoneyTokenTriggerAlert,
  useAddRotationFailureAlert,
  useAddSyncFailureAlert,
  useUpdateHoneyTokenTriggerAlert
} from "./secrets/secret-sync/failure-alert";
import { SecretSyncStatusBadge } from "./secrets/secret-sync/secret-sync-status-badge";
import type { LocalSecretSync } from "./secrets/secret-sync/sync-model";
import {
  type AddNewBlocks,
  AddNewMenu,
  EnvironmentAction,
  EnvironmentItems,
  environmentChoice,
  type ExportCount,
  ExportMenu,
  exportBlockOf,
  FolderBreadcrumbBar,
  type QuickAddAnnotations,
  MobileAddRow,
  QuickAddRow,
  ResourceCount,
  ResourceFilterMenu
} from "./secrets/toolbar";

import styles from "./secrets/overview.module.css";

type Of<K extends ResourceKind> = Extract<Resource, { kind: K }>;

type Editable = Of<"secret" | "folder">;
type SortField = "name" | "updatedAt" | "createdAt";
type Sort = { field: SortField; direction: "asc" | "desc"; environment?: string };
const LONG_PRESS_MS = 700;
const overviewOrder: ResourceKind[] = [
  "import",
  "folder",
  "dynamic",
  "rotation",
  "honey",
  "proxy",
  "secret"
];
const sortOptions: {
  value: string;
  label: string;
  chip: string;
  field: SortField;
  direction: "asc" | "desc";
}[] = [
  {
    value: "name-asc",
    label: "Name (A to Z)",
    chip: "Name, A to Z",
    field: "name",
    direction: "asc"
  },
  {
    value: "name-desc",
    label: "Name (Z to A)",
    chip: "Name, Z to A",
    field: "name",
    direction: "desc"
  },
  {
    value: "updatedAt-desc",
    label: "Last edited (new)",
    chip: "Last edited, newest",
    field: "updatedAt",
    direction: "desc"
  },
  {
    value: "updatedAt-asc",
    label: "Last edited (old)",
    chip: "Last edited, oldest",
    field: "updatedAt",
    direction: "asc"
  },
  {
    value: "createdAt-desc",
    label: "Created (new)",
    chip: "Created, newest",
    field: "createdAt",
    direction: "desc"
  },
  {
    value: "createdAt-asc",
    label: "Created (old)",
    chip: "Created, oldest",
    field: "createdAt",
    direction: "asc"
  }
];

const ROUTE = v4Path("/organizations/$orgId/projects/secret-management/$projectId/overview");
const filterRowTypes: Record<ResourceKind, string> = {
  secret: "secret",
  folder: "folder",
  dynamic: "dynamic",
  rotation: "rotation",
  import: "import",
  honey: "honeyToken",
  proxy: "proxiedService"
};
const parseList = (value?: string) =>
  (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
const ALL_ENVIRONMENTS: string[] = [];
const errorText = (error: unknown) => errorMessage(error) || "Please try again.";
const secretsCopied = (count: number) =>
  `${count} ${count === 1 ? "secret" : "secrets"} copied to clipboard`;
const fieldErrorText = (error: unknown) =>
  isAxiosError(error) && error.response?.status === 400 ? errorMessage(error) : undefined;

function EnvironmentPager(props: EnvironmentScrollProps) {
  const page = useEnvironmentScroll(props);
  if (!page) return null;
  return (
    <div className={styles.environmentPager}>
      <span aria-live="polite">
        <span className={styles.bandLabel}>Environments </span>
        {page.position}
      </span>
      <Button
        variant="ghost"
        size="icon-xs"
        icon="chev-left"
        iconOnly
        disabledReason={page.previous ? undefined : "Already at the start"}
        onClick={page.previous}
      >
        Previous environment
      </Button>
      <Button
        variant="ghost"
        size="icon-xs"
        icon="chev-right"
        iconOnly
        disabledReason={page.next ? undefined : "Already at the end"}
        onClick={page.next}
      >
        Next environment
      </Button>
    </div>
  );
}

const OverviewPageContent = () => {
  const { orgId, projectId } = useParams({ from: ROUTE });
  const search = useSearch({ from: ROUTE });
  const router = useRouter();
  const routerNavigate = useNavigate({ from: ROUTE });
  const adapter = useV4Adapter("secrets");
  const projectName = useProjectName(projectId);
  const projectQuery = adapter.useProject(projectId);
  const blockFor = useManagedBlock(projectId);
  const { permission } = useProjectPermission(projectId);
  const tagList = adapter.useTags(projectId).data ?? [];
  const folderTree = adapter.useProjectFolders(projectId).data;
  const createCommit = adapter.useCreateCommit();
  const checkSecretKey = adapter.useSecretKeyCheck();
  const deleteEnvironmentMutation = adapter.useDeleteEnvironment();
  const project = projectId;
  const path = search.secretPath || "/";
  const types = parseList(search.filterBy).flatMap((entry) =>
    (Object.keys(filterRowTypes) as ResourceKind[]).filter((kind) => filterRowTypes[kind] === entry)
  );
  const tags = parseList(search.tags);
  const [query, setQuery] = useState(search.search);
  const [debounced, setDebounced] = useState(search.search);
  const [searchAllOpen, setSearchAllOpen] = useState(false);
  const [carriedQuery, setCarriedQuery] = useState<{ path: string; search: string }>();
  const [sort, setSort] = useState<Sort>({ field: "name", direction: "asc" });
  const [paging, setPaging] = useState({ scope: "", page: 1 });
  const [perPage, setPerPage] = usePageSize("secretOverviewTable", 100);
  const [revealAll, setRevealAll] = useState(false);
  const [showValues, setShowValues] = useState(
    () => localStorage.getItem("overview-reveal-all-values") === "true"
  );
  const [expandedRows, setExpandedRows] = useState<string[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [editingFolder, setEditingFolder] = useState<Of<"folder">>();
  const [deletingFolder, setDeletingFolder] = useState<Of<"folder">>();
  const [deleting, setDeleting] = useState<Editable[]>();
  const [deleteMode, setDeleteMode] = useState<"key">();
  const [deleteOutcomes, setDeleteOutcomes] = useState<DeleteOutcome[]>([]);
  const [deleteRunning, setDeleteRunning] = useState(false);
  const [flow, setFlow] = useState<{
    kind: ResourceKind;
    session: number;
    initial?: { environments?: string[]; name?: string };
  }>();
  const [flowOpen, setFlowOpen] = useState(false);
  const [recent, setRecent] = useState<string[]>([]);
  const [quickAddedState, setQuickAddedState] = useState({ scope: "", keys: [] as string[] });
  const [sharing, setSharing] = useState<string>();
  const mounted = useRef(false);
  const shareToasts = useRef<(string | number)[]>([]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      shareToasts.current.forEach(dismissToast);
      shareToasts.current = [];
    };
  }, []);
  const [rowAction, setRowAction] = useState<RowAction>();
  const [importRequest, setImportRequest] = useState<ImportSecretsRequest>();
  const [copyInvocation, setCopyInvocation] = useState<CopySecretsInvocation>();
  const [creatingIn, setCreatingIn] = useState<{ folder: Of<"folder">; environment: string }>();
  const [tagging, setTagging] = useState<Secret[]>();
  const [moving, setMoving] = useState<Resource[]>();
  const [commitEnvironment, setCommitEnvironment] = useState<{ value: string; label: string }>();
  const [commitSearch, setCommitSearch] = useState("");
  const [syncEnvironment, setSyncEnvironment] = useState<string>();
  const [proxyMovedOpen, setProxyMovedOpen] = useState(false);
  const [addingEnvironment, setAddingEnvironment] = useState(false);
  const [externalImport, setExternalImport] = useState<{
    source?: ExternalImportSource;
    environment: { value: string; label: string };
  }>();
  const [pending, setPendingState] = useState<PendingChange[]>([]);
  const pendingRef = useRef(pending);
  const setPending = (update: (current: PendingChange[]) => PendingChange[]) => {
    pendingRef.current = update(pendingRef.current);
    setPendingState(pendingRef.current);
  };
  const nameEdits = useRef(new Map<string, () => Promise<boolean>>());
  const [reviewOpen, setReviewOpen] = useState(false);
  const [discardingPending, setDiscardingPending] = useState(false);
  const unsavedEdits = useUnsavedEdits();
  const [unsavedReviewOpen, setUnsavedReviewOpen] = useState(false);
  const [discardingUnsaved, setDiscardingUnsaved] = useState(false);
  const [saveStage, setSaveStage] = useState<
    | { stage: "lookup"; changes: UnsavedChange[]; message: string }
    | { stage: "confirm"; dependents: Dependent[]; message: string }
  >();
  const [deletingEnvironment, setDeletingEnvironment] = useState<{
    value: string;
    label: string;
  }>();
  const revealed = useRef("");
  const root = useRef<HTMLDivElement>(null);
  const touchedAt = useRef(0);
  const projectEnvironments = (projectQuery.data?.environments ?? []).map((environment) => ({
    value: environment.slug,
    label: environment.name
  }));
  setEnvironmentOptions(projectEnvironments);
  const planGates = usePlanGateHost(projectId, projectEnvironments.length);
  const activationNudge = useSecretsActivationNudge();
  const notifyChangeRequest = useChangeRequestToast(orgId, projectId);
  const hasChangePolicy = useV4Adapter("approvalPolicies").useFetchFolderHasChangePolicy();
  const startRowAction = (next: RowAction) =>
    next.kind === "folder" && next.action === "access"
      ? planGates.guard("folderAccess", () => setRowAction(next))
      : setRowAction(next);
  const viewCommits = (environment: { value: string; label: string }, key = "") =>
    planGates.guard("commits", () => {
      setCommitSearch(key);
      setCommitEnvironment(environment);
    });
  const [storedEnvironmentIds, setStoredEnvironmentIds] = useLocalStorageState(
    `v4-overview-environments-${projectId}`,
    ALL_ENVIRONMENTS,
    { tabLocal: true }
  );
  const isProjectEnvironment = (slug: string) =>
    projectEnvironments.some((environment) => environment.value === slug);
  const linkedEnvironmentIds = search.environments.filter(isProjectEnvironment);
  const linkedEnvironments = linkedEnvironmentIds.join(",");
  useEffect(() => {
    if (linkedEnvironments) setStoredEnvironmentIds(linkedEnvironments.split(","));
  }, [linkedEnvironments, setStoredEnvironmentIds]);
  const savedEnvironments = storedEnvironmentIds.filter(isProjectEnvironment).join(",");
  useEffect(() => {
    if (!projectQuery.data || linkedEnvironments || !savedEnvironments) return;
    routerNavigate({
      replace: true,
      search: (previous) => ({ ...previous, environments: savedEnvironments.split(",") })
    });
  }, [linkedEnvironments, projectQuery.data, routerNavigate, savedEnvironments]);
  const environmentIds = linkedEnvironmentIds.length
    ? linkedEnvironmentIds
    : parseList(savedEnvironments);
  const visibleEnvironments = projectEnvironments.filter(
    (environment) => !environmentIds.length || environmentIds.includes(environment.value)
  );
  const single = visibleEnvironments.length === 1;
  const activeEnvironment = visibleEnvironments[0]?.value ?? "";
  const overviewAnalytics = useOverviewAnalyticsScope({
    orgId,
    projectId,
    environmentCount: visibleEnvironments.length,
    path
  });
  const formSession = useRef<FlowSession>(undefined);
  const folderAccessBlockAt = (environment: string) =>
    blockFor(
      ProjectPermissionSub.SecretFolders,
      ProjectPermissionSecretFolderActions.ManageAccess,
      { environment, secretPath: path },
      "manage access to this folder"
    );
  const pathEnvironments = visibleEnvironments.filter((environment) =>
    Object.values(folderTree ?? {}).some(
      (entry) =>
        entry.slug === environment.value &&
        entry.folders.some((folder) => normalizeFolderPath(folder.path) === path)
    )
  );
  const rootAccessBlockAt = (environment = "") =>
    blockFor(
      ProjectPermissionSub.SecretFolders,
      ProjectPermissionSecretFolderActions.ManageAccess,
      { environment, secretPath: "/" },
      "manage access to this folder"
    );
  const accessEnvironments = pathEnvironments.length ? pathEnvironments : visibleEnvironments;
  const openRootAccess = (environment: string) =>
    startRowAction({ kind: "folder", action: "access", environment, secretPath: "/" });
  const externalImports = useExternalImports(
    projectId,
    visibleEnvironments.map((environment) => environment.value),
    path
  );
  const pageScope = JSON.stringify([path, environmentIds, debounced, types, tags, sort, perPage]);
  const page = paging.scope === pageScope ? paging.page : 1;
  const setPage = (next: number) => setPaging({ scope: pageScope, page: next });
  const include = (kind: ResourceKind) =>
    (!tags.length || kind === "secret") && (!types.length || types.includes(kind));
  const overviewScope = {
    projectId,
    environments: visibleEnvironments.map((environment) => environment.value),
    secretPath: path,
    orderBy: sort.field as DashboardSecretsOrderBy,
    orderDirection: sort.direction === "asc" ? OrderByDirection.ASC : OrderByDirection.DESC,
    sortEnvironment: sort.environment,
    limit: perPage
  };
  const overview = adapter.useOverview(
    {
      ...overviewScope,
      includeFolders: include("folder"),
      includeDynamicSecrets: include("dynamic"),
      includeSecrets: include("secret"),
      includeImports: include("import"),
      includeSecretRotations: include("rotation"),
      includeHoneyTokens: include("honey"),
      includeProxiedServices: include("proxy"),
      search: debounced,
      tags: Object.fromEntries(tags.map((tag) => [tag, true])),
      offset: (page - 1) * perPage
    },
    {
      refetchInterval: (cached) =>
        cached.state.data?.imports?.some((entry) => entry.isReplicationRunning) ? 5000 : false
    }
  );
  const appliedFilters = { search: debounced.trim(), types, tags };
  const [settledFilters, setSettledFilters] = useState(appliedFilters);
  if (
    !overview.isPending &&
    !overview.isPlaceholderData &&
    JSON.stringify(settledFilters) !== JSON.stringify(appliedFilters)
  )
    setSettledFilters(appliedFilters);
  const isFiltered = Boolean(
    settledFilters.search || settledFilters.types.length || settledFilters.tags.length
  );
  const unfilteredOverview = adapter.useOverview(
    {
      ...overviewScope,
      includeFolders: true,
      includeDynamicSecrets: true,
      includeSecrets: true,
      includeImports: true,
      includeSecretRotations: true,
      includeHoneyTokens: true,
      includeProxiedServices: true,
      search: "",
      tags: {},
      offset: 0
    },
    { enabled: isFiltered }
  );
  const valueStore = useSecretValues(projectId);
  const [breadthHolders, setBreadthHolders] = useState(0);
  const holdBreadth = useCallback(
    (delta: number) => setBreadthHolders((current) => current + delta),
    []
  );
  const wide = Boolean(
    importRequest ||
    copyInvocation ||
    creatingIn ||
    moving ||
    flowOpen ||
    rowAction ||
    syncEnvironment !== undefined ||
    breadthHolders > 0
  );
  const overviewHasEveryRow =
    page === 1 && overview.data !== undefined && overview.data.totalCount <= perPage;
  const overviewHolds = (scope: { environment: string; path: string }) =>
    overviewHasEveryRow &&
    include("secret") &&
    !debounced &&
    !tags.length &&
    scope.path === path &&
    visibleEnvironments.some((entry) => entry.value === scope.environment);
  const visibleImports = (overview.data?.imports ?? []).filter((entry) => !entry.isReserved);
  const breadthScopes = [
    ...new Set(
      visibleImports
        .filter((entry) =>
          expandedRows.includes(
            resourceKey({
              kind: "import",
              name: importName(
                projectId,
                entry.importEnv.projectId ?? projectId,
                entry.importEnv.slug,
                entry.importPath
              )
            })
          )
        )
        .map((entry) => entry.environment ?? "")
    )
  ].map((environment) => ({ environment, path }));
  const folderScopes = wide
    ? Object.values(folderTree ?? {})
        .flatMap((environment) =>
          environment.folders.map((folder) => ({
            environment: environment.slug,
            path: folder.path
          }))
        )
        .filter((scope) => !overviewHolds(scope))
    : [];
  const breadth = useScopeSecrets(projectId, breadthScopes, folderScopes);
  const importsOffPage =
    include("secret") &&
    (!include("import") ||
      (overview.data?.totalImportCount ?? 0) >
        new Set(
          (overview.data?.imports ?? []).map((entry) => `${entry.importPath}:${entry.importEnv.id}`)
        ).size);
  const importGroups = adapter.useImportedSecrets({
    projectId,
    path,
    environments: [
      ...new Set([
        ...visibleImports.map((entry) => entry.environment ?? ""),
        ...(importsOffPage ? visibleEnvironments.map((environment) => environment.value) : [])
      ])
    ]
  });
  const runningReplications = (overview.data?.imports ?? [])
    .filter((entry) => entry.isReplicationRunning)
    .map((entry) => ({ id: entry.id, environment: entry.environment ?? "" }));
  const runningReplicationsRef = useRef(runningReplications);
  useEffect(() => {
    runningReplicationsRef.current
      .filter((entry) => !runningReplications.some((running) => running.id === entry.id))
      .forEach((entry) => importGroups[entry.environment]?.refetch?.());
    runningReplicationsRef.current = runningReplications;
  });
  const resourcesRef = useRef<Resource[]>([]);
  const resources = replaceEqualDeep(
    resourcesRef.current,
    buildResources({
      projectId,
      path,
      overview: overview.data,
      folderTree,
      scopes: breadth.scopes,
      values: valueStore.values
    })
  );
  useLayoutEffect(() => {
    resourcesRef.current = resources;
  });
  const linkedHoneyToken = search.honeyTokenId
    ? resources.find(
        (resource): resource is Of<"honey"> =>
          resource.kind === "honey" && resource.id === search.honeyTokenId
      )
    : undefined;
  const linkedDynamicSecret = search.dynamicSecretId
    ? resources.find(
        (resource): resource is Of<"dynamic"> =>
          resource.kind === "dynamic" && resource.id === search.dynamicSecretId
      )
    : undefined;
  const openLinked = useEffectEvent(() => {
    if (linkedHoneyToken)
      setRowAction({ kind: "honey", action: "details", entry: linkedHoneyToken });
    else if (linkedDynamicSecret)
      setRowAction({ kind: "dynamic", action: "leases", entry: linkedDynamicSecret });
    routerNavigate({
      replace: true,
      search: (previous) => ({
        ...previous,
        honeyTokenId: linkedHoneyToken ? undefined : previous.honeyTokenId,
        dynamicSecretId: linkedDynamicSecret ? undefined : previous.dynamicSecretId
      })
    });
  });
  const linkedResourceId = linkedHoneyToken?.id ?? linkedDynamicSecret?.id;
  useEffect(() => {
    if (linkedResourceId) openLinked();
  }, [linkedResourceId]);
  const clearSearch = Boolean(search.clearSearch);
  useEffect(() => {
    if (!clearSearch) return;
    setQuery("");
    setDebounced("");
    routerNavigate({
      replace: true,
      search: (previous) => ({ ...previous, clearSearch: undefined, search: "" })
    });
  }, [clearSearch, routerNavigate]);
  const projectSlug = projectQuery.data?.slug ?? projectId;
  const createDynamicSecret = adapter.useCreateDynamicSecret();
  const updateDynamicSecret = adapter.useUpdateDynamicSecret();
  const createRotation = adapter.useCreateSecretRotation();
  const addRotationFailureAlert = useAddRotationFailureAlert();
  const updateRotation = adapter.useUpdateSecretRotation();
  const createHoneyToken = adapter.useCreateHoneyToken();
  const updateHoneyToken = adapter.useUpdateHoneyToken();
  const resetHoneyToken = adapter.useResetHoneyToken();
  const revokeHoneyToken = adapter.useRevokeHoneyToken();
  const addHoneyTokenTriggerAlert = useAddHoneyTokenTriggerAlert();
  const updateHoneyTokenTriggerAlert = useUpdateHoneyTokenTriggerAlert();
  const updateProxiedService = adapter.useUpdateProxiedService();
  const deleteProxiedService = adapter.useDeleteProxiedService();
  const honeyMapping = (type: HoneyTokenType | undefined, keys: string[]) =>
    Object.fromEntries(
      Object.keys(HONEY_TOKEN_DEFAULT_SECRET_NAMES[type ?? HoneyTokenType.AWS]).map(
        (field, index) => [field, keys[index]]
      )
    );
  const ensureTags = useEnsureTags(projectId, tagList);
  const runApply = useResourceApply({
    projectId,
    projectSlug,
    tags: tagList,
    handlers: {
      dynamic: {
        create: (entry) =>
          createDynamicSecret.mutateAsync({
            projectSlug,
            environmentSlug: entry.environment,
            path: entry.path,
            name: entry.name,
            defaultTTL: entry.defaultTTL,
            maxTTL: entry.maxTTL,
            provider: {
              type: entry.config?.type,
              inputs: entry.config?.inputs
            } as TCreateDynamicSecretDTO["provider"],
            usernameTemplate: entry.config?.usernameTemplate ?? undefined,
            metadata: entry.config?.metadata
          }),
        update: (before, after) =>
          updateDynamicSecret.mutateAsync({
            projectSlug,
            environmentSlug: before.environment,
            path: before.path,
            name: before.name,
            data: {
              ...(before.name !== after.name ? { newName: after.name } : {}),
              defaultTTL: after.defaultTTL,
              maxTTL: after.maxTTL ?? null,
              inputs: after.config?.inputs,
              usernameTemplate: after.config?.usernameTemplate,
              metadata: after.config?.metadata
            }
          })
      },
      rotation: {
        create: async (entry) => {
          const created = await createRotation.mutateAsync({
            type: entry.type as SecretRotation,
            name: entry.name,
            description: entry.description,
            connectionId: entry.connectionId ?? "",
            parameters: entry.parameters ?? {},
            secretsMapping: entry.secretsMapping ?? {},
            isAutoRotationEnabled: entry.autoRotation,
            rotationInterval: entry.rotationInterval ?? 30,
            rotateAtUtc: entry.rotateAtUtc ?? { hours: 0, minutes: 0 },
            environment: entry.environment,
            secretPath: entry.path,
            projectId
          } as TCreateSecretRotationV2DTO);
          await addRotationFailureAlert(created, entry.failureAlertChannels);
          return created;
        },
        update: (before, after) =>
          updateRotation.mutateAsync({
            type: before.type as SecretRotation,
            rotationId: before.id,
            projectId,
            secretPath: before.path,
            name: after.name,
            description: after.description,
            connectionId: after.connectionId,
            parameters: after.parameters,
            secretsMapping: after.secretsMapping,
            isAutoRotationEnabled: after.autoRotation,
            rotationInterval: after.rotationInterval,
            rotateAtUtc: after.rotateAtUtc
          } as TUpdateSecretRotationV2DTO)
      },
      honey: {
        create: async (entry) => {
          const created = await createHoneyToken.mutateAsync({
            projectId,
            type: entry.type ?? HoneyTokenType.AWS,
            config: {
              managedBy: entry.managedBy ?? HoneyTokenManagedBy.Organization,
              connectionId: entry.connectionId,
              openaiProjectId: entry.openaiProjectId,
              newOpenAIProjectName: entry.newOpenAIProjectName
            },
            name: entry.name,
            description: entry.description || null,
            secretsMapping: honeyMapping(entry.type, entry.mappedKeys),
            environment: entry.environment,
            secretPath: entry.path
          });
          await addHoneyTokenTriggerAlert(created.honeyToken, entry.triggerAlertChannels);
          return created;
        },
        update: async (before, after) => {
          const token = { honeyTokenId: before.id, projectId };
          if (before.status !== after.status && after.status === "revoked")
            return revokeHoneyToken.mutateAsync(token);
          if (before.status !== after.status && after.status === "active")
            return resetHoneyToken.mutateAsync(token);
          const updated = await updateHoneyToken.mutateAsync({
            ...token,
            name: after.name,
            description: after.description || null,
            secretsMapping: honeyMapping(before.type, after.mappedKeys)
          });
          await updateHoneyTokenTriggerAlert(
            { id: before.id, projectId, name: after.name },
            after.triggerAlertUpdate
          );
          return updated;
        }
      },
      proxy: {
        update: (_before, after) =>
          updateProxiedService.mutateAsync({
            serviceId: after.id,
            name: after.name,
            hostPattern: after.host,
            isEnabled: after.enabled,
            credentials: after.credentials as TProxiedServiceCredentialInput[] | undefined
          }),
        remove: (entry) => deleteProxiedService.mutateAsync({ serviceId: entry.id })
      }
    }
  });
  const pushCreatedToast = (feedback: FlowFeedback, created: Secret[]) => {
    const share = projectQuery.data?.secretSharing
      ? createdSecretsShare(created, (secret) =>
          hasSecretReadValueOrDescribePermission(
            permission,
            ProjectPermissionSecretActions.ReadValue,
            {
              environment: secret.environment,
              secretPath: secret.path,
              secretName: secret.name,
              secretTags: secret.tags
            }
          )
        )
      : undefined;
    if (!share || !mounted.current) {
      toast({ tone: "ok", title: feedback.title, description: feedback.description });
      return;
    }
    const id = toast({
      tone: "ok",
      title: feedback.title,
      description: feedback.description,
      action: {
        label: share.count === 1 ? "Share secret" : `Share ${share.count} secrets`,
        onClick: () => {
          setSharing(share.value);
        }
      }
    });
    shareToasts.current.push(id);
  };
  const setResources = (
    update: (current: Resource[]) => Resource[],
    feedback?: ApplyFeedback,
    options?: ResourceApplyOptions,
    onFieldError?: (message: string) => void,
    before: Resource[] = resourcesRef.current
  ) => {
    const after = update([...before]);
    return runApply(before, after, { ...options, quiet: Boolean(onFieldError) }).then(
      ({ written, held }) => {
        options?.onApplied?.({ approvalOnly: held.length > 0 && !written.length });
        if (!feedback) return true;
        if (held.length && !written.length) {
          notifyChangeRequest(held, "Change request opened");
          return true;
        }
        const isHeld = (environment: string, secretPath: string) =>
          held.some((scope) => scope.environment === environment && scope.path === secretPath);
        const resolved = typeof feedback === "function" ? feedback(isHeld) : feedback;
        const heldNames = [...new Set(held.map((scope) => environmentLabel(scope.environment)))];
        const result = heldNames.length
          ? {
              ...resolved,
              description: [
                resolved.description?.replace(/\.$/, ""),
                `Change request opened for ${new Intl.ListFormat("en").format(heldNames)}`
              ]
                .filter(Boolean)
                .join(". ")
            }
          : resolved;
        const existing = new Set(before.map((resource) => resource.id));
        const createdSecrets = after.filter(
          (resource): resource is Secret =>
            resource.kind === "secret" &&
            !existing.has(resource.id) &&
            !isHeld(resource.environment, resource.path)
        );
        if (createdSecrets.length) activationNudge.checkActivation();
        if (!result.share) {
          toast({
            tone: result.tone ?? "ok",
            title: result.title,
            description: result.description
          });
          return true;
        }
        pushCreatedToast(result, createdSecrets);
        return true;
      },
      (error: unknown) => {
        const fieldError = onFieldError && fieldErrorText(error);
        if (fieldError) onFieldError(fieldError);
        else if (!wasErrorReported(error))
          toast({
            tone: "bad",
            title:
              options?.failureTitle ??
              (feedback
                ? `Could not finish: ${(typeof feedback === "function" ? feedback(() => false) : feedback).title}`
                : "The change failed"),
            description: errorText(error)
          });
        return false;
      }
    );
  };
  const syncs = (adapter.useSecretSyncs(projectId).data ?? []).map((sync): LocalSecretSync => ({
    id: sync.id,
    name: sync.name,
    destination: sync.destination,
    project: sync.projectId,
    environment: sync.environment?.slug ?? "",
    path: sync.folder?.path ?? "/",
    status: sync.syncStatus,
    autoSync: sync.isAutoSyncEnabled,
    lastSyncedAt: sync.lastSyncedAt ? new Date(sync.lastSyncedAt).toISOString() : undefined,
    lastSyncMessage: sync.lastSyncMessage ?? undefined,
    description: sync.description ?? undefined,
    connectionId: sync.connection.id,
    connectionName: sync.connection.name,
    destinationConfig: sync.destinationConfig as Record<string, unknown>,
    syncOptions: sync.syncOptions as Record<string, unknown>
  }));
  const createSecretSync = adapter.useCreateSecretSync();
  const addSyncFailureAlert = useAddSyncFailureAlert();
  const refetchProjectRef = useRef(projectQuery.refetch);
  const refetchOverviewRef = useRef(overview.refetch);
  useLayoutEffect(() => {
    refetchProjectRef.current = projectQuery.refetch;
    refetchOverviewRef.current = overview.refetch;
  });
  const refetchProject = useCallback(async () => {
    const result = (await refetchProjectRef.current?.()) as
      | { data?: { version?: ProjectVersion } }
      | undefined;
    if (result?.data?.version === ProjectVersion.V3) refetchOverviewRef.current();
  }, []);
  const noEnvironments = projectQuery.isPending ? false : !projectEnvironments.length;
  const legacy = Boolean(projectQuery.data) && projectQuery.data?.version !== ProjectVersion.V3;
  const failed = Boolean(overview.error);
  const missingFolder =
    failed && isAxiosError(overview.error) && overview.error.response?.status === 404;
  const foldersBySlug = new Map(
    missingFolder
      ? Object.values(folderTree ?? {}).map((entry) => [
          entry.slug,
          new Set(entry.folders.map((folder) => normalizeFolderPath(folder.path)))
        ])
      : []
  );
  const hasFolder = (slug: string, folderPath: string) =>
    foldersBySlug.get(slug)?.has(folderPath) ?? false;
  const visibleSlugs = new Set(visibleEnvironments.map((environment) => environment.value));
  const missingPath = normalizeFolderPath(path);
  const closestFolder =
    missingPath
      .split("/")
      .filter(Boolean)
      .slice(0, -1)
      .map((_, index, segments) => `/${segments.slice(0, segments.length - index).join("/")}`)
      .find((ancestor) => [...visibleSlugs].some((slug) => hasFolder(slug, ancestor))) ?? "/";
  const hiddenHolders = projectEnvironments.filter(
    (environment) =>
      !visibleSlugs.has(environment.value) && hasFolder(environment.value, missingPath)
  );
  const loading =
    (overview.isPending || projectQuery.isPending) && !noEnvironments && !legacy && !failed;
  const unavailable = loading || noEnvironments || legacy || failed;
  let writeBlock: string | undefined;
  if (loading) writeBlock = "Wait for secrets to load";
  else if (noEnvironments) writeBlock = "Add an environment first";
  else if (legacy) writeBlock = "Upgrade this project first";
  else if (missingFolder) writeBlock = "This folder doesn't exist";
  else if (failed) writeBlock = "Secrets failed to load";
  useEffect(() => {
    if (!query.trim()) {
      setDebounced(query);
      return undefined;
    }
    const timer = window.setTimeout(() => setDebounced(query), 300);
    return () => window.clearTimeout(timer);
  }, [query]);
  const pendingResults = useSearchPending(debounced, overview.isPlaceholderData);

  const updateSearch = (patch: Partial<typeof search>) =>
    routerNavigate({
      search: (previous) =>
        withoutDefaults(
          { ...previous, ...patch },
          { secretPath: "/", search: "", environments: [] }
        )
    });
  const setEnvironmentIds = (value: string[] | ((current: string[]) => string[])) => {
    const next = typeof value === "function" ? value(environmentIds) : value;
    setStoredEnvironmentIds(next);
    updateSearch({ environments: next });
  };
  const setTypes = (value: ResourceKind[]) =>
    updateSearch({ filterBy: value.map((kind) => filterRowTypes[kind]).join(",") || undefined });
  const setTags = (value: string[]) => updateSearch({ tags: value.join(",") || undefined });
  const resetView = () => {
    setPage(1);
    setSelected([]);
    setRecent([]);
  };
  const [shownPath, setShownPath] = useState(path);
  if (shownPath !== path) {
    setShownPath(path);
    const kept = carriedQuery?.path === path ? carriedQuery.search : "";
    setCarriedQuery(undefined);
    setQuery(kept);
    setDebounced(kept);
    resetView();
  }
  const [shownSearch, setShownSearch] = useState(search.search);
  if (shownSearch !== search.search) {
    setShownSearch(search.search);
    setQuery(search.search);
    setDebounced(search.search);
  }
  const navigate = (nextPath: string) => updateSearch({ secretPath: nextPath, search: "" });
  const pendingHere = single
    ? pendingIn(pending, { project, environment: activeEnvironment, path })
    : [];
  const pageIds = new Set(
    [
      ...(overview.data?.imports ?? []),
      ...(overview.data?.folders ?? []),
      ...(overview.data?.dynamicSecrets ?? []),
      ...(overview.data?.secretRotations ?? []),
      ...(overview.data?.honeyTokens ?? []),
      ...(overview.data?.proxiedServices ?? []),
      ...(overview.data?.secrets ?? [])
    ].map((entry) => entry.id)
  );
  const pendingIds = new Set(pendingHere.map((change) => pendingTarget(change).id));
  const openRequests =
    adapter.useApprovalRequests({
      projectId,
      environment: single ? activeEnvironment : undefined,
      status: "open",
      limit: 100
    }).data?.approvals ?? [];
  const replicationFolderPrefix = `/${ReservedFolders.SecretReplication}`;
  const importRequests: Record<string, { count: number; href: string }> = {};
  openRequests.forEach((request) => {
    const folderStart = request.secretPath.lastIndexOf(replicationFolderPrefix);
    if (!request.isReplicated || folderStart < 0) return;
    const importId = request.secretPath.slice(folderStart + replicationFolderPrefix.length);
    importRequests[importId] = {
      count: (importRequests[importId]?.count ?? 0) + 1,
      href: orgHref(
        orgId,
        `/projects/secret-management/${projectId}/approval?${new URLSearchParams({
          selectedTab: TabSection.SecretApprovalRequests,
          environment: request.environment,
          ...(path === "/" ? {} : { search: path })
        })}`
      )
    };
  });
  const inReview = [
    ...new Set(
      adapter
        .useApprovalRequestDetailsList(
          openRequests
            .filter(
              (request) =>
                request.secretPath === path &&
                visibleEnvironments.some((environment) => environment.value === request.environment)
            )
            .map((request) => request.id)
        )
        .flatMap(({ data }) =>
          (data?.commits ?? []).flatMap((commit) => [
            commit.secretKey,
            commit.secretVersion?.secretKey ?? commit.secretKey
          ])
        )
    )
  ];
  const shown = pendingHere.length ? withPending(resources, pendingHere) : resources;
  const scoped = shown.filter(
    (resource) =>
      (pageIds.has(resource.id) || pendingIds.has(resource.id)) &&
      resource.project === project &&
      resource.path === path &&
      visibleEnvironments.some((environment) => environment.value === resource.environment)
  );
  const groups = new Map<string, Resource[]>();
  scoped.forEach((resource) => {
    const key = resourceKey(resource);
    groups.set(key, [...(groups.get(key) ?? []), resource]);
  });
  const matchesSearch = (resource: Resource) => {
    const searchTerm = settledFilters.search.toLowerCase();
    const searchableNames = [resource.name];
    if (resource.kind === "rotation") searchableNames.push(...resource.managedKeys);
    if (resource.kind === "honey") searchableNames.push(...resource.mappedKeys);
    return searchableNames.some((name) => name.toLowerCase().includes(searchTerm));
  };
  const matches = [...groups.entries()].filter(
    ([, entries]) =>
      matchesSearch(entries[0]) &&
      (!settledFilters.types.length || settledFilters.types.includes(entries[0].kind)) &&
      (!settledFilters.tags.length ||
        (entries[0].kind === "secret" &&
          entries.some(
            (entry) =>
              entry.kind === "secret" && settledFilters.tags.some((tag) => entry.tags.includes(tag))
          )))
  );
  const sortValue = (entries: Resource[]) => {
    if (sort.field === "name") return entries[0].name;
    const environment = sort.environment ?? activeEnvironment;
    return entries.find((entry) => entry.environment === environment)?.[sort.field] ?? "";
  };
  const importPosition = (entries: Resource[]) =>
    entries[0].kind === "import" ? (entries[0].position ?? Infinity) : 0;
  const sorted = overviewOrder.flatMap((kind) =>
    matches
      .filter(([, entries]) => entries[0].kind === kind)
      .sort(([, a], [, b]) =>
        kind === "import" && single
          ? importPosition(a) - importPosition(b)
          : sortValue(a).localeCompare(sortValue(b)) * (sort.direction === "desc" ? -1 : 1)
      )
  );
  const quickAddScope = single ? JSON.stringify([path, activeEnvironment]) : "";
  const quickAdded = quickAddedState.scope === quickAddScope ? quickAddedState.keys : [];
  const pinQuickAdded = (name: string) => {
    if (!quickAddScope) return;
    const key = `secret:${name}`;
    setQuickAddedState({
      scope: quickAddScope,
      keys: [key, ...quickAdded.filter((entry) => entry !== key)]
    });
  };
  const pinned =
    page === 1 ? quickAdded.flatMap((key) => sorted.filter(([entry]) => entry === key)) : [];
  const ordered = [...pinned, ...sorted.filter((row) => !pinned.includes(row))];
  const unmatchedImports = settledFilters.search
    ? [...groups.values()].filter((entries) => entries[0].kind === "import").length -
      matches.filter(([, entries]) => entries[0].kind === "import").length
    : 0;
  const totals: Record<ResourceKind, number> = {
    import: (overview.data?.totalImportCount ?? 0) - unmatchedImports,
    folder: overview.data?.totalFolderCount ?? 0,
    dynamic: overview.data?.totalDynamicSecretCount ?? 0,
    rotation: overview.data?.totalSecretRotationCount ?? 0,
    honey: overview.data?.totalHoneyTokenCount ?? 0,
    proxy: overview.data?.totalProxiedServiceCount ?? 0,
    secret: overview.data?.totalSecretCount ?? 0
  };
  const totalCount = Math.max((overview.data?.totalCount ?? 0) - unmatchedImports, ordered.length);
  const pageCount = Math.max(1, Math.ceil(totalCount / perPage));
  const isProjectV3 = projectQuery.data?.version === ProjectVersion.V3;
  const viewedProjectRef = useRef<string>(undefined);
  const loadedProjectRef = useRef<string>(undefined);
  useEffect(() => {
    if (!isProjectV3 || viewedProjectRef.current === projectId) return;
    viewedProjectRef.current = projectId;
    loadedProjectRef.current = undefined;
    overviewAnalytics.viewed();
  }, [isProjectV3, projectId, overviewAnalytics]);
  useEffect(() => {
    if (
      !isProjectV3 ||
      !visibleEnvironments.length ||
      failed ||
      overview.isPending ||
      !overview.data ||
      loadedProjectRef.current === projectId
    )
      return;
    loadedProjectRef.current = projectId;
    overviewAnalytics.loaded(totalCount);
  }, [
    isProjectV3,
    visibleEnvironments.length,
    failed,
    overview.isPending,
    overview.data,
    projectId,
    overviewAnalytics,
    totalCount
  ]);
  const currentPage = Math.min(page, pageCount);
  const windowRows = ordered;
  const hadPending = useRef(false);
  useEffect(() => {
    if (hadPending.current && !pendingHere.length) setQuickAddedState({ scope: "", keys: [] });
    hadPending.current = pendingHere.length > 0;
  }, [pendingHere.length]);
  const isRecentShown = ordered.some(([key]) => recent.includes(key));
  useEffect(() => {
    const signature = recent.join("|");
    if (!signature || !isRecentShown || revealed.current === signature) return;
    revealed.current = signature;
    root.current?.querySelector("tbody tr[data-recent]")?.scrollIntoView({ block: "nearest" });
  }, [recent, isRecentShown]);
  const unfilteredKnown = !unfilteredOverview.isPending && !unfilteredOverview.isPlaceholderData;
  const folderEmpty = isFiltered
    ? unfilteredKnown && unfilteredOverview.data?.totalCount === 0 && !pendingHere.length
    : totalCount === 0;
  const resolvingEmpty = isFiltered && totalCount === 0 && !unfilteredKnown;
  const tagOptions = tagList.map((tag) => tag.slug).sort();
  const selectableOnPage = windowRows.flatMap(([, entries]) =>
    selectableKinds.includes(entries[0].kind) ? entries.map(selectionKey) : []
  );
  const selectedEntries = scoped.filter((resource) => selected.includes(selectionKey(resource)));
  const selectableRowsOnPage = windowRows.filter(([, entries]) =>
    selectableKinds.includes(entries[0].kind)
  ).length;
  const selectedRowCount = new Set(selectedEntries.map(resourceKey)).size;
  const selectedByEnvironment = groupBy(selectedEntries, (entry) => entry.environment);
  const selectedEnvironmentCount = Object.keys(selectedByEnvironment).length;
  const selectionNoun =
    selectedEnvironmentCount > 1
      ? `${targetNoun(selectedEntries, selectedRowCount)} in ${selectedEnvironmentCount} environments`
      : undefined;
  const selectionDetail =
    selectedEnvironmentCount > 1
      ? Object.entries(selectedByEnvironment)
          .map(([environment, entries]) => `${environmentLabel(environment)}: ${entries.length}`)
          .join(", ")
      : undefined;
  const report = (message: string, tone: "ok" | "bad") =>
    toast({ tone, title: message.replace(/\.$/, "") });
  const trackedUpdate = (
    resourceType: "secret" | "folder",
    source: "row" | "form",
    count: number,
    apply: (options: ResourceApplyOptions) => Promise<boolean>
  ) => {
    const finish = overviewAnalytics.start(
      { action: "update", resourceType, source },
      { countBucket: countBucket(count) }
    );
    let approvalOnly = false;
    return apply({
      onApplied: (outcome) => {
        ({ approvalOnly } = outcome);
      }
    }).then(
      (saved) => {
        finish(flowOutcome(saved, approvalOnly));
        return saved;
      },
      (error: unknown) => {
        finish("failed");
        throw error;
      }
    );
  };
  const stage = (shownResource: Secret | Of<"folder">, next: Secret | Of<"folder">) => {
    setPending((current) => stagePending(current, shownResource, next, resources));
    setSelected([]);
  };
  const commitChanges = (
    changes: PendingChange[],
    message: string,
    source: "bulk" | "row" = "bulk"
  ) => {
    if (!changes.length) return;
    const [first] = changes;
    const target = pendingTarget(first);
    const finish = overviewAnalytics.start(
      {
        action: "commit",
        resourceType: changes.length === 1 ? target.kind : "mixed",
        source
      },
      {
        countBucket: countBucket(changes.length),
        commitKind: changes.length === 1 ? "single" : "batch"
      }
    );
    const past = { create: "created", update: "updated", delete: "deleted" }[first.type];
    const title =
      changes.length === 1
        ? `${target.kind === "secret" ? "Secret" : "Folder"} "${target.name}" ${past}`
        : `${changes.length} changes committed`;
    ensureTags(
      changes.flatMap((change) => (change.next?.kind === "secret" ? change.next.tags : []))
    )
      .then((knownTags) =>
        createCommit.mutateAsync({
          projectId,
          environment: target.environment,
          secretPath: target.path,
          pendingChanges: toPendingChanges(changes, knownTags),
          message: message.trim() || title
        })
      )
      .then(
        (response) => {
          finish(response.approval ? "approval-requested" : "response-received");
          setPending((current) => current.filter((change) => !changes.includes(change)));
          setReviewOpen(false);
          if (
            !response.approval &&
            changes.some((change) => change.type === "create" && change.next?.kind === "secret")
          )
            activationNudge.checkActivation();
          if (response.approval)
            notifyChangeRequest(
              [
                {
                  environment: target.environment,
                  path: target.path,
                  requestId: response.approval.id
                }
              ],
              "Change request opened"
            );
          else toast({ tone: "ok", title });
        },
        (error: unknown) => {
          finish("failed");
          if (wasErrorReported(error)) return;
          toast({
            tone: "bad",
            title: "Failed to commit changes",
            description: errorText(error)
          });
        }
      );
  };
  const savePending = async (
    changes: PendingChange[],
    message: string,
    source: "bulk" | "row" = "bulk"
  ) => {
    const edited = changes.flatMap((change) => {
      const { id, name } = pendingTarget(change);
      const settle = nameEdits.current.get(id);
      return settle ? [{ name, settle }] : [];
    });
    if (!edited.length) {
      commitChanges(changes, message, source);
      return;
    }
    const accepted = await Promise.all(edited.map(({ settle }) => settle()));
    const rejected = edited.find((_, index) => !accepted[index]);
    if (rejected) {
      report(`Fix the new name for ${rejected.name} before saving`, "bad");
      return;
    }
    const ids = new Set(changes.map((change) => change.id));
    commitChanges(
      pendingRef.current.filter((change) => ids.has(change.id)),
      message,
      source
    );
  };
  const changeCount = (count: number) => `${count} ${count === 1 ? "change" : "changes"}`;
  const fetchSecretsAt = adapter.useFetchSecretsAt();
  const fetchSecretsExport = adapter.useFetchSecretsExport();
  const exportPreflight = adapter.useSecretsExportPreflight({
    projectId,
    environments: visibleEnvironments.map((environment) => environment.value),
    secretPath: path
  });
  const unsavedCount = single ? 0 : unsavedEdits.count;
  const shownDrafts = new Set(pendingHere);
  const draftsElsewhere = pending.filter(
    (change) => pendingTarget(change).project === project && !shownDrafts.has(change)
  );
  const openEdits = useOpenEdits();
  const hasUnsavedWork = () =>
    pending.length > 0 || unsavedEdits.changes().length > 0 || openEdits.size > 0;
  const leaveBlocker = useBlocker({
    shouldBlockFn: ({ current, next, action }) => {
      if (current.pathname !== next.pathname) return hasUnsavedWork();
      const viewOf = ({ search: view }: typeof current) => ({
        folder: "secretPath" in view ? view.secretPath : "/",
        environments: "environments" in view ? view.environments.toString() : ""
      });
      const from = viewOf(current);
      const to = viewOf(next);
      if (from.folder === to.folder) {
        const switchingEnvironment = from.environments !== to.environments;
        const traversingHistory = action !== "PUSH" && action !== "REPLACE";
        return (
          (switchingEnvironment || traversingHistory) &&
          hasUnsettledEdit(openEdits, { switchingEnvironment })
        );
      }
      return unsavedEdits.changes().length > 0 || hasUnsettledEdit(openEdits);
    },
    enableBeforeUnload: hasUnsavedWork,
    withResolver: true
  });
  const staysOnPage =
    leaveBlocker.status === "blocked" &&
    leaveBlocker.current.pathname === leaveBlocker.next.pathname;
  const openDrafts = (environment: string, nextPath: string) => {
    setStoredEnvironmentIds([environment]);
    updateSearch({ secretPath: nextPath, search: "", environments: [environment] });
  };
  useEffect(() => {
    unsavedEdits.registry.dropHeldDrafts();
    setSaveStage(undefined);
  }, [projectId, path]);
  const saveUnsaved = async (message: string) => {
    const edits = unsavedEdits.registry
      .getEdits()
      .map((edit) => ({ edit, changes: edit.getChanges() }));
    const changes = edits.flatMap((entry) => entry.changes);
    if (!changes.length || unsavedEdits.committing) return;
    unsavedEdits.setCommitting(true);
    if (changes.some((change) => change.isCreate))
      overviewAnalytics.flow(
        { action: "create", resourceType: "secret", source: "quick-add" },
        "staged",
        { countBucket: "1" }
      );
    const finish = overviewAnalytics.start(
      { action: "commit", resourceType: changes.length === 1 ? "secret" : "mixed", source: "bulk" },
      {
        countBucket: countBucket(changes.length),
        commitKind: changes.length === 1 ? "single" : "batch"
      }
    );
    try {
      const groupOf = (change: UnsavedChange) =>
        JSON.stringify([change.projectId, change.environment, change.secretPath]);
      const commitGroups = [
        ...new Map(
          changes.map((change) => [
            groupOf(change),
            {
              projectId: change.projectId,
              environment: change.environment,
              secretPath: change.secretPath
            }
          ])
        ).entries()
      ];
      const where = ({ environment, secretPath }: { environment: string; secretPath: string }) =>
        secretPath === path
          ? environmentLabel(environment)
          : `${environmentLabel(environment)} at ${secretPath}`;
      const reads = commitGroups.filter(([key]) =>
        changes.some((change) => !change.isCreate && groupOf(change) === key)
      );
      const fetched = await Promise.allSettled(
        reads.map(([, group]) => fetchSecretsAt({ ...group, viewSecretValue: false }))
      );
      const current = new Map(
        reads.flatMap(([key], index) => {
          const result = fetched[index];
          return result.status === "fulfilled" ? [[key, result.value] as const] : [];
        })
      );
      const unreadable = reads.filter(([key]) => !current.has(key));
      const missing = changes.filter(
        (change) =>
          !change.isCreate &&
          current.has(groupOf(change)) &&
          !current.get(groupOf(change))?.some((secret) => secret.key === change.secretKey)
      );
      if (missing.length)
        warned(
          `Couldn't save ${changeCount(missing.length)}`,
          missing.length === 1
            ? "The secret wasn't found, so the change stays pending. Discard it if the secret was deleted."
            : "Their secrets weren't found, so the changes stay pending. Discard them if the secrets were deleted."
        );
      const savable = changes.filter(
        (change) =>
          !missing.includes(change) && !unreadable.some(([key]) => key === groupOf(change))
      );
      const knownTags = await ensureTags(
        savable
          .filter((change) => change.projectId === projectId)
          .flatMap((change) => change.annotations?.tags ?? [])
      );
      const targets = commitGroups.filter(([key]) =>
        savable.some((change) => groupOf(change) === key)
      );
      const inGroup = (key: string) => savable.filter((change) => groupOf(change) === key);
      const results = await Promise.allSettled(
        targets.map(([key, group]) =>
          createCommit.mutateAsync({
            ...group,
            message,
            pendingChanges: toUnsavedPendingChanges(
              inGroup(key),
              current.get(key) ?? [],
              group.projectId === projectId ? knownTags : []
            )
          })
        )
      );
      const committed = targets.flatMap(([key], index) =>
        results[index].status === "fulfilled" ? inGroup(key) : []
      );
      const approvals = results.filter(
        (result) => result.status === "fulfilled" && result.value.approval
      ).length;
      const responses =
        results.filter((result) => result.status === "fulfilled").length - approvals;
      const failures = results.length - responses - approvals + unreadable.length;
      if (failures) finish(responses + approvals ? "partial-response" : "failed");
      else if (responses) finish("response-received");
      else finish(approvals ? "approval-requested" : "empty");
      const reviewed = targets.flatMap(([key], index) => {
        const result = results[index];
        return result.status === "fulfilled" && result.value.approval ? inGroup(key) : [];
      });
      edits.forEach(({ edit, changes: submitted }) => {
        const done = submitted.filter((change) => committed.includes(change));
        if (done.length) edit.settle(done, reviewed, submitted);
      });
      unreadable.forEach(([, group]) =>
        toast({
          tone: "bad",
          title: `Couldn't save changes in ${where(group)}`,
          description: "Couldn't read the environment's secrets. Try again."
        })
      );
      targets.forEach(([key, group], index) => {
        const result = results[index];
        const label = where(group);
        if (result.status === "rejected") {
          if (!wasErrorReported(result.reason))
            toast({
              tone: "bad",
              title: `Couldn't save changes in ${label}`,
              description: errorText(result.reason)
            });
          return;
        }
        if (result.value.approval) {
          if (group.projectId === projectId)
            notifyChangeRequest(
              [
                {
                  environment: group.environment,
                  path: group.secretPath,
                  requestId: result.value.approval.id
                }
              ],
              `Change request opened for ${label}`
            );
          else
            toast({
              tone: "neutral",
              title: `Change request opened for ${label}`,
              description: "An approval policy covers this folder, so changes wait for review."
            });
          return;
        }
        toast({ tone: "ok", title: `Saved ${changeCount(inGroup(key).length)} in ${label}` });
      });
      const created = committed.filter((change) => change.isCreate && !reviewed.includes(change));
      if (created.length) {
        [
          ...new Set(
            created
              .filter((change) => change.projectId === projectId && change.secretPath === path)
              .map((change) => change.secretKey)
          )
        ].forEach(pinQuickAdded);
        activationNudge.checkActivation();
      }
    } catch (error) {
      finish("failed");
      if (!wasErrorReported(error))
        toast({ tone: "bad", title: "Couldn't save changes", description: errorText(error) });
    } finally {
      unsavedEdits.setCommitting(false);
    }
  };
  const startSave = (message: string) => {
    if (unsavedEdits.committing || saveStage) return;
    const updates = unsavedEdits.changes().filter((change) => !change.isCreate);
    if (updates.length) setSaveStage({ stage: "lookup", changes: updates, message });
    else saveUnsaved(message);
  };
  const commitFromShortcut = useEffectEvent(async () => {
    if (!single) {
      if (unsavedEdits.changes().length) startSave("");
      return;
    }
    if (await hasUnsettledEdit(openEdits)) return;
    const drafts = pendingIn(pendingRef.current, { project, environment: activeEnvironment, path });
    if (!drafts.length) return;
    if (writeBlock) report(writeBlock, "bad");
    else savePending(drafts, "");
  });
  const handleSaveShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (!isSaveShortcut(event) || event.defaultPrevented) return;
    if (event.repeat) {
      event.preventDefault();
      return;
    }
    const inOverlay = (event.target as Element | null)?.closest?.(
      '[role="dialog"], [role="alertdialog"]'
    );
    if (inOverlay) return;
    const hasWork = single
      ? pendingHere.length > 0 || openEdits.size > 0
      : unsavedEdits.changes().length > 0 || openEdits.size > 0;
    if (!hasWork) return;
    event.preventDefault();
    commitFromShortcut();
  });
  useEffect(() => {
    window.addEventListener("keydown", handleSaveShortcut);
    return () => window.removeEventListener("keydown", handleSaveShortcut);
  }, []);
  const trackDiscard = (kinds: ("secret" | "folder")[], source: "row" | "bulk") => {
    if (!kinds.length) return;
    overviewAnalytics.flow(
      {
        action: "discard",
        resourceType: new Set(kinds).size === 1 ? kinds[0] : "mixed",
        source
      },
      "discarded",
      { countBucket: countBucket(kinds.length), provenance: "pending" }
    );
  };
  const discardPending = (changes: PendingChange[], source: "row" | "bulk") => {
    const discarded = new Set(changes.map((change) => change.id));
    trackDiscard(
      changes.map((change) => pendingTarget(change).kind),
      source
    );
    setPending((current) => current.filter((change) => !discarded.has(change.id)));
  };
  const discardAllEdits = () => {
    if (unsavedEdits.committing) return;
    trackDiscard(
      unsavedEdits.changes().map(() => "secret" as const),
      "bulk"
    );
    unsavedEdits.registry.getEdits().forEach((edit) => edit.discard());
  };
  const discardUnsaved = (id: string) => {
    if (unsavedEdits.committing) return;
    const edit = unsavedEdits.registry
      .getEdits()
      .find((entry) => entry.getChanges().some((change) => changeKey(change) === id));
    if (!edit) return;
    trackDiscard(["secret"], "row");
    if (unsavedEdits.changes().length === 1) setUnsavedReviewOpen(false);
    const others = edit.getChanges().filter((change) => changeKey(change) !== id);
    edit.discard();
    if (others.length) unsavedEdits.registry.holdDrafts(others);
  };
  const unsavedChanges = unsavedReviewOpen || discardingUnsaved ? unsavedEdits.changes() : [];
  const unsavedEnvironments = [...new Set(unsavedChanges.map((change) => change.environment))];
  const unsavedWhere =
    unsavedEnvironments.length === 1
      ? `in ${environmentLabel(unsavedEnvironments[0])}`
      : `across ${unsavedEnvironments.length} environments`;
  const unsavedPending = unsavedChanges.map((change): PendingChange => {
    const id = changeKey(change);
    const timestamp = new Date().toISOString();
    const base: Secret = resources.find(
      (resource): resource is Secret =>
        resource.kind === "secret" &&
        resource.environment === change.environment &&
        resource.path === change.secretPath &&
        resource.name === change.secretKey
    ) ?? {
      kind: "secret",
      id,
      project: change.projectId,
      environment: change.environment,
      path: change.secretPath,
      name: change.secretKey,
      value: { status: "present", value: change.secretValue },
      version: 1,
      comment: "",
      tags: [],
      metadata: [],
      ...change.annotations,
      createdAt: timestamp,
      updatedAt: timestamp
    };
    const next: Secret = { ...base, value: { status: "present", value: change.secretValue } };
    return change.isCreate
      ? { id, type: "create", next }
      : {
          id,
          type: "update",
          original: { ...base, value: { status: "present", value: change.originalValue } },
          next
        };
  });
  const expandableKeysOnPage = windowRows
    .filter(([, entries]) => entries[0].kind !== "folder")
    .map(([key]) => key);
  const allOpen =
    expandableKeysOnPage.length > 0 &&
    expandableKeysOnPage.every((key) => expandedRows.includes(key));
  const rowEvents = useStableHandlers<
    Required<
      Pick<
        RowContext,
        "onExpand" | "onToggleSelect" | "report" | "onAction" | "onSavePending" | "onRevertPending"
      >
    >
  >({
    onExpand: (key, open) =>
      setExpandedRows((current) =>
        open
          ? [...current.filter((entry) => entry !== key), key]
          : current.filter((entry) => entry !== key)
      ),
    onToggleSelect: (keys) => {
      overviewAnalytics.interaction({ action: "selection", source: "row" });
      setSelected(
        keys.every((key) => selected.includes(key))
          ? selected.filter((entry) => !keys.includes(entry))
          : [...new Set([...selected, ...keys])]
      );
    },
    report,
    onAction: startRowAction,
    onSavePending: (id) =>
      savePending(
        pendingHere.filter((change) => pendingTarget(change).id === id),
        "",
        "row"
      ),
    onRevertPending: (id) =>
      discardPending(
        pendingHere.filter((change) => pendingTarget(change).id === id),
        "row"
      )
  });
  const [tableNarrow, setTableNarrow] = useState(false);
  const tableRef = useRef<HTMLDivElement>(null);
  const measureTable = useCallback((node: HTMLDivElement | null) => {
    tableRef.current = node;
    if (!node) return undefined;
    // Only the threshold is kept: the width changes on every frame while the sidebar animates.
    const observer = new ResizeObserver(([entry]) => setTableNarrow(entry.contentRect.width < 640));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const columns = visibleEnvironments;
  const mobile = useIsMobile();
  const narrow = !single && tableNarrow;
  const [columnWidths, setColumnWidths] = useLocalStorageState<{
    single?: number;
    multi?: number;
    environments?: Record<string, number | undefined>;
  }>(`v4-overview-column-widths-${projectId}`, {});
  const nameWidth = columnWidths[single ? "single" : "multi"];
  const environmentWidths = single
    ? []
    : columns.map((environment, index) =>
        index < columns.length - 1 ? columnWidths.environments?.[environment.value] : undefined
      );
  const resizedEnvironmentWidths = environmentWidths.filter((width) => width !== undefined);
  const isRevokedHoneyToken = (resource: Resource) =>
    resource.kind === "honey" && resource.status === "revoked";
  const ctx: RowContext = {
    environments: visibleEnvironments,
    columns,
    narrow,
    mobile,
    single,
    path,
    writeBlock,
    blockFor,
    selected,
    recent,
    expanded: expandedRows,
    pending: pendingMarks(pendingHere),
    inReview,
    importRequests,
    renamedFrom: Object.fromEntries(
      pendingHere.flatMap((change) =>
        change.type === "update" &&
        change.original &&
        change.next &&
        change.original.name !== change.next.name
          ? [[change.original.id, change.original.name]]
          : []
      )
    ),
    selectionDisabled: pendingHere.length > 0,
    managers: Object.fromEntries(
      [...scoped]
        .sort((a, b) => Number(isRevokedHoneyToken(b)) - Number(isRevokedHoneyToken(a)))
        .flatMap((resource): [string, SecretManager][] => {
          if (resource.kind === "rotation")
            return resource.managedKeys.map((key) => [
              managerKey(resource.kind, resource.environment, key),
              resource
            ]);
          if (resource.kind === "honey")
            return resource.mappedKeys.map((key) => [
              managerKey(resource.kind, resource.environment, key),
              resource
            ]);
          return [];
        })
    ),
    ...rowEvents
  };
  const importGroupOf = (entry: Of<"import">) =>
    importGroups[entry.environment]?.groups.find((candidate) =>
      candidate.importId
        ? candidate.importId === entry.id
        : !entry.replicated &&
          candidate.environment === entry.source.environment &&
          candidate.secretPath === entry.source.path
    );
  const importedSecrets = (entry: Of<"import">) =>
    (importGroupOf(entry)?.secrets ?? []).map((secret) =>
      toImportedSecret(projectId, entry.environment, entry.path, secret, valueStore.values)
    );
  const sourceSecrets = (entry: Of<"import">) => {
    const group = importGroupOf(entry);
    const destination = { project: projectId, environment: entry.environment, path: entry.path };
    const shadowing = new Set([
      ...resources
        .filter((resource) => resource.kind === "secret" && scopeMatches(resource, destination))
        .map((resource) => resource.name),
      ...(importGroups[entry.environment]?.groups ?? [])
        .filter((candidate) => candidate !== group)
        .flatMap((candidate) => candidate.secrets.map((secret) => secret.key))
    ]);
    const seen = new Set<string>();
    return importedSecrets(entry).map((resource) => {
      const duplicate = seen.has(resource.name);
      seen.add(resource.name);
      return duplicate || shadowing.has(resource.name)
        ? {
            ...resource,
            value: {
              status: "failed" as const,
              message: DUPLICATE_KEY_REASON
            }
          }
        : resource;
    });
  };
  const sourceState = (entry: Of<"import">): ScopeState =>
    importGroups[entry.environment]?.status ?? "loading";
  const importedSources = Object.fromEntries(
    Object.entries(importGroups).map(([environment, imported]) => {
      const entries = resources.filter(
        (resource): resource is Of<"import"> =>
          resource.kind === "import" &&
          resource.project === project &&
          resource.path === path &&
          resource.environment === environment
      );
      const sources: Record<string, string> = Object.create(null);
      imported.groups.forEach((group) => {
        const entry = entries.find((candidate) => importGroupOf(candidate) === group);
        if (entry?.revoked) return;
        let label = "Imported into environment";
        if (entry)
          label =
            entry.source.project === projectId
              ? `Imported from ${environmentLabel(entry.source.environment)} ${entry.source.path}`
              : `Imported from ${entry.sourceProjectName ?? "another project"} ${entry.source.environment} ${entry.source.path}`;
        group.secrets.forEach((secret) => {
          const known = sources[secret.key];
          sources[secret.key] =
            known === undefined || known === label ? label : "Imported from multiple sources";
        });
      });
      return [environment, sources];
    })
  );
  const importedFrom = (environment: string, key: string): string | undefined =>
    importedSources[environment]?.[key];
  const importedIn = (key: string) =>
    Object.fromEntries(
      Object.entries(importedSources).flatMap(([environment, sources]) =>
        sources[key] ? [[environment, sources[key]]] : []
      )
    );
  const importSource: ImportSource = {
    secrets: sourceSecrets,
    state: sourceState,
    missing: (entry) =>
      Boolean(entry.sourceMissing) ||
      (entry.source.project === projectId &&
        Boolean(folderTree) &&
        !Object.values(folderTree ?? {}).some(
          (environment) =>
            environment.slug === entry.source.environment &&
            environment.folders.some(
              (folder) =>
                normalizeFolderPath(folder.path) === normalizeFolderPath(entry.source.path)
            )
        )),
    ownKeys: (entry) =>
      new Set(
        resources
          .filter(
            (resource) =>
              resource.kind === "secret" &&
              scopeMatches(resource, {
                project: projectId,
                environment: entry.environment,
                path: entry.path
              })
          )
          .map((resource) => resource.name)
      )
  };

  const insert = (
    created: NewResource[],
    feedback: FlowFeedback,
    onFieldError?: (message: string) => void,
    options?: ResourceApplyOptions
  ) => {
    const timestamp = new Date().toISOString();
    const saved = setResources(
      (current) => [
        ...current,
        ...created.map(
          (resource) =>
            ({
              ...resource,
              id: crypto.randomUUID(),
              createdAt: timestamp,
              updatedAt: timestamp
            }) as Resource
        )
      ],
      feedback,
      options,
      onFieldError
    );
    setRecent([
      ...new Set(
        created
          .filter((resource) => resource.project === project && resource.path === path)
          .map(resourceKey)
      )
    ]);
    return saved;
  };
  const openFlow = (
    kind: ResourceKind,
    initial?: { environments?: string[]; name?: string },
    source: "form" | "row" = "form"
  ) => {
    formSession.current?.cancel();
    formSession.current =
      kind === "secret" || kind === "folder"
        ? overviewAnalytics.open({ action: "create", resourceType: kind, source })
        : undefined;
    setFlow({ kind, session: (flow?.session ?? 0) + 1, initial });
    setFlowOpen(true);
    setRecent([]);
  };
  const create = (
    name: string,
    value: string,
    targets: string[],
    annotations: QuickAddAnnotations,
    onFieldError: (message: string) => void,
    options?: ResourceApplyOptions
  ) =>
    insert(
      targets.map((environment) => ({
        kind: "secret",
        project,
        environment,
        path,
        name,
        value: { status: "present", value },
        version: 1,
        ...annotations
      })),
      { title: `Created ${name}`, share: true },
      onFieldError,
      options
    );
  const folderTargets = (folder: Of<"folder">) =>
    resources.filter(
      (resource): resource is Of<"folder"> =>
        resource.kind === "folder" &&
        resource.project === folder.project &&
        resource.path === folder.path &&
        resource.name === folder.name &&
        (!single || resource.environment === folder.environment)
    );
  const updateFolder = async (folder: Of<"folder">, name: string, description: string) => {
    const targets = folderTargets(folder);
    if (targets.every((target) => target.name === name && target.description === description)) {
      setEditingFolder(undefined);
      return;
    }
    const taken = targets.filter((target) =>
      resources.some(
        (resource) =>
          resource.kind === "folder" &&
          resource.project === target.project &&
          resource.environment === target.environment &&
          resource.path === target.path &&
          resource.name === name &&
          resource.id !== target.id
      )
    );
    if (taken.length) {
      toast({
        tone: "bad",
        title: single ? "Failed to update folder" : "Failed to rename folder across environments",
        description: `A folder named ${name} already exists in ${taken
          .map(
            (target) =>
              projectEnvironments.find((entry) => entry.value === target.environment)?.label
          )
          .join(", ")}.`
      });
      return;
    }
    const timestamp = new Date().toISOString();
    const prefix = path === "/" ? "" : path;
    const oldPath = `${prefix}/${folder.name}`;
    const saved = await trackedUpdate("folder", "form", targets.length, (options) =>
      setResources(
        (current) =>
          current.map((resource): Resource => {
            const target = targets.find((entry) => entry.id === resource.id);
            if (target) return { ...target, name, description, updatedAt: timestamp };
            if (
              resource.project === project &&
              targets.some((entry) => entry.environment === resource.environment) &&
              (resource.path === oldPath || resource.path.startsWith(`${oldPath}/`))
            )
              return {
                ...resource,
                path: `${prefix}/${name}${resource.path.slice(oldPath.length)}`
              };
            return resource;
          }),
        {
          title: single ? `Folder "${name}" updated` : "Folder renamed across environments"
        },
        {
          ...options,
          onFolderUpdated: (updated) =>
            setPending((current) => movePending(current, updated, oldPath, `${prefix}/${name}`))
        }
      )
    );
    if (saved) setEditingFolder(undefined);
  };
  const deletedBy = (targets: Editable[]) => (resource: Resource) =>
    targets.some((target) => {
      const folderPath = `${target.path === "/" ? "" : target.path}/${target.name}`;
      return (
        resource.id === target.id ||
        (target.kind === "folder" &&
          resource.project === target.project &&
          resource.environment === target.environment &&
          (resource.path === folderPath || resource.path.startsWith(`${folderPath}/`)))
      );
    });
  const currentTargets = (selectedTargets: Editable[]) =>
    selectedTargets.map(
      (target) => (resources.find((resource) => resource.id === target.id) as Editable) ?? target
    );
  const dropPending = (targets: Editable[]) =>
    setPending((current) =>
      current.filter((change) => !targets.some((target) => target.id === pendingTarget(change).id))
    );
  const remove = (selectedTargets: Editable[], title?: string) => {
    const targets = currentTargets(selectedTargets);
    dropPending(targets);
    const deleted = deletedBy(targets);
    setResources(
      (current) => current.filter((resource) => !deleted(resource)),
      (held) => ({
        title:
          title ??
          `Deleted ${[
            ...new Set(
              targets
                .filter(
                  (target) => target.kind !== "secret" || !held(target.environment, target.path)
                )
                .map((target) => target.name)
            )
          ].join(", ")}`
      })
    );
    setSelected([]);
  };
  const closeDelete = () => {
    setDeleting(undefined);
    setDeleteMode(undefined);
    setDeleteOutcomes([]);
  };
  const deleteTargets = async (selectedTargets: Editable[]) => {
    const targets = currentTargets(selectedTargets);
    const drafted = new Set(
      pending.flatMap((change) => (change.type === "create" ? [pendingTarget(change).id] : []))
    );
    dropPending(targets);
    setDeleteRunning(true);
    const outcomes = await Promise.all(
      Object.values(groupBy(targets, (target) => `${target.environment}:${target.kind}`)).map(
        async (group): Promise<DeleteOutcome> => {
          const { environment } = group[0];
          const loaded = new Set(resourcesRef.current.map((resource) => resource.id));
          const before = [
            ...resourcesRef.current,
            ...group.filter((target) => !loaded.has(target.id) && !drafted.has(target.id))
          ];
          const deleted = deletedBy(group);
          try {
            const { held } = await runApply(
              before,
              before.filter((resource) => !deleted(resource))
            );
            return { environment, targets: group, status: held.length ? "held" : "deleted", held };
          } catch (error) {
            return { environment, targets: group, status: "failed", message: errorText(error) };
          }
        }
      )
    );
    setDeleteRunning(false);
    const results = [
      ...deleteOutcomes.filter(
        (entry) => !outcomes.some((outcome) => outcomeKey(outcome) === outcomeKey(entry))
      ),
      ...outcomes
    ];
    const failures = results.filter((outcome) => outcome.status === "failed");
    if (failures.length) {
      const failedTargets = failures.flatMap((outcome) => outcome.targets);
      setDeleteOutcomes(results);
      setDeleting(failedTargets);
      setSelected(failedTargets.map(selectionKey));
      return;
    }
    closeDelete();
    setSelected([]);
    const deletedTargets = results.flatMap((outcome) =>
      outcome.status === "deleted" ? outcome.targets : []
    );
    const heldIn = [
      ...new Set(
        results
          .filter((outcome) => outcome.status === "held")
          .map((outcome) => environmentLabel(outcome.environment))
      )
    ];
    if (!deletedTargets.length) {
      notifyChangeRequest(
        results.flatMap((outcome) => outcome.held ?? []),
        "Change request opened"
      );
      return;
    }
    const names = [...new Set(deletedTargets.map((target) => target.name))];
    const deletedIn = [
      ...new Set(deletedTargets.map((target) => environmentLabel(target.environment)))
    ];
    toast({
      tone: "ok",
      title: `Deleted ${names.length > 3 ? `${names.length} ${targetNoun(deletedTargets, names.length)}` : formatList(names)}`,
      description:
        [
          single ? "" : `From ${formatList(deletedIn)}`,
          heldIn.length ? `Change request opened for ${formatList(heldIn)}` : ""
        ]
          .filter(Boolean)
          .join(". ") || undefined
    });
  };
  const deleteEnvironment = (environment: string) => {
    setDeletingEnvironment(undefined);
    const target = projectQuery.data?.environments.find((entry) => entry.slug === environment);
    if (!target) return;
    deleteEnvironmentMutation.mutateAsync({ projectId, id: target.id }).then(
      () => toast({ tone: "ok", title: "Environment removed" }),
      (error: unknown) =>
        !wasErrorReported(error) &&
        toast({
          tone: "bad",
          title: "Failed to remove environment",
          description: errorText(error)
        })
    );
    setPending((current) =>
      current.filter(
        (change) =>
          pendingTarget(change).project !== project ||
          pendingTarget(change).environment !== environment
      )
    );
    setEnvironmentIds((current) => current.filter((entry) => entry !== environment));
    resetView();
  };
  const deleteFolder = (folder: Of<"folder">) => {
    setDeletingFolder(undefined);
    remove(folderTargets(folder), single ? `Folder "${folder.name}" deleted` : "Folder deleted");
  };
  const loadedValue = (values: Record<string, unknown>, secret: Secret) => {
    const value =
      readableValue(secret) ??
      values[
        valueKey(secret.environment, secret.path, secret.name, false, secret.version, secret.id)
      ];
    return typeof value === "string" ? value : undefined;
  };
  const exportCountOf = (environment: string): ExportCount => {
    const preflight = exportPreflight[environment];
    if (!preflight || preflight.error) return { status: "failed", count: 0 };
    if (!preflight.data) return { status: "loading", count: 0 };
    return {
      status: "loaded",
      count: getSecretEnvFileEntryCount(preflight.data.secrets, preflight.data.imports)
    };
  };
  const exportEnv = async (environment: string, action: "clipboard" | "download") => {
    const finish = overviewAnalytics.start({
      action: "export",
      resourceType: "secret",
      source: "header",
      destination: action
    });
    try {
      const { secrets, imports } = await fetchSecretsExport({
        projectId,
        environment,
        secretPath: path,
        expandSecretReferences: true,
        includeImports: true
      });
      const file = formatSecretEnvFile(secrets, imports);
      if (!file) {
        finish("empty", { countBucket: "0" });
        toast({
          title: "No secrets in this folder",
          description: "There are no secrets to export."
        });
        return;
      }
      const exportedCount = getSecretEnvFileEntryCount(secrets, imports);
      const exported = countBucket(exportedCount);
      if (action === "clipboard") {
        if (await copyText(file)) {
          finish("clipboard-written", { countBucket: exported });
          toast({ tone: "ok", title: secretsCopied(exportedCount) });
        } else finish("failed");
        return;
      }
      downloadTxtFile(`${environment}.env`, file);
      finish("download-started", { countBucket: exported });
      toast({ tone: "ok", title: `Downloaded ${environment}.env` });
    } catch (error) {
      finish("failed");
      const body = isAxiosError(error)
        ? (error.response?.data as TApiErrors | undefined)
        : undefined;
      if (body?.error === ApiErrorTypes.ForbiddenError && body.message?.includes("readValue")) {
        toast({
          tone: "bad",
          title: "You don't have permission to export secrets",
          description: "You can't view one or more secrets in this folder. Ask an admin for access."
        });
        return;
      }
      toast({ tone: "bad", title: "Failed to export secrets. Please try again later" });
    }
  };
  const colSpan = mobile ? 2 : columns.length + 3;
  const desktopMode = single ? "single" : "multi";
  const pin = mobile ? undefined : "start";
  const tableMode = mobile ? "mobile" : desktopMode;
  const createDenied = (environment: string) =>
    Boolean(
      blockFor(
        ProjectPermissionSub.Secrets,
        ProjectPermissionSecretActions.Create,
        { environment, secretPath: path, secretName: "*", secretTags: ["*"] },
        "create secrets"
      )
    );
  const deniedEverywhere = (
    sub: ProjectPermissionSub,
    action: string,
    fields: Record<string, unknown> = {}
  ) =>
    visibleEnvironments.length > 0 &&
    visibleEnvironments.every((environment) =>
      Boolean(
        blockFor(
          sub,
          action,
          { environment: environment.value, secretPath: path, ...fields },
          action
        )
      )
    )
      ? "Access denied"
      : undefined;
  const anySecret = { secretName: "*", secretTags: ["*"] };
  const createBlock = deniedEverywhere(
    ProjectPermissionSub.Secrets,
    ProjectPermissionSecretActions.Create,
    anySecret
  );
  const addBlocks: AddNewBlocks = {
    secret: createBlock,
    upload: createBlock,
    folder: deniedEverywhere(ProjectPermissionSub.SecretFolders, ProjectPermissionActions.Create),
    import: deniedEverywhere(ProjectPermissionSub.SecretImports, ProjectPermissionActions.Create),
    dynamic: deniedEverywhere(
      ProjectPermissionSub.DynamicSecrets,
      ProjectPermissionDynamicSecretActions.CreateRootCredential,
      { metadata: ["*"] }
    ),
    rotation: deniedEverywhere(
      ProjectPermissionSub.SecretRotation,
      ProjectPermissionSecretRotationActions.Create
    ),
    honey: deniedEverywhere(
      ProjectPermissionSub.HoneyTokens,
      ProjectPermissionHoneyTokenActions.Create
    ),
    copy:
      deniedEverywhere(
        ProjectPermissionSub.Secrets,
        ProjectPermissionSecretActions.DescribeSecret,
        anySecret
      ) &&
      deniedEverywhere(
        ProjectPermissionSub.Secrets,
        ProjectPermissionSecretActions.DescribeAndReadValue,
        anySecret
      ) &&
      deniedEverywhere(ProjectPermissionSub.SecretFolders, ProjectPermissionActions.Read),
    sync: deniedEverywhere(
      ProjectPermissionSub.SecretSyncs,
      ProjectPermissionSecretSyncActions.Create
    )
  };
  const canQuickAdd =
    !writeBlock &&
    !loading &&
    totalCount > 0 &&
    !visibleEnvironments.some((environment) => createDenied(environment.value));
  const gate = (reason: string | undefined, node: ReactNode) =>
    reason ? (
      <Tooltip content={reason}>
        <span className={styles.actionSlot}>{node}</span>
      </Tooltip>
    ) : (
      node
    );
  const updateSecret = (
    [secret, { value, ...patch }, feedback, onFieldError, options]: Parameters<SecretUpdate>,
    before?: Resource[]
  ): Promise<boolean> => {
    const pendingChange = pendingRef.current.find(
      (change) => pendingTarget(change).id === secret.id
    );
    const staged = options?.immediate && !options.keepDraft ? pendingChange : undefined;
    if (
      single &&
      (!options?.immediate || pendingChange?.type === "create") &&
      !("reminder" in patch || "override" in patch || "versions" in patch)
    ) {
      const shownSecret = pendingChange?.next?.kind === "secret" ? pendingChange.next : secret;
      stage(secret, {
        ...shownSecret,
        ...patch,
        ...(value === undefined ? {} : { value: { status: "present", value } })
      });
      if (patch.name)
        setQuickAddedState((current) => ({
          ...current,
          keys: current.keys.map((key) =>
            key === resourceKey(secret) ? `secret:${patch.name}` : key
          )
        }));
      overviewAnalytics.flow(
        { action: "update", resourceType: "secret", source: "row" },
        "staged",
        { countBucket: "1" }
      );
      options?.onStaged?.();
      return Promise.resolve(true);
    }
    const base = staged?.type === "update" ? staged.next : undefined;
    let held = false;
    return trackedUpdate("secret", "row", 1, (applyOptions) =>
      setResources(
        (current) =>
          current.map((resource): Resource => {
            if (resource.id !== secret.id || resource.kind !== "secret") return resource;
            const merged = { ...resource, ...(base?.kind === "secret" ? base : {}), ...patch };
            if (value === undefined) return merged;
            return { ...merged, value: { status: "present", value } };
          }),
        feedback,
        {
          ...applyOptions,
          onApplied: (outcome) => {
            held = outcome.approvalOnly;
            applyOptions.onApplied?.(outcome);
          }
        },
        onFieldError,
        before
      )
    ).then((saved) => {
      if (saved && staged) setPending((current) => current.filter((change) => change !== staged));
      if (saved && options?.keepDraft && !held)
        setPending((current) => rebasePending(current, secret.id, patch));
      return saved;
    });
  };
  const secretEvents = useStableHandlers<
    Omit<
      SecretRowHandlers,
      "copySecretBlock" | "tagOptions" | "tagFiltered" | "autoCapitalize" | "secretNames"
    >
  >({
    secretNameTaken: (name) =>
      checkSecretKey({
        projectId,
        environments: [activeEnvironment],
        secretPath: path,
        secretKey: name
      }).then(
        (environments) => environments.length > 0,
        () => false
      ),
    onNameEdit: (secret, settle) => {
      nameEdits.current.set(secret.id, settle);
      return () => {
        if (nameEdits.current.get(secret.id) === settle) nameEdits.current.delete(secret.id);
      };
    },
    onSearchCommits: (environment, key) => {
      const option = projectEnvironments.find((entry) => entry.value === environment);
      if (option) viewCommits(option, key);
    },
    onCreateIn: (environment, key) =>
      openFlow("secret", { environments: [environment], name: key }, "row"),
    onDeleteTargets: (secrets, mode) => {
      setDeleting(secrets);
      setDeleteMode(mode);
    },
    onAddValue: (environment, key, value, onFieldError) =>
      insert(
        [
          {
            kind: "secret",
            project,
            environment,
            path,
            name: key,
            value: { status: "present", value },
            version: 1,
            comment: "",
            tags: [],
            metadata: []
          }
        ],
        {
          title: `Created ${key} in ${
            projectEnvironments.find((option) => option.value === environment)?.label ?? environment
          }`
        },
        onFieldError
      ),
    onCopySecret: (secret) =>
      setCopyInvocation({
        origin: "row",
        sourceEnvironmentSlug: secret.environment,
        sourcePath: secret.path,
        secrets: [{ id: secret.id, name: secret.name, path: secret.path }]
      }),
    onUpdate: async (secret, patch, feedback, onFieldError, options) => {
      const isDraft = pendingRef.current.some(
        (change) => change.type === "create" && pendingTarget(change).id === secret.id
      );
      if (!single || !options?.keepDraft || isDraft)
        return updateSecret([secret, patch, feedback, onFieldError, options]);
      const before = resourcesRef.current;
      try {
        // Merging a change request writes back every annotation it was opened with, so a separate
        // request per field would undo the others. Folders with a change policy keep one draft.
        const governed = await hasChangePolicy({
          projectId,
          environment: secret.environment,
          secretPath: secret.path
        });
        return await updateSecret(
          [
            secret,
            patch,
            feedback,
            onFieldError,
            governed ? { onStaged: options.onStaged } : options
          ],
          before
        );
      } catch (error) {
        if (!wasErrorReported(error))
          toast({
            tone: "bad",
            title: `Could not finish: ${feedback.title}`,
            description: errorText(error)
          });
        return false;
      }
    },
    onUpdateTargets: async (updates) => {
      const loaded = new Set(resourcesRef.current.map((resource) => resource.id));
      const before = [
        ...resourcesRef.current,
        ...updates.flatMap(({ secret }) => (loaded.has(secret.id) ? [] : [secret]))
      ];
      const knownTags = await ensureTags(updates.flatMap(({ patch }) => patch.tags ?? [])).catch(
        (error: unknown) => error
      );
      return Promise.all(
        Object.values(groupBy(updates, ({ secret }) => secret.environment)).map(async (group) => {
          const { environment } = group[0].secret;
          if (!Array.isArray(knownTags))
            return { environment, status: "failed" as const, error: errorText(knownTags) };
          const patches = new Map(group.map(({ secret, patch }) => [secret.id, patch]));
          const after = before.map((resource): Resource => {
            const patch = patches.get(resource.id);
            return patch && resource.kind === "secret" ? { ...resource, ...patch } : resource;
          });
          try {
            const { held } = await runApply(before, after, { quiet: true, knownTags });
            return { environment, status: held.length ? ("held" as const) : ("written" as const) };
          } catch (error) {
            return { environment, status: "failed" as const, error: errorText(error) };
          }
        })
      );
    },
    onNavigate: (environment, nextPath, key) => {
      navigate(nextPath);
      setEnvironmentIds([environment]);
      setQuery(key);
    },
    onRefresh: () => overview.refetch(),
    onRename: (secrets, name, onFieldError) => {
      const ids = new Set(secrets.map((secret) => secret.id));
      let applied: Secret[] = [];
      return trackedUpdate("secret", "row", secrets.length, (options) =>
        setResources(
          (current) =>
            current.map((resource): Resource =>
              resource.kind === "secret" && ids.has(resource.id) ? { ...resource, name } : resource
            ),
          (isHeld) => {
            applied = secrets.filter((secret) => !isHeld(secret.environment, secret.path));
            return { title: `Renamed ${secrets[0]?.name ?? "secret"} to ${name}` };
          },
          options,
          onFieldError
        )
      ).then((ok) => {
        if (!ok) return ok;
        applied.forEach((secret) => {
          if (
            unsavedEdits.registry.renameDraft(
              secret.project,
              secret.environment,
              secret.path,
              secret.name,
              name
            ) === "conflict"
          )
            warned(
              `Dropped your unsaved value for ${secret.name} in ${environmentLabel(secret.environment)}`,
              `${name} already has an unsaved change there.`
            );
        });
        return ok;
      });
    }
  });
  const onCreateFolderIn = useCallback(
    (folder: Of<"folder">, environment: string) => setCreatingIn({ folder, environment }),
    []
  );
  const handlers: SecretRowHandlers = {
    ...secretEvents,
    copySecretBlock: pendingHere.length ? "Save or discard pending changes first" : undefined,
    tagOptions,
    tagFiltered: tags.length > 0,
    autoCapitalize: Boolean(projectQuery.data?.autoCapitalization),
    secretNames: shown.flatMap((resource) =>
      resource.kind === "secret" &&
      resource.project === project &&
      resource.path === path &&
      resource.environment === activeEnvironment
        ? [resource.name]
        : []
    )
  };
  const allOnPage =
    selectableOnPage.length > 0 && selectableOnPage.every((key) => selected.includes(key));
  const someOnPage = selectableOnPage.some((key) => selected.includes(key));
  const selectedSecretNames = [
    ...new Set(
      selectedEntries.filter((entry) => entry.kind === "secret").map((entry) => entry.name)
    )
  ];
  const deletable = selectedEntries.filter(
    (entry): entry is Editable => entry.kind === "secret" || entry.kind === "folder"
  );
  const selectedSecrets = selectedEntries.filter(
    (entry): entry is Secret => entry.kind === "secret"
  );
  const selectedFolders = selectedEntries.filter(
    (entry): entry is Of<"folder"> => entry.kind === "folder"
  );
  const rotationsSelected = selectedEntries.some((entry) => entry.kind === "rotation");
  const honeySelected = selectedSecrets.some((secret) => secret.honeyToken);
  const managedSelected = selectedSecrets.some((secret) => secret.managedBy || secret.honeyToken);
  const folderEditBlock =
    writeBlock ??
    selectedFolders
      .map((folder) =>
        blockFor(
          ProjectPermissionSub.SecretFolders,
          ProjectPermissionActions.Edit,
          { environment: folder.environment, secretPath: childPath(folder.path, folder.name) },
          "edit this folder"
        )
      )
      .find(Boolean);
  let moveBlock: string | undefined;
  if (honeySelected) moveBlock = "Moving honey tokens is not supported";
  else if (
    !selectedFolders.length &&
    !rotationsSelected &&
    selectedSecrets.length > 0 &&
    selectedSecrets.every((secret) => secret.managedBy || secret.honeyToken)
  )
    moveBlock = "Rotated secrets are managed by their secret rotation. Move the rotation instead.";
  let bulkCopyBlock: string | undefined;
  if (honeySelected) bulkCopyBlock = "Honey token secrets cannot be copied";
  else if (rotationsSelected || managedSelected) bulkCopyBlock = "Rotated secrets cannot be copied";
  else if (!selectedSecrets.length && !selectedFolders.length) bulkCopyBlock = "Nothing to copy";
  else if (
    new Set([...selectedSecrets, ...selectedFolders].map((entry) => entry.environment)).size > 1
  )
    bulkCopyBlock = "Select secrets from one environment to copy";
  let clipboardBlock: string | undefined;
  if (!selectedSecrets.length) clipboardBlock = "Select at least one secret to copy";
  else if (selectedFolders.length) clipboardBlock = "Folders can't be copied to the clipboard";
  else if (rotationsSelected) clipboardBlock = "Secret rotations can't be copied to the clipboard";
  else if (selectedSecrets.some((secret) => secret.value.status === "unreadable"))
    clipboardBlock = "You don't have permission to read some of the selected values";
  let tagBlock = writeBlock;
  if (!tagBlock && !selectedSecrets.length)
    tagBlock = "Tags apply to secrets, and none are selected";
  let deleteBlock = writeBlock;
  if (!deleteBlock && rotationsSelected)
    deleteBlock = "Secret rotations are deleted from their own row menu";
  else if (!deleteBlock && honeySelected)
    deleteBlock = "Honey tokens are deleted from their own row menu";
  else if (!deleteBlock && managedSelected)
    deleteBlock =
      "Rotated secrets are managed by their secret rotation. Delete the rotation instead.";
  else if (!deleteBlock && !deletable.length) deleteBlock = "Nothing selected can be deleted";
  const groupByEnvironment = <T extends Resource, V>(entries: T[], map: (entry: T) => V) =>
    entries.reduce<Record<string, V[]>>(
      (byEnvironment, entry) => ({
        ...byEnvironment,
        [entry.environment]: [...(byEnvironment[entry.environment] ?? []), map(entry)]
      }),
      {}
    );
  const copySelectionToClipboard = async () => {
    if (selectedSecrets.some((secret) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(secret.name))) {
      toast({
        tone: "bad",
        title: "Cannot copy secrets as .env",
        description:
          "Names must use only letters, numbers, and underscores, and cannot start with a number. Nothing was copied."
      });
      return;
    }
    const values = await valueStore.loader.ensure(selectedSecrets);
    const text = Object.entries(groupByEnvironment(selectedSecrets, (secret) => secret))
      .map(([environment, secrets]) => {
        const lines = secrets.map(
          (secret) =>
            `${secret.name}="${(loadedValue(values, secret) ?? "")
              .replace(/\\/g, "\\\\")
              .replace(/"/g, '\\"')
              .replace(/\r/g, "\\r")
              .replace(/\n/g, "\\n")}"`
        );
        if (!single) lines.unshift(`# ${environment}`);
        return lines.join("\n");
      })
      .join("\n");
    if (await copyText(text, "Failed to copy selected secrets to clipboard")) {
      toast({ tone: "ok", title: secretsCopied(selectedSecrets.length) });
    }
  };
  const clearFilters = () => {
    setQuery("");
    setDebounced("");
    updateSearch({ filterBy: undefined, tags: undefined, search: "" });
    resetView();
  };
  const addNewMenu = (trigger?: ReactNode) => (
    <AddNewMenu
      writeBlock={writeBlock}
      accessBlocks={addBlocks}
      environments={visibleEnvironments}
      environmentBlockOf={(kind, environment) => {
        if (
          path !== "/" &&
          folderTree &&
          !pathEnvironments.some((entry) => entry.value === environment)
        )
          return "This folder doesn't exist in this environment";
        const scope = { environment, secretPath: path };
        if (kind === "import")
          return blockFor(
            ProjectPermissionSub.SecretImports,
            ProjectPermissionActions.Create,
            scope,
            "add secret imports here"
          );
        return blockFor(
          ProjectPermissionSub.Secrets,
          ProjectPermissionSecretActions.Create,
          { ...scope, ...anySecret },
          "create secrets here"
        );
      }}
      copyBlock={pendingHere.length ? "Save or discard pending changes first" : undefined}
      onAdd={(kind, environment) =>
        kind === "dynamic" || kind === "rotation" || kind === "honey"
          ? planGates.guard(kind, () => openFlow(kind))
          : openFlow(kind, environment ? { environments: [environment] } : undefined)
      }
      onUpload={() => setImportRequest({ step: "upload" })}
      onCopySecrets={() =>
        setCopyInvocation({
          origin: "toolbar",
          sourcePath: path,
          sourceEnvironmentSlug: single ? activeEnvironment : ""
        })
      }
      onAddSync={() => setSyncEnvironment(activeEnvironment)}
      onAddProxiedService={() => setProxyMovedOpen(true)}
      importSources={externalImports.sources}
      onImportFrom={(source, environment) => setExternalImport({ source, environment })}
      trigger={trigger}
    />
  );
  const emptyState = (() => {
    if (!folderEmpty && settledFilters.search)
      return (
        <EmptyState
          icon="search"
          title="No matches in this folder"
          description="Clear filters or search all folders"
          actions={
            <>
              <Button variant="ghost" onClick={clearFilters}>
                Clear search
              </Button>
              <Button
                icon="globe"
                onClick={() => {
                  overviewAnalytics.interaction({ action: "search-all-folders", source: "search" });
                  setSearchAllOpen(true);
                }}
              >
                Search all folders
              </Button>
            </>
          }
        />
      );
    if (!folderEmpty) return <NoResultsState size="default" filters onClear={clearFilters} />;
    if (createBlock) return <EmptyState icon="key" title="This table is empty" />;
    return (
      <EmptyState
        icon="upload"
        title="This table is empty"
        description="Drag and drop a secrets file here"
        actions={
          <>
            {gate(
              writeBlock,
              <Button
                variant="outline"
                icon="upload"
                disabledReason={writeBlock}
                onClick={() => {
                  overviewAnalytics.interaction({
                    action: "import-entry",
                    source: "empty-state",
                    resourceType: "mixed"
                  });
                  setImportRequest({ step: "upload" });
                }}
              >
                Upload secrets
              </Button>
            )}
            {gate(
              writeBlock,
              <Button
                icon="plus"
                disabledReason={writeBlock}
                onClick={() => {
                  overviewAnalytics.interaction({
                    action: "create-entry",
                    source: "empty-state",
                    resourceType: "secret"
                  });
                  openFlow("secret");
                }}
              >
                New secret
              </Button>
            )}
          </>
        }
      />
    );
  })();
  const unavailableState = (() => {
    if (noEnvironments)
      return (
        <EmptyState
          icon="folder"
          title="No environments yet"
          actions={
            <Button
              icon="plus"
              disabledReason={
                permission.can(ProjectPermissionActions.Create, ProjectPermissionSub.Environments)
                  ? undefined
                  : "You don't have permission to add environments"
              }
              onClick={() => planGates.guard("environment", () => setAddingEnvironment(true))}
            >
              Add environment
            </Button>
          }
        />
      );
    if (legacy)
      return (
        <ProjectUpgradeState
          projectId={projectId}
          upgradeStatus={projectQuery.data?.upgradeStatus}
          onRefetch={refetchProject}
        />
      );
    if (missingFolder)
      return (
        <EmptyState
          icon="folder"
          title="Folder not found"
          description={
            hiddenHolders.length
              ? `This folder only exists in ${hiddenHolders.map((environment) => environment.label).join(", ")}.`
              : "This folder doesn't exist in any selected environment."
          }
          actions={
            <>
              {hiddenHolders.length > 0 && (
                <Button
                  onClick={() => {
                    setEnvironmentIds([
                      ...visibleEnvironments.map((environment) => environment.value),
                      ...hiddenHolders.map((environment) => environment.value)
                    ]);
                    setSort({ field: "name", direction: "asc" });
                  }}
                >
                  Show {hiddenHolders.length === 1 ? hiddenHolders[0].label : "environments"}
                </Button>
              )}
              <Button asChild variant={hiddenHolders.length ? "outline" : undefined}>
                <Link
                  from={ROUTE}
                  to="."
                  search={(previous) =>
                    withoutDefaults(
                      { ...previous, secretPath: closestFolder, search: "" },
                      { secretPath: "/", search: "", environments: [] }
                    )
                  }
                >
                  {closestFolder === "/" ? "Go to root folder" : "Go to closest folder"}
                </Link>
              </Button>
            </>
          }
        />
      );
    if (failed)
      return (
        <EmptyState
          icon="alert"
          title="Could not load resources"
          description={errorText(overview.error)}
          actions={<Button onClick={() => overview.refetch()}>Retry</Button>}
        />
      );
    return undefined;
  })();
  const activeSort = sortOptions.find(
    (option) => option.value === `${sort.field}-${sort.direction}`
  );
  const sortIcon = sort.direction === "desc" ? "arrow-down" : "arrow-up";
  const nameSortActive = !sort.environment && activeSort?.value !== "name-asc";
  const sortSummary =
    activeSort &&
    (nameSortActive || sort.environment) &&
    [
      activeSort.chip,
      sort.environment &&
        (visibleEnvironments.find((environment) => environment.value === sort.environment)?.label ??
          sort.environment)
    ]
      .filter(Boolean)
      .join(", ");
  const sortMenu = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <TableHeadButton
          data-active={nameSortActive || undefined}
          aria-label={
            nameSortActive ? `Name column menu, sorted by ${sortSummary}` : "Name column menu"
          }
        >
          Name
          {nameSortActive && <Icon name={sortIcon} />}
          <span className={styles.push}>
            <Icon name="chev-down" size="var(--cipher-size-icon-xs)" />
          </span>
        </TableHeadButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuLabel>Sort by</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={sort.environment ? "" : `${sort.field}-${sort.direction}`}
          onValueChange={(value) => {
            const option = sortOptions.find((entry) => entry.value === value);
            if (!option) return;
            overviewAnalytics.interaction({ action: "sort", source: "header" });
            setSort({ field: option.field, direction: option.direction });
            setPage(1);
          }}
        >
          {sortOptions
            .filter((option) => single || option.field === "name")
            .map((option) => (
              <DropdownMenuRadioItem key={option.value} value={option.value}>
                {option.label}
              </DropdownMenuRadioItem>
            ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
  const environmentMenu = (environment: { value: string; label: string }) => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <TableHeadButton
          data-active={sort.environment === environment.value || undefined}
          aria-label={
            sort.environment === environment.value
              ? `${environment.label} column menu, sorted by ${sortSummary}`
              : `${environment.label} column menu`
          }
        >
          <span className={styles.envLabel}>
            <TruncatedLabel>{environment.label}</TruncatedLabel>
          </span>
          <span className={styles.envSlug}>
            <TruncatedLabel>{environment.value}</TruncatedLabel>
          </span>
          <span className={`${styles.push} ${styles.envChevron}`}>
            <Icon
              name={sort.environment === environment.value ? sortIcon : "chev-down"}
              size="var(--cipher-size-icon-xs)"
            />
          </span>
        </TableHeadButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>Sort secrets by recency</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuLabel>{`Use ${environment.label} timestamps`}</DropdownMenuLabel>
            <DropdownMenuRadioGroup
              value={
                sort.environment === environment.value ? `${sort.field}-${sort.direction}` : ""
              }
              onValueChange={(value) => {
                const option = sortOptions.find((entry) => entry.value === value);
                if (!option) return;
                overviewAnalytics.interaction({ action: "sort", source: "header" });
                setSort({
                  field: option.field,
                  direction: option.direction,
                  environment: environment.value
                });
                setPage(1);
              }}
            >
              {sortOptions
                .filter((option) => option.field !== "name")
                .map((option) => (
                  <DropdownMenuRadioItem key={option.value} value={option.value}>
                    {option.label}
                  </DropdownMenuRadioItem>
                ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={async () => {
            if (await copyText(environment.value, "Failed to copy the environment slug")) {
              toast({ tone: "ok", title: "Environment slug copied to clipboard" });
            }
          }}
        >
          <Icon name="copy" />
          Copy environment slug
        </DropdownMenuItem>
        <DropdownMenuItem
          disabledReason={exportBlockOf(exportCountOf(environment.value))}
          onSelect={() => exportEnv(environment.value, "download")}
        >
          <Icon name="download" />
          Download as .env
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={() => {
            overviewAnalytics.interaction({ action: "history", source: "header" });
            viewCommits(environment);
          }}
        >
          <Icon icon={GitCommitIcon} />
          View commit history
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          variant="destructive"
          disabledReason={writeBlock}

          onSelect={() => setDeletingEnvironment(environment)}
        >
          <Icon name="trash" />
          Delete environment
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const referenceSource: ReferenceSource = {
    project,
    environments: projectEnvironments,
    resources,
    onFocusReference: ({ environment, path: nextPath, key }) => {
      if (nextPath !== undefined && nextPath !== path) navigate(nextPath);
      if (environment) setEnvironmentIds([environment]);
      setQuery(key ?? (nextPath !== undefined && nextPath !== path ? "" : query));
    },
    report: (message) => toast({ tone: "bad", title: message })
  };
  const provide = (children: ReactNode) =>
    valueStore.provider(
      planGates.provider(
        <UnsavedEditsContext value={single ? undefined : unsavedEdits.context}>
          <OpenEditsContext value={openEdits}>
            <OverviewAnalyticsProvider value={overviewAnalytics}>
              {children}
            </OverviewAnalyticsProvider>
          </OpenEditsContext>
        </UnsavedEditsContext>
      )
    );
  return provide(
    <BreadthContext value={holdBreadth}>
      <ReferenceSourceProvider value={referenceSource}>
        <div ref={root}>
          <OverviewFileDrop
            disabled={Boolean(writeBlock || createBlock || importRequest)}
            onFile={(file) => {
              overviewAnalytics.flow(
                { action: "import", resourceType: "mixed", source: "drop" },
                "input-received"
              );
              setImportRequest({ step: "upload", file });
            }}
          >
            <div className={styles.fileOverlay}>
              <div className={styles.fileOverlayCard}>
                <Icon name="file-text" size={24} className={styles.fileOverlayIcon} />
                <Heading size="subsection">Drop to import secrets</Heading>
              </div>
            </div>
          </OverviewFileDrop>
          <div>
            <div>
              <div className={styles.page}>
                <PageHeader
                  size="md"
                  className={styles.header}
                  title={nameLabel(projectName, "project")}
                  description={projectQuery.data?.description || undefined}
                  badges={<PendingApprovalsBadge orgId={orgId} projectId={projectId} />}
                  moreActions={[
                    single
                      ? {
                          label: "Manage access",
                          icon: "users",
                          disabledReason: writeBlock ?? rootAccessBlockAt(activeEnvironment),
                          onSelect: () => openRootAccess(activeEnvironment)
                        }
                      : {
                          label: "Manage access",
                          icon: "users",
                          disabledReason: environmentChoice(
                            visibleEnvironments,
                            writeBlock,
                            rootAccessBlockAt
                          ).reason,
                          menu: (
                            <EnvironmentItems
                              environments={visibleEnvironments}
                              blockOf={rootAccessBlockAt}
                              onSelect={(environment) => openRootAccess(environment.value)}
                            />
                          )
                        }
                  ]}
                  actions={
                    <>
                      <EnvironmentAction
                        label="Commit history"
                        icon="history"
                        environments={visibleEnvironments}
                        disabledReason={writeBlock}
                        onSelect={(environment) => {
                          overviewAnalytics.interaction({ action: "history", source: "header" });
                          viewCommits(environment);
                        }}
                      />
                      {addNewMenu()}
                    </>
                  }
                />
                <div className={styles.toolbar}>
                  <div className={styles.envPicker}>
                    <EnvironmentPicker
                      projectId={projectId}
                      environments={noEnvironments ? [] : projectEnvironments}
                      selected={noEnvironments ? [] : environmentIds}
                      onChange={(value) => {
                        overviewAnalytics.interaction({
                          action: "environment-selection",
                          source: "header"
                        });
                        setEnvironmentIds(value);
                        setSort({ field: "name", direction: "asc" });
                        resetView();
                      }}
                      onCreated={() => projectQuery.refetch?.()}
                      report={report}
                      disabledReason={writeBlock}
                    />
                  </div>
                  <div className={styles.search}>
                    <ResourceSearchInput
                      value={query}
                      pending={pendingResults.search && !unavailable}
                      disabled={unavailable}
                      onChange={(value) => {
                        if (Boolean(value.trim()) !== Boolean(query.trim()))
                          overviewAnalytics.interaction({
                            action: value.trim() ? "search-started" : "search-cleared",
                            source: "search"
                          });
                        setQuery(value);
                        setPage(1);
                        setSelected([]);
                      }}
                      onSearchAllFolders={() => {
                        overviewAnalytics.interaction({
                          action: "search-all-folders",
                          source: "search"
                        });
                        setSearchAllOpen(true);
                      }}
                    />
                  </div>
                  <div className={styles.toolbarActions}>
                    <ResourceFilterMenu
                      types={types}
                      onToggleType={(kind) => {
                        overviewAnalytics.interaction({
                          action: "resource-filter",
                          source: "header"
                        });
                        setTypes(
                          types.includes(kind)
                            ? types.filter((entry) => entry !== kind)
                            : [...types, kind]
                        );
                        resetView();
                      }}
                      tags={tagOptions}
                      selectedTags={tags}
                      onToggleTag={(tag) => {
                        overviewAnalytics.interaction({ action: "tag-filter", source: "header" });
                        setTags(
                          tags.includes(tag)
                            ? tags.filter((entry) => entry !== tag)
                            : [...tags, tag]
                        );
                        resetView();
                      }}
                      onClearTags={() => {
                        overviewAnalytics.interaction({ action: "clear-tags", source: "header" });
                        setTags([]);
                        resetView();
                      }}
                    />
                    <ExportMenu
                      disabledReason={unavailable ? writeBlock : undefined}
                      environments={visibleEnvironments}
                      countOf={exportCountOf}
                      onExport={exportEnv}
                    />
                  </div>
                </div>
                <div className={styles.tableBlock}>
                  <div className={styles.notices}>
                    <DraftsElsewhereLine
                      pending={draftsElsewhere}
                      multipleCount={single ? unsavedEdits.count : 0}
                      onOpen={openDrafts}
                      onOpenMultiple={() => setEnvironmentIds(ALL_ENVIRONMENTS)}
                    />
                    {!unavailableState && single && (
                      <RequestAccessLine
                        orgId={orgId}
                        projectId={projectId}
                        environment={activeEnvironment}
                        secretPath={path}
                      />
                    )}
                  </div>
                  <div className={styles.tableFrame}>
                    <FolderBreadcrumbBar
                      path={path}
                      environments={accessEnvironments}
                      manageAccessBlock={writeBlock}
                      accessBlockOf={folderAccessBlockAt}
                      onManageAccess={(environment) =>
                        startRowAction({
                          kind: "folder",
                          action: "access",
                          environment,
                          secretPath: path
                        })
                      }
                      actions={
                        !unavailableState && (
                          <>
                            {sortSummary && (
                              <ButtonGroup label="Applied sort" className={styles.sortChip}>
                                <ButtonGroupText size="xs">
                                  <TruncatedLabel>{sortSummary}</TruncatedLabel>
                                </ButtonGroupText>
                                <Button
                                  variant="outline"
                                  size="xs"
                                  icon="x"
                                  iconOnly
                                  onClick={() => {
                                    setSort({ field: "name", direction: "asc" });
                                    setPage(1);
                                  }}
                                >
                                  Clear sort
                                </Button>
                              </ButtonGroup>
                            )}
                            <SecretSyncStatusBadge
                              syncs={syncs}
                              project={project}
                              environments={visibleEnvironments.map(
                                (environment) => environment.value
                              )}
                              path={path}
                            />
                            {single &&
                              !mobile &&
                              windowRows.some(([, entries]) =>
                                ["secret", "import"].includes(entries[0].kind)
                              ) && (
                                <Button
                                  variant="ghost"
                                  size="xs"
                                  aria-pressed={revealAll}
                                  onClick={() => {
                                    overviewAnalytics.interaction({
                                      action: revealAll ? "hide" : "reveal",
                                      source: "header",
                                      resourceType: "secret"
                                    });
                                    setRevealAll(!revealAll);
                                  }}
                                >
                                  <Icon icon={revealAll ? EyeOffIcon : EyeIcon} />
                                  <span className={styles.bandLabel}>
                                    {revealAll ? "Hide values" : "Show values"}
                                  </span>
                                </Button>
                              )}
                            {!single && !mobile && (
                              <>
                                <EnvironmentPager tableRef={tableRef} count={columns.length} />
                                <Button
                                  variant="ghost"
                                  size="xs"
                                  disabledReason={
                                    expandableKeysOnPage.length
                                      ? undefined
                                      : "No secrets on this page to open"
                                  }
                                  onClick={() => {
                                    overviewAnalytics.interaction({
                                      action: allOpen ? "collapse-all" : "expand-all",
                                      source: "header"
                                    });
                                    setExpandedRows(
                                      allOpen
                                        ? []
                                        : [...new Set([...expandedRows, ...expandableKeysOnPage])]
                                    );
                                  }}
                                >
                                  <Icon icon={allOpen ? ChevronsDownUpIcon : ChevronsUpDownIcon} />
                                  <span className={styles.bandLabel}>
                                    {allOpen ? "Close all" : "Open all"}
                                  </span>
                                </Button>
                                <Tooltip
                                  content={
                                    showValues
                                      ? "Values of every secret you open are shown. Select to hide them."
                                      : "Show values of open secrets and any you open later. Remembered in this browser."
                                  }
                                >
                                  <Button
                                    variant="ghost"
                                    size="xs"
                                    aria-pressed={showValues}
                                    onClick={() => {
                                      overviewAnalytics.interaction({
                                        action: showValues ? "hide" : "reveal",
                                        source: "header",
                                        resourceType: "secret"
                                      });
                                      if (showValues)
                                        localStorage.removeItem("overview-reveal-all-values");
                                      else
                                        localStorage.setItem("overview-reveal-all-values", "true");
                                      setShowValues(!showValues);
                                    }}
                                  >
                                    <Icon icon={showValues ? EyeOffIcon : EyeIcon} />
                                    <span className={styles.bandLabel}>
                                      {showValues ? "Hide values" : "Show values"}
                                    </span>
                                  </Button>
                                </Tooltip>
                              </>
                            )}
                          </>
                        )
                      }
                      report={report}
                    />
                    {unavailableState ?? (
                      <Table
                        raised
                        refreshing={pendingResults.results}
                        className={styles.table}
                        data-mode={tableMode}
                        onTouchStartCapture={(event) => {
                          touchedAt.current = event.timeStamp;
                        }}
                        onTouchEndCapture={(event) => {
                          const held = event.timeStamp - touchedAt.current >= LONG_PRESS_MS;
                          if (mobile && held && event.cancelable) event.preventDefault();
                        }}
                        containerRef={measureTable}
                        data-name-resized={nameWidth ? "" : undefined}
                        style={
                          {
                            "--secrets-env-count": single ? 0 : columns.length,
                            "--secrets-name-user": nameWidth ? `${nameWidth}px` : undefined,
                            "--secrets-env-fixed": `${resizedEnvironmentWidths.reduce((sum, width) => sum + width, 0)}px`,
                            "--secrets-env-resized": resizedEnvironmentWidths.length
                          } as CSSProperties
                        }
                        aria-label={`Resources in ${project} at ${path}`}
                      >
                        <colgroup>
                          <col className={styles.colIcon} />
                          {mobile ? (
                            <col />
                          ) : (
                            <>
                              <col className={single ? styles.colName : styles.colNameMulti} />
                              {single ? (
                                <col />
                              ) : (
                                columns.map((environment, index) => {
                                  const width = environmentWidths[index];
                                  return (
                                    <col
                                      key={environment.value}
                                      data-env-resized={width ? "" : undefined}
                                      style={
                                        width
                                          ? ({
                                              "--secrets-env-user": `${width}px`
                                            } as CSSProperties)
                                          : undefined
                                      }
                                    />
                                  );
                                })
                              )}
                            </>
                          )}
                        </colgroup>
                        <TableHeader ground="paper">
                          <TableRow>
                            <TableHead pin={pin} selection divider={false}>
                              <span className={styles.iconSlot}>
                                <Checkbox
                                  aria-label="Select all resources on this page"
                                  checked={allOnPage}
                                  indeterminate={someOnPage && !allOnPage}
                                  disabled={!selectableOnPage.length}
                                  onCheckedChange={() =>
                                    setSelected(
                                      allOnPage
                                        ? selected.filter((key) => !selectableOnPage.includes(key))
                                        : [...new Set([...selected, ...selectableOnPage])]
                                    )
                                  }
                                />
                              </span>
                            </TableHead>
                            <TableHead pin={pin} pinOffset="var(--cipher-size-row)">
                              {sortMenu}
                              {!tableNarrow && !mobile && (
                                <ColumnResize
                                  label="Name"
                                  onResize={(width) =>
                                    setColumnWidths((current) => ({
                                      ...current,
                                      [single ? "single" : "multi"]: width
                                    }))
                                  }
                                />
                              )}
                            </TableHead>
                            {!mobile && (
                              <>
                                {single ? (
                                  <TableHead>Value</TableHead>
                                ) : (
                                  columns.map((environment, index) => (
                                    <TableHead key={environment.value}>
                                      {environmentMenu(environment)}
                                      {!tableNarrow && index < columns.length - 1 && (
                                        <ColumnResize
                                          label={environment.label}
                                          onResize={(width) =>
                                            setColumnWidths((current) => ({
                                              ...current,
                                              environments: {
                                                ...current.environments,
                                                [environment.value]: width
                                              }
                                            }))
                                          }
                                        />
                                      )}
                                    </TableHead>
                                  ))
                                )}
                                <TableActionsHead slots={narrow ? 1 : ROW_ACTION_SLOTS} />
                              </>
                            )}
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {(loading || resolvingEmpty) &&
                            Array.from({ length: 8 }, (_, index) => (
                              <TableRow key={`skeleton-${index + 1}`}>
                                <TableCell pin={pin} selection divider={false}>
                                  <Skeleton
                                    width="var(--cipher-size-icon)"
                                    height="var(--cipher-size-icon)"
                                  />
                                </TableCell>
                                <TableCell colSpan={colSpan - 1}>
                                  <Skeleton
                                    width="var(--cipher-size-text-min)"
                                    height="var(--cipher-size-icon)"
                                  />
                                </TableCell>
                              </TableRow>
                            ))}
                          {!loading && !resolvingEmpty && totalCount === 0 && (
                            <TableRow>
                              <TableCell colSpan={colSpan} className={styles.emptyCell}>
                                <div className={styles.emptyPad}>
                                  <EmptyScope fill>{emptyState}</EmptyScope>
                                </div>
                              </TableCell>
                            </TableRow>
                          )}
                          {canQuickAdd && mobile && (
                            <MobileAddRow
                              typeMenu={addNewMenu(
                                <Button variant="ghost" size="icon-row" iconOnly icon="plus">
                                  Add another resource type
                                </Button>
                              )}
                              onAdd={() => openFlow("secret")}
                            />
                          )}
                          {canQuickAdd && !mobile && (
                            <QuickAddRow
                              typeMenu={addNewMenu(
                                <Button variant="ghost" size="icon-row" iconOnly icon="plus">
                                  Add another resource type
                                </Button>
                              )}
                              scope={{ project, environment: activeEnvironment, path }}
                              multiple={!single}
                              environments={visibleEnvironments.map(
                                (environment) => environment.value
                              )}
                              colSpan={(single ? 1 : columns.length) + 1}
                              existing={ordered
                                .filter(([, entries]) => entries[0].kind === "secret")
                                .map(([, entries]) => entries[0].name)}
                              tagOptions={tagOptions}
                              tagsBlock={deniedEverywhere(
                                ProjectPermissionSub.Tags,
                                ProjectPermissionActions.Read
                              )}
                              canCreateTags={
                                !deniedEverywhere(
                                  ProjectPermissionSub.Tags,
                                  ProjectPermissionActions.Create
                                )
                              }
                              onCreate={(key, value, annotations, onFieldError) => {
                                pinQuickAdded(key);
                                const finish = overviewAnalytics.start(
                                  { action: "create", resourceType: "secret", source: "quick-add" },
                                  { countBucket: "1" }
                                );
                                let approvalOnly = false;
                                return create(
                                  key,
                                  value,
                                  visibleEnvironments.map((environment) => environment.value),
                                  annotations,
                                  onFieldError,
                                  {
                                    onApplied: (outcome) => {
                                      ({ approvalOnly } = outcome);
                                    }
                                  }
                                ).then(
                                  (saved) => {
                                    finish(flowOutcome(saved, approvalOnly));
                                    return saved;
                                  },
                                  (error: unknown) => {
                                    finish("failed");
                                    throw error;
                                  }
                                );
                              }}
                              onQueue={
                                single
                                  ? (key, value, annotations) => {
                                      pinQuickAdded(key);
                                      overviewAnalytics.flow(
                                        {
                                          action: "create",
                                          resourceType: "secret",
                                          source: "quick-add"
                                        },
                                        "staged",
                                        { countBucket: "1" }
                                      );
                                      const timestamp = new Date().toISOString();
                                      setPending((current) => [
                                        ...current,
                                        {
                                          id: crypto.randomUUID(),
                                          type: "create",
                                          next: {
                                            kind: "secret",
                                            id: crypto.randomUUID(),
                                            project,
                                            environment: activeEnvironment,
                                            path,
                                            name: key,
                                            value: { status: "present", value },
                                            version: 1,
                                            ...annotations,
                                            createdAt: timestamp,
                                            updatedAt: timestamp
                                          }
                                        }
                                      ]);
                                      setSelected([]);
                                    }
                                  : undefined
                              }
                              onPasteSecrets={(parsed) => {
                                overviewAnalytics.flow(
                                  { action: "import", resourceType: "mixed", source: "paste" },
                                  "input-received",
                                  { countBucket: countBucket(Object.keys(parsed).length) }
                                );
                                setImportRequest({ step: "paste", parsed });
                              }}
                            />
                          )}
                          {!loading &&
                            windowRows.map(([key, entries]) => {
                              const first = entries[0];
                              if (first.kind === "import")
                                return (
                                  <ImportRow
                                    key={key}
                                    rowKey={key}
                                    entries={entries as Of<"import">[]}
                                    ctx={ctx}
                                    source={importSource}
                                    projectId={project}
                                    revealAll={!mobile && (single ? revealAll : showValues)}
                                  />
                                );
                              if (first.kind === "folder")
                                return (
                                  <FolderRow
                                    key={key}
                                    rowKey={key}
                                    entries={entries as Of<"folder">[]}
                                    ctx={ctx}
                                    secretPath={childPath(path, first.name)}
                                    onEdit={setEditingFolder}
                                    onDelete={setDeletingFolder}
                                    onCreateIn={onCreateFolderIn}
                                  />
                                );
                              if (first.kind === "secret")
                                return (
                                  <SecretRow
                                    key={single ? first.id : key}
                                    rowKey={key}
                                    entries={entries as Secret[]}
                                    ctx={ctx}
                                    revealAll={!mobile && (single ? revealAll : showValues)}
                                    handlers={handlers}
                                    importedIn={importedIn(first.name)}
                                  />
                                );
                              return (
                                <KindRow
                                  key={key}
                                  rowKey={key}
                                  kind={first.kind}
                                  entries={entries}
                                  ctx={ctx}
                                />
                              );
                            })}
                        </TableBody>
                      </Table>
                    )}
                  </div>
                  {totalCount > 0 && (
                    <div className={styles.footer}>
                      <ResourceCount counts={totals} />
                      {!unavailableState && totalCount > 0 && (
                        <div className={styles.pagination}>
                          <Pagination
                            page={currentPage}
                            total={totalCount}
                            pageSize={perPage}
                            pageSizeOptions={[10, 20, 50, 100]}
                            onPageChange={(value) => {
                              overviewAnalytics.interaction({
                                action: "pagination",
                                source: "header"
                              });
                              setPage(value);
                              setSelected([]);
                            }}
                            onPageSizeChange={(value) => {
                              setPerPage(value);
                              setPage(1);
                              setSelected([]);
                            }}
                          />
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
            <div
              className={styles.fabDock}
              data-active={
                selected.length > 0 ||
                (pendingHere.length > 0 && !reviewOpen) ||
                (unsavedCount > 0 && !unsavedReviewOpen) ||
                undefined
              }
            >
              <FloatingActionBar
                label="Pending change actions"
                count={selected.length || unsavedReviewOpen ? 0 : unsavedCount}
                noun={unsavedCount === 1 ? "pending change" : "pending changes"}
                clearLabel="Discard changes"
                onClear={() => {
                  if (!unsavedEdits.committing) setDiscardingUnsaved(true);
                }}
                actions={[
                  { label: "Review", icon: "eye", onClick: () => setUnsavedReviewOpen(true) },
                  {
                    label: commitLabel(unsavedCount),
                    icon: SaveIcon,
                    shortcut: "mod+S",
                    disabled: unsavedEdits.committing || Boolean(saveStage),
                    loading: unsavedEdits.committing || saveStage?.stage === "lookup",
                    onClick: () => startSave("")
                  }
                ]}
              />
              {saveStage?.stage === "lookup" && (
                <DependentsLookup
                  changes={saveStage.changes}
                  onDone={(dependents) => {
                    const { message } = saveStage;
                    if (dependents.length) {
                      setSaveStage({ stage: "confirm", dependents, message });
                      return;
                    }
                    setSaveStage(undefined);
                    saveUnsaved(message);
                  }}
                />
              )}
              <ConfirmDependentsDialog
                open={saveStage?.stage === "confirm"}
                dependents={saveStage?.stage === "confirm" ? saveStage.dependents : []}
                plural={unsavedCount > 1}
                onOpenChange={(open) => {
                  if (!open) setSaveStage(undefined);
                }}
                onConfirm={() => {
                  setSaveStage(undefined);
                  saveUnsaved(saveStage?.message ?? "");
                }}
              />
              {pendingHere.length ? (
                <FloatingActionBar
                  label="Pending change actions"
                  count={reviewOpen ? 0 : pendingHere.length}
                  noun={pendingHere.length === 1 ? "pending change" : "pending changes"}
                  clearLabel="Discard changes"
                  onClear={() => setDiscardingPending(true)}
                  actions={[
                    { label: "Review", icon: "eye", onClick: () => setReviewOpen(true) },
                    {
                      label: commitLabel(pendingHere.length),
                      icon: SaveIcon,
                      shortcut: "mod+S",
                      disabledReason: writeBlock,
                      onClick: () => savePending(pendingHere, "")
                    }
                  ]}
                />
              ) : (
                <FloatingActionBar
                  count={selectedRowCount}
                  total={selectableRowsOnPage}
                  noun={selectionNoun}
                  countDetail={selectionDetail}
                  onSelectAll={() => {
                    overviewAnalytics.interaction({
                      action: "select-page",
                      source: "bulk",
                      countBucket: countBucket(selectableOnPage.length)
                    });
                    setSelected(selectableOnPage);
                  }}
                  onClear={() => setSelected([])}
                  actions={[
                    ...(mobile && selectedRowCount === 1 && selectedFolders.length
                      ? [
                          {
                            label: "Edit folder",
                            icon: "pencil" as const,
                            disabledReason: folderEditBlock,
                            onClick: () => setEditingFolder(selectedFolders[0])
                          }
                        ]
                      : []),
                    {
                      label: "Add tags",
                      icon: "plus",
                      disabledReason: tagBlock,
                      onClick: () => {
                        overviewAnalytics.interaction({
                          action: "bulk-tags",
                          source: "bulk",
                          countBucket: countBucket(selectedSecrets.length)
                        });
                        setTagging(selectedSecrets);
                      }
                    },
                    {
                      label: "Move",
                      icon: "folder",
                      disabledReason: writeBlock ?? moveBlock,
                      onClick: () => {
                        overviewAnalytics.interaction({
                          action: "bulk-move",
                          source: "bulk",
                          countBucket: countBucket(selectedEntries.length)
                        });
                        setMoving(selectedEntries);
                      }
                    },
                    {
                      label: "Copy",
                      icon: "copy",
                      items: [
                        {
                          label: "Copy to clipboard",
                          icon: "clipboard-list",
                          disabledReason: clipboardBlock,
                          disabledFix: selectedFolders.length
                            ? {
                                label: "Deselect folders",
                                onClick: () => {
                                  const folderKeys = new Set(selectedFolders.map(selectionKey));
                                  setSelected((current) =>
                                    current.filter((key) => !folderKeys.has(key))
                                  );
                                }
                              }
                            : undefined,
                          onClick: copySelectionToClipboard
                        },
                        {
                          label: "Copy to new source",
                          icon: "folder-open",
                          disabledReason: bulkCopyBlock,
                          onClick: () =>
                            setCopyInvocation({
                              origin: "bulk",
                              sourcePath: path,
                              selectedSecretCount: selectedSecretNames.length,
                              sourceEnvironmentSlug: single ? activeEnvironment : undefined,
                              secretsByEnvironment: groupByEnvironment(
                                selectedSecrets,
                                (secret) => ({
                                  id: secret.id,
                                  name: secret.name,
                                  path: secret.path,
                                  isRotated: Boolean(secret.managedBy),
                                  isHoneyToken: Boolean(secret.honeyToken)
                                })
                              ),
                              folderNames: [
                                ...new Set(selectedFolders.map((folder) => folder.name))
                              ],
                              foldersByEnvironment: groupByEnvironment(
                                selectedFolders,
                                (folder) => ({
                                  path: childPath(path, folder.name)
                                })
                              )
                            })
                        }
                      ]
                    },
                    {
                      label: "Delete",
                      icon: "trash",
                      danger: true,
                      disabledReason: deleteBlock,
                      onClick: () => setDeleting(deletable)
                    }
                  ]}
                />
              )}
            </div>
          </div>
          {editingFolder && (
            <EditFolderDialog
              name={editingFolder.name}
              description={editingFolder.description}
              showDescriptionOverwriteWarning={!single}
              onClose={() => setEditingFolder(undefined)}
              onSave={(name, description) => updateFolder(editingFolder, name, description)}
            />
          )}
          <AlertDialog
            open={Boolean(deletingFolder)}
            onOpenChange={(open) => {
              if (!open) setDeletingFolder(undefined);
            }}
          >
            <AlertDialogContent tone="danger">
              <AlertDialogHeader>
                <AlertDialogTitle>Delete folder</AlertDialogTitle>
                <AlertDialogDescription>
                  Deletes the folder and everything in it. You can restore it by rolling back to an
                  earlier commit.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  variant="destructive"
                  onClick={() => deletingFolder && deleteFolder(deletingFolder)}
                >
                  Delete
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
          <DeleteDialog
            targets={deleting}
            keyScope={
              deleteMode === "key"
                ? {
                    environments: ctx.columns,
                    ctx,
                    importedFrom,
                    complete: !tags.length
                  }
                : undefined
            }
            outcomes={deleteOutcomes}
            running={deleteRunning}
            single={single}
            projectId={projectId}
            path={path}
            onClose={closeDelete}
            onConfirm={deleteTargets}
          />
          {(() => {
            const host = {
              onClose: () => setRowAction(undefined),
              scope: { project, path, environments: projectEnvironments, visibleEnvironments },
              resources,
              onApply: setResources,
              onToast: (tone: "ok" | "bad" | "neutral", feedback: FlowFeedback) =>
                toast({ tone, ...feedback })
            };
            const pick = <K extends RowAction["kind"]>(kind: K) =>
              rowAction?.kind === kind ? (rowAction as Extract<RowAction, { kind: K }>) : undefined;
            return (
              <>
                <FolderActions action={pick("folder")} {...host} />
                <ImportActions action={pick("import")} {...host} />
                <DynamicSecretActions action={pick("dynamic")} {...host} />
                <RotationActions action={pick("rotation")} {...host} />
                <HoneyTokenActions action={pick("honey")} {...host} />
                <ProxiedServiceActions action={pick("proxy")} {...host} />
                <ImportSecretsSheet
                  {...host}
                  request={importRequest}
                  scopeState={(scope) => (overviewHolds(scope) ? "loaded" : breadth.state(scope))}
                  onClose={() => setImportRequest(undefined)}
                  onComplete={(targets) => {
                    if (
                      !environmentIds.length ||
                      targets.every((entry) => environmentIds.includes(entry))
                    )
                      return;
                    setEnvironmentIds([...new Set([...environmentIds, ...targets])]);
                  }}
                />
                {creatingIn && (
                  <CreateFolderInDialog
                    folder={creatingIn.folder}
                    environment={
                      projectEnvironments.find(
                        (option) => option.value === creatingIn.environment
                      ) ?? { value: creatingIn.environment, label: creatingIn.environment }
                    }
                    environments={projectEnvironments}
                    resources={resources}
                    scopeState={breadth.state}
                    onClose={() => setCreatingIn(undefined)}
                    onCreate={insert}
                    onApply={setResources}
                    onError={(title, description) => toast({ title, description, tone: "bad" })}
                  />
                )}
                <CopySecretsSheet
                  {...host}
                  invocation={copyInvocation}
                  onClose={() => setCopyInvocation(undefined)}
                  onCompleted={() => {
                    if (copyInvocation?.origin === "bulk") setSelected([]);
                  }}
                />
                <BulkTagDialog
                  {...host}
                  targets={tagging}
                  onClose={() => setTagging(undefined)}
                  onCompleted={() => setSelected([])}
                />
                <MoveSecretsDialog
                  {...host}
                  targets={moving}
                  onClose={() => setMoving(undefined)}
                  onCompleted={() => setSelected([])}
                />
                <CommitHistorySheet
                  {...host}
                  environment={commitEnvironment}
                  initialSearch={commitSearch}
                  onClose={() => setCommitEnvironment(undefined)}
                />
              </>
            );
          })()}
          {visibleEnvironments.length > 0 && (
            <ExternalImportOverlay
              source={externalImport?.source}
              connections={externalImports.connections}
              projectId={projectId}
              environment={externalImport?.environment ?? visibleEnvironments[0]}
              path={path}
              onClose={() =>
                setExternalImport((current) => current && { ...current, source: undefined })
              }
            />
          )}
          <CreateSecretSyncSheet
            open={syncEnvironment !== undefined}
            onOpenChange={(open) => {
              if (!open) setSyncEnvironment(undefined);
            }}
            scope={{ project, path, environments: projectEnvironments, visibleEnvironments }}
            initial={syncEnvironment ? { environment: syncEnvironment, path } : undefined}
            syncs={syncs}
            onCreate={(sync, feedback, failureAlertChannels) =>
              createSecretSync
                .mutateAsync({
                  projectId,
                  destination: sync.destination as SecretSync,
                  name: sync.name,
                  description: sync.description,
                  connectionId: sync.connectionId ?? "",
                  environment: sync.environment,
                  secretPath: sync.path,
                  includeAllSubFolders: sync.includeAllSubFolders,
                  isAutoSyncEnabled: sync.autoSync,
                  destinationConfig: sync.destinationConfig,
                  syncOptions: sync.syncOptions
                } as TCreateSecretSyncDTO)
                .then(
                  async (created) => {
                    await addSyncFailureAlert(created, failureAlertChannels);
                    setSyncEnvironment(undefined);
                    toast({ tone: "ok", ...feedback });
                  },
                  (error: unknown) =>
                    !wasErrorReported(error) &&
                    toast({
                      tone: "bad",
                      title: "Failed to create secret sync",
                      description: errorText(error)
                    })
                )
            }
            onToast={(tone, feedback) => toast({ tone, ...feedback })}
          />
          <AddEnvironmentDialog
            projectId={projectId}
            open={addingEnvironment}
            onOpenChange={setAddingEnvironment}
            report={report}
            onCreated={(slug) => {
              projectQuery.refetch?.();
              setEnvironmentIds([slug]);
            }}
          />
          <SearchAllFoldersSheet
            open={searchAllOpen}
            onOpenChange={setSearchAllOpen}
            projectId={projectId}
            orgId={orgId}
            environments={projectQuery.data?.environments ?? []}
            tags={tagList}
            folderTree={folderTree}
            initialQuery={query}
            onSelect={(selection) => {
              setCarriedQuery(selection);
              setQuery(selection.search);
              setDebounced(selection.search);
              resetView();
            }}
          />
          <ReviewSheet
            open={reviewOpen}
            pending={pendingHere}
            onOpenChange={setReviewOpen}
            onDiscard={(change) => discardPending([change], "row")}
            onCommit={(message) => savePending(pendingHere, message)}
          />
          <ReviewSheet
            open={unsavedReviewOpen && unsavedCount > 0}
            pending={unsavedPending}
            groups={unsavedEnvironments.map((environment) => ({
              label: environmentLabel(environment),
              icon: <Icon name="layers" />,
              changes: unsavedPending.filter(
                (_, index) => unsavedChanges[index].environment === environment
              )
            }))}
            onOpenChange={setUnsavedReviewOpen}
            onDiscard={(change) => discardUnsaved(change.id)}
            onCommit={(message) => {
              setUnsavedReviewOpen(false);
              startSave(message);
            }}
          />
          <AlertDialog open={discardingUnsaved} onOpenChange={setDiscardingUnsaved}>
            <AlertDialogContent tone="danger">
              <AlertDialogHeader>
                <AlertDialogTitle>Discard unsaved changes</AlertDialogTitle>
                <AlertDialogDescription>
                  {unsavedChanges.length === 1
                    ? `Discards the unsaved change ${unsavedWhere}. It can't be recovered.`
                    : `Discards all ${unsavedChanges.length} unsaved changes ${unsavedWhere}. They can't be recovered.`}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Keep editing</AlertDialogCancel>
                <AlertDialogAction variant="destructive" onClick={discardAllEdits}>
                  Discard
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
          <AlertDialog open={discardingPending} onOpenChange={setDiscardingPending}>
            <AlertDialogContent tone="danger">
              <AlertDialogHeader>
                <AlertDialogTitle>Discard drafted changes</AlertDialogTitle>
                <AlertDialogDescription>
                  {pendingHere.length === 1
                    ? "Discards the drafted change in this folder. It isn't committed, so it can't be recovered."
                    : `Discards all ${pendingHere.length} drafted changes in this folder. They aren't committed, so they can't be recovered.`}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Keep editing</AlertDialogCancel>
                <AlertDialogAction
                  variant="destructive"
                  onClick={() => discardPending(pendingHere, "bulk")}
                >
                  Discard
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
          <AlertDialog
            open={Boolean(deletingEnvironment)}
            onOpenChange={(open) => {
              if (!open) setDeletingEnvironment(undefined);
            }}
          >
            <AlertDialogContent tone="danger" confirmText="delete">
              <AlertDialogHeader>
                <AlertDialogTitle>{`Delete ${deletingEnvironment?.label ?? "environment"}?`}</AlertDialogTitle>
                <AlertDialogDescription>
                  Permanently deletes the environment and all its secrets.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  variant="destructive"
                  onClick={() =>
                    deletingEnvironment && deleteEnvironment(deletingEnvironment.value)
                  }
                >
                  Delete environment
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
          {flow &&
            (() => {
              const Flow = addFlows[flow.kind];
              return (
                Flow && (
                  <Flow
                    key={flow.session}
                    open={flowOpen}
                    onOpenChange={(open) => {
                      if (!open) {
                        const session = formSession.current;
                        queueMicrotask(() => session?.cancel());
                      }
                      setFlowOpen(open);
                    }}
                    scope={{
                      project,
                      path,
                      environments: projectEnvironments,
                      visibleEnvironments
                    }}
                    resources={resources}
                    initial={flow.initial}
                    onCreate={async (created, feedback) => {
                      const { location } = router.state;
                      const finish = formSession.current?.submit({
                        countBucket: countBucket(
                          created.filter((resource) => resource.kind === flow.kind).length
                        )
                      });
                      let saved = false;
                      let approvalOnly = false;
                      try {
                        saved = await insert(created, feedback, undefined, {
                          onApplied: (outcome) => {
                            ({ approvalOnly } = outcome);
                          }
                        });
                      } finally {
                        finish?.(flowOutcome(saved, approvalOnly));
                      }
                      const folder = created[0];
                      if (
                        saved &&
                        flow.kind === "folder" &&
                        folder?.kind === "folder" &&
                        router.state.location === location
                      ) {
                        await navigate(childPath(folder.path, folder.name));
                      }
                      return saved;
                    }}
                    onUploadSecrets={() => setImportRequest({ step: "upload" })}
                    onError={(feedback) => toast({ tone: "bad", ...feedback })}
                    onNotice={(feedback) => toast({ tone: "neutral", ...feedback })}
                  />
                )
              );
            })()}
          {proxyMovedOpen && (
            <AgentProxyMovedDialog
              orgId={orgId}
              projectId={projectId}
              onOpenChange={setProxyMovedOpen}
            />
          )}
          <ShareSecretSheet
            open={sharing !== undefined}
            value={sharing ?? ""}
            onOpenChange={(open) => {
              if (!open) setSharing(undefined);
            }}
          />
          {breadth.fetchers}
          <DiscardChangesAlertDialog
            open={leaveBlocker.status === "blocked"}
            onOpenChange={(next) => {
              if (next) return;
              setStoredEnvironmentIds(environmentIds);
              leaveBlocker.reset?.();
            }}
            onDiscard={() => {
              openEdits.forEach((edit) => edit.discard?.());
              leaveBlocker.proceed?.();
            }}
            description={`You have changes that aren't saved yet. Leaving this ${staysOnPage ? "view" : "page"} will discard them.`}
          />
          <SecretsActivationNudge
            projectId={projectId}
            open={activationNudge.open}
            onOpenChange={activationNudge.setOpen}
            lifted={
              selected.length > 0 || (pendingHere.length > 0 && !reviewOpen) || unsavedCount > 0
            }
          />
        </div>
      </ReferenceSourceProvider>
    </BreadthContext>
  );
};

export const OverviewPage = () => (
  <>
    <PageTitle title="Secrets" />
    <OverviewPageContent />
  </>
);
