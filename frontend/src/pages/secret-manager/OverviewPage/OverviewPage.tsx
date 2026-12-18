import {
  SetStateAction,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from "react";
import { useTranslation } from "react-i18next";
import { subject } from "@casl/ability";
import { DragDropProvider, DragEndEvent, DragOverlay } from "@dnd-kit/react";
import { isSortable } from "@dnd-kit/react/sortable";
import { arrayMove } from "@dnd-kit/sortable";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useRouter, useSearch } from "@tanstack/react-router";
import { AxiosError } from "axios";
import { jwtDecode } from "jwt-decode";
import {
  ArrowDownZAIcon,
  ArrowUpAZIcon,
  ArrowUpDownIcon,
  CalendarArrowDownIcon,
  CalendarArrowUpIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
  ClockArrowDownIcon,
  ClockArrowUpIcon,
  CopyIcon,
  DownloadIcon,
  EyeIcon,
  EyeOffIcon,
  FileTextIcon,
  GitCommitIcon,
  InfoIcon,
  LockIcon,
  TrashIcon,
  UsersIcon
} from "lucide-react";
import picomatch from "picomatch";
import { twMerge } from "tailwind-merge";

import {
  CreateHoneyTokenModal,
  DeleteHoneyTokenModal,
  EditHoneyTokenModal,
  HoneyTokenDetailsDrawer,
  RevokeHoneyTokenModal
} from "@app/components/honey-tokens";
import {
  DynamicSecretsUpgradeIntent,
  EnterpriseSecretSyncsUpgradeIntent,
  EnvironmentLimitUpgradeIntent,
  FolderAccessControlsUpgradeIntent,
  hasEnvironmentCapacity,
  HoneyTokensUpgradeIntent,
  PointInTimeRecoveryUpgradeIntent,
  SecretAccessInsightsUpgradeIntent,
  SecretImportReplicationUpgradeIntent,
  SecretRotationsUpgradeIntent,
  UpgradeIntent,
  useUpgradeGate
} from "@app/components/license/UpgradeGate";
import { copyToClipboardOrNotify, createNotification } from "@app/components/notifications";
import { PageTitle } from "@app/components/PageTitle";
import { ProjectPermissionCan } from "@app/components/permissions";
import { useProjectTemplateLink } from "@app/components/projects/ManagedByTemplate";
import {
  AgentProxyMovedModal,
  DeleteProxiedServiceModal,
  EditProxiedServiceModal
} from "@app/components/proxied-services";
import { CreateSecretRotationV2Modal } from "@app/components/secret-rotations-v2";
import { DeleteSecretRotationV2Modal } from "@app/components/secret-rotations-v2/DeleteSecretRotationV2Modal";
import { EditSecretRotationV2Modal } from "@app/components/secret-rotations-v2/EditSecretRotationV2Modal";
import { ReconcileLocalAccountRotationModal } from "@app/components/secret-rotations-v2/ReconcileLocalAccountRotationModal";
import { RotateSecretRotationV2Modal } from "@app/components/secret-rotations-v2/RotateSecretRotationV2Modal";
import { ViewSecretRotationV2GeneratedCredentialsModal } from "@app/components/secret-rotations-v2/ViewSecretRotationV2GeneratedCredentials";
import { CreateSecretSyncModal } from "@app/components/secret-syncs";
import { CommitHistorySheet } from "@app/components/secrets/CommitHistorySheet";
import { OverviewFileDrop } from "@app/components/secrets/OverviewFileDrop";
import {
  Alert,
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogConfirmationField,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  Checkbox,
  ConfirmationAlertDialog,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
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
  DropdownMenuTrigger,
  PageHeader,
  Pagination,
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import { apiRequest } from "@app/config/request";
import { ROUTE_PATHS } from "@app/const/routes";
import { HIDDEN_SECRET_VALUE, HIDDEN_SECRET_VALUE_API_MASK } from "@app/const/secrets";
import {
  ProjectPermissionActions,
  ProjectPermissionDynamicSecretActions,
  ProjectPermissionSecretFolderActions,
  ProjectPermissionSub,
  useProject,
  useProjectPermission,
  useServerConfig,
  useSubscription,
  useUser
} from "@app/context";
import {
  ProjectPermissionCommitsActions,
  ProjectPermissionHoneyTokenActions,
  ProjectPermissionSecretActions,
  ProjectPermissionSecretRotationActions,
  ProjectPermissionSecretSyncActions
} from "@app/context/ProjectPermissionContext/types";
import { downloadSecretEnvFile } from "@app/helpers/download";
import { SECRET_ROTATION_MAP } from "@app/helpers/secretRotationsV2";
import {
  getUserTablePreference,
  PreferenceKey,
  setUserTablePreference
} from "@app/helpers/userTablePreferences";
import {
  useCanUseProjectAppConnectionImport,
  useDelayedLoading,
  useLocalStorageState,
  usePagination,
  usePopUp,
  useResetPageHelper,
  useSecretsActivationNudge,
  useToggle
} from "@app/hooks";
import {
  projectKeys,
  useCreateFolder,
  useCreateSecretV3,
  useDeleteDynamicSecret,
  useDeleteFolder,
  useDeleteSecretImport,
  useDeleteSecretV3,
  useDeleteWsEnvironment,
  useGetImportedSecretsAllEnvs,
  useGetOrCreateFolder,
  useGetSecretApprovalPolicyOfABoard,
  useGetWsTags,
  useUpdateFolder,
  useUpdateSecretImport,
  useUpdateSecretV3
} from "@app/hooks/api";
import { useListAvailableAppConnections } from "@app/hooks/api/appConnections";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import {
  dashboardKeys,
  fetchDashboardProjectSecretsByKeys,
  useGetProjectSecretsOverview
} from "@app/hooks/api/dashboard/queries";
import { DashboardSecretsOrderBy, ProjectSecretsImportedBy } from "@app/hooks/api/dashboard/types";
import { TDynamicSecret } from "@app/hooks/api/dynamicSecret/types";
import { useGetFolderCommitsCount } from "@app/hooks/api/folderCommits";
import { OrderByDirection } from "@app/hooks/api/generic/types";
import { TDashboardHoneyToken } from "@app/hooks/api/honeyTokens/types";
import { useImportDopplerSecrets, useImportVaultSecrets } from "@app/hooks/api/migration";
import { ExternalMigrationImportStatus } from "@app/hooks/api/migration/types";
import { ProjectType, ProjectVersion } from "@app/hooks/api/projects/types";
import { TDashboardProxiedService } from "@app/hooks/api/proxiedServices/types";
import { getAuthToken } from "@app/hooks/api/reactQuery";
import {
  useGetSecretApprovalRequestCount,
  useGetSecretApprovalRequests
} from "@app/hooks/api/secretApprovalRequest";
import { useUpdateFolderBatch } from "@app/hooks/api/secretFolders/queries";
import { PendingAction, TUpdateFolderBatchDTO } from "@app/hooks/api/secretFolders/types";
import { TSecretImport } from "@app/hooks/api/secretImports/types";
import {
  SecretRotation as SecretRotationV2,
  TSecretRotationV2
} from "@app/hooks/api/secretRotationsV2";
import { useCheckSecretRotationV2Credentials } from "@app/hooks/api/secretRotationsV2/mutations";
import { showSecretWriteErrors } from "@app/hooks/api/secrets/errors";
import { useCreateCommit, useCreateCommits } from "@app/hooks/api/secrets/mutations";
import { fetchProjectSecrets, mergePersonalSecrets } from "@app/hooks/api/secrets/queries";
import {
  ApiErrorTypes,
  ProjectEnv,
  SecretType,
  SecretV3Raw,
  SecretV3RawSanitized,
  TApiErrors,
  TSecretFolder,
  WsTag
} from "@app/hooks/api/types";
import { useNavigationBlocker } from "@app/hooks/useNavigationBlocker";
import { usePathAccessPolicies } from "@app/hooks/usePathAccessPolicies";
import {
  useDynamicSecretOverview,
  useFolderOverview,
  useHoneyTokenOverview,
  useProxiedServiceOverview,
  useSecretImportOverview,
  useSecretOverview,
  useSecretRotationOverview
} from "@app/hooks/utils";
import { analytics, AnalyticsEvent, FolderAccessSheetSource } from "@app/lib/analytics";
import { OverviewFlowProperties, OverviewScopeProperties } from "@app/lib/analytics/events";
import { AddShareSecretModal } from "@app/pages/organization/SecretSharingPage/components/ShareSecret/AddShareSecretModal";
import { RequestAccessModal } from "@app/pages/secret-manager/SecretApprovalsPage/components/AccessApprovalRequest/components/RequestAccessModal";
import { AddEnvironmentModal } from "@app/pages/secret-manager/SettingsPage/components/EnvironmentSection/AddEnvironmentModal";

import { CreateSecretImportForm } from "../SecretDashboardPage/components/ActionBar/CreateSecretImportForm";
import { DopplerSecretImportModal } from "../SecretDashboardPage/components/ActionBar/DopplerSecretImportModal";
import { FolderForm } from "../SecretDashboardPage/components/ActionBar/FolderForm";
import {
  TVaultSecretImportArgs,
  VaultSecretImportModal
} from "../SecretDashboardPage/components/ActionBar/VaultSecretImportModal";
import { CommitForm } from "../SecretDashboardPage/components/CommitForm";
import { CreateDynamicSecretLease } from "../SecretDashboardPage/components/DynamicSecretListView/CreateDynamicSecretLease";
import { DynamicSecretLease } from "../SecretDashboardPage/components/DynamicSecretListView/DynamicSecretLease";
import {
  PendingChanges,
  PendingFolderUpdate,
  PendingSecretCreate,
  PendingSecretUpdate,
  StoreProvider,
  useBatchMode,
  useBatchModeActions,
  useBatchStoreApi
} from "../SecretDashboardPage/SecretMainPage.store";
import {
  DownloadEnvButton,
  DynamicSecretTableRow,
  EmptyResourceDisplay,
  EnvironmentSelect,
  FolderAccessSheet,
  FolderBreadcrumb,
  FolderTableRow,
  HoneyTokenTableRow,
  ProxiedServiceTableRow,
  QuickAddSecretRow,
  ResourceCount,
  ResourceFilter,
  ResourceSearchInput,
  SecretImportTableRow,
  SecretNoAccessTableRow,
  SecretRotationTableRow,
  SecretSyncStatusBadgeOverview,
  SecretTableRow,
  TableEmptyRow,
  TableFilteredEmptyRow
} from "./components";
import {
  AddResourceButtons,
  AddResourceButtonsProps
} from "./components/AddResourceButtons/AddResourceButtons";
import { type CopySecretsInvocation, CopySecretsSheet } from "./components/CopySecretsSheet";
import { CreateDynamicSecretForm } from "./components/CreateDynamicSecretForm";
import { CreateSecretForm } from "./components/CreateSecretForm";
import { EditDynamicSecretForm } from "./components/EditDynamicSecretForm";
import { EnvironmentPager } from "./components/EnvironmentPager";
import { SecretsActivationNudge } from "./components/InviteMembersNudge/SecretsActivationNudge";
import { ImportSecretsSheet } from "./components/SecretDropzone";
import type { EnvironmentSecretAction } from "./components/SecretTableRow/SecretEditTableRow";
import { SecretV2MigrationSection } from "./components/SecretV2MigrationSection";
import { MoveSecretsModal } from "./components/SelectionPanel/components";
import { SelectionPanel } from "./components/SelectionPanel/SelectionPanel";
import {
  TABLE_BODY_ROW_FILTER_CLASS_NAME,
  TABLE_BODY_ROW_FILTER_DIMMED_CLASS_NAME
} from "./components/tableRowActionStyles";
import {
  getTableRowActivityId,
  type TableRowActivityChangeHandler,
  type TableRowActivityId
} from "./components/tableRowActivity";
import {
  TUnsavedChange,
  UnsavedEditsBar,
  UnsavedEditsScope,
  useUnsavedEdits
} from "./components/UnsavedEditsBar";
import {
  createOverviewTelemetry,
  observeOverviewRequest,
  overviewCountBucket,
  OverviewFlowState,
  overviewResponsePhase,
  withOverviewTelemetry
} from "./OverviewTelemetry";
import {
  getChangeRequestId,
  useNotifyChangeRequestSubmitted
} from "./useNotifyChangeRequestSubmitted";
import { useNotifySecretsCreated } from "./useNotifySecretsCreated";

export enum EntryType {
  FOLDER = "folder",
  SECRET = "secret",
  SECRET_ROTATION = "secretRotation"
}

export enum RowType {
  Folder = "folder",
  DynamicSecret = "dynamic",
  Secret = "secret",
  SecretRotation = "rotation",
  SecretImport = "import",
  HoneyToken = "honeyToken",
  ProxiedService = "proxiedService"
}

type Filter = {
  [key in RowType]: boolean;
};

const DEFAULT_FILTER_STATE = {
  [RowType.Folder]: false,
  [RowType.DynamicSecret]: false,
  [RowType.Secret]: false,
  [RowType.SecretRotation]: false,
  [RowType.SecretImport]: false,
  [RowType.HoneyToken]: false,
  [RowType.ProxiedService]: false
};

// const DEFAULT_COLLAPSED_HEADER_HEIGHT = 120;

const LEGACY_OVERVIEW_BATCH_MODE_KEY = "overview-batch-mode-enabled";
const OVERVIEW_REVEAL_ALL_KEY = "overview-reveal-all-values";
// Keys travel in the query string, so batch them to stay under proxy request-line limits.
const SECRET_VALUE_PREFETCH_BATCH_SIZE = 50;

// Identifies the signed-in session and organization. Refreshing the access token, here or in
// another tab, replaces the token but keeps these claims. Signing in again from the same browser
// reuses the token session, so accessVersion, which logout increments, is what tells them apart.
const getAuthSessionMarker = () => {
  try {
    const { userId, tokenVersionId, accessVersion, organizationId, subOrganizationId } = jwtDecode<{
      userId?: string;
      tokenVersionId?: string;
      accessVersion?: number;
      organizationId?: string;
      subOrganizationId?: string;
    }>(getAuthToken());
    return JSON.stringify([
      userId,
      tokenVersionId,
      accessVersion,
      organizationId,
      subOrganizationId
    ]);
  } catch {
    return null;
  }
};

// Every overview row type is rendered into the same TableBody, so their React keys share one
// namespace. Resource names are arbitrary user input, so a string prefix cannot separate them: a
// proxied service named "foo" and a secret named "ps-foo" both produce "overview-ps-foo". Encoding
// the row type and the name as a JSON array instead is injective, because JSON.stringify escapes
// the separators and quotes it emits, so two rows collide only when their type and name are equal.
const overviewRowKey = (rowType: string, ...parts: (string | number)[]) =>
  JSON.stringify([rowType, ...parts]);

const getSecretSortValue = (orderBy: DashboardSecretsOrderBy, orderDirection: OrderByDirection) =>
  `${orderBy}:${orderDirection}`;

// A commit is saved in one request so it applies all or nothing, and the server caps its creates and
// updates separately, so a save past the cap is refused here with a message instead of a 422
const getCommitLimitError = (
  createCount: number,
  updateCount: number,
  maxSecretsPerBatchRequest?: number | null
) =>
  maxSecretsPerBatchRequest && Math.max(createCount, updateCount) > maxSecretsPerBatchRequest
    ? new Error(
        `A save can create at most ${maxSecretsPerBatchRequest} secrets and update at most ${maxSecretsPerBatchRequest} secrets. Save some of the changes first, then save the rest.`
      )
    : undefined;

const SECRET_SORT_OPTIONS = [
  {
    label: "Name (A to Z)",
    Icon: ArrowUpAZIcon,
    orderBy: DashboardSecretsOrderBy.Name,
    orderDirection: OrderByDirection.ASC
  },
  {
    label: "Name (Z to A)",
    Icon: ArrowDownZAIcon,
    orderBy: DashboardSecretsOrderBy.Name,
    orderDirection: OrderByDirection.DESC
  },
  {
    label: "Last Edited (New)",
    Icon: ClockArrowUpIcon,
    orderBy: DashboardSecretsOrderBy.UpdatedAt,
    orderDirection: OrderByDirection.DESC
  },
  {
    label: "Last Edited (Old)",
    Icon: ClockArrowDownIcon,
    orderBy: DashboardSecretsOrderBy.UpdatedAt,
    orderDirection: OrderByDirection.ASC
  },
  {
    label: "Created (New)",
    Icon: CalendarArrowUpIcon,
    orderBy: DashboardSecretsOrderBy.CreatedAt,
    orderDirection: OrderByDirection.DESC
  },
  {
    label: "Created (Old)",
    Icon: CalendarArrowDownIcon,
    orderBy: DashboardSecretsOrderBy.CreatedAt,
    orderDirection: OrderByDirection.ASC
  }
] as const;

type UpgradeRequest = {
  intent: UpgradeIntent;
};

const OverviewPageContent = () => {
  const { t } = useTranslation();
  const {
    config: { maxSecretsPerBatchRequest }
  } = useServerConfig();

  const router = useRouter();
  const navigate = useNavigate({
    from: ROUTE_PATHS.SecretManager.OverviewPage.path
  });
  const routerSearch = useSearch({
    from: ROUTE_PATHS.SecretManager.OverviewPage.id,
    select: (el) => ({
      secretPath: el.secretPath,
      search: el.search,
      clearSearch: el.clearSearch,
      environments: el.environments,
      dynamicSecretId: el.dynamicSecretId,
      honeyTokenId: el.honeyTokenId,
      tags: el.tags,
      filterBy: el.filterBy
    })
  });

  const orgId = useParams({
    from: ROUTE_PATHS.SecretManager.OverviewPage.id,
    select: (el) => el.orgId
  });
  const { permission } = useProjectPermission();
  const tableRef = useRef<HTMLDivElement>(null);
  const { currentProject, projectId } = useProject();
  const { user } = useUser();
  const { data: approvalCount } = useGetSecretApprovalRequestCount({ projectId });
  const pendingApprovalsCount = approvalCount?.open ?? 0;
  const { data: openApprovalRequests } = useGetSecretApprovalRequests({
    projectId,
    status: "open",
    limit: 100,
    options: { enabled: pendingApprovalsCount > 0 }
  });
  const canApproveAny =
    openApprovalRequests?.approvals?.some((req) =>
      req.policy?.approvers?.some((a) => a.userId === user.id)
    ) ?? false;
  const isProjectV3 = currentProject?.version === ProjectVersion.V3;
  const projectSlug = currentProject?.slug as string;
  const [searchFilter, setSearchFilter] = useState("");
  const [isSearchAllFoldersOpen, setIsSearchAllFoldersOpen] = useState(false);
  const secretPath = (routerSearch?.secretPath as string) || "/";
  const { subscription } = useSubscription();
  const { mutateAsync: importVaultSecrets } = useImportVaultSecrets();
  const { mutateAsync: importDopplerSecrets } = useImportDopplerSecrets();
  const prevPageSize = useRef(0);

  const canReadCommits = permission.can(
    ProjectPermissionCommitsActions.Read,
    ProjectPermissionSub.Commits
  );

  const [isSingleEnvSecretsVisible, setIsSingleEnvSecretsVisible] = useToggle();

  // scott: keeping incase we bring it back
  // const [collapseEnvironments, setCollapseEnvironments] = useToggle(
  //   Boolean(localStorage.getItem("overview-collapse-environments"))
  // );
  // const handleToggleNarrowHeader = () => {
  //   setCollapseEnvironments.toggle();
  //   if (collapseEnvironments) {
  //     localStorage.removeItem("overview-collapse-environments");
  //   } else {
  //     localStorage.setItem("overview-collapse-environments", "true");
  //   }
  // };

  const [filter, setFilter] = useState<Filter>(DEFAULT_FILTER_STATE);
  const [tagFilter, setTagFilter] = useState<Record<string, boolean>>({});

  const [selectedEntries, setSelectedEntries] = useState<{
    // selectedEntries[name/key][envSlug][resource]
    [EntryType.FOLDER]: Record<string, Record<string, TSecretFolder>>;
    [EntryType.SECRET]: Record<string, Record<string, SecretV3RawSanitized>>;
    [EntryType.SECRET_ROTATION]: Record<string, Record<string, TSecretRotationV2>>;
  }>({
    [EntryType.FOLDER]: {},
    [EntryType.SECRET]: {},
    [EntryType.SECRET_ROTATION]: {}
  });
  const lastSelectedEntryRef = useRef<{ type: EntryType; key: string } | null>(null);
  const [copySecretsInvocation, setCopySecretsInvocation] = useState<CopySecretsInvocation | null>(
    null
  );

  const {
    offset,
    limit,
    orderDirection,
    setOrderDirection,
    setPage,
    perPage,
    page,
    setPerPage,
    orderBy,
    setOrderBy
  } = usePagination<DashboardSecretsOrderBy>(DashboardSecretsOrderBy.Name, {
    initPerPage: getUserTablePreference("secretOverviewTable", PreferenceKey.PerPage, 100)
  });
  const [sortEnvironment, setSortEnvironment] = useState<string>();

  const handlePerPageChange = (newPerPage: number) => {
    setPerPage(newPerPage);
    setUserTablePreference("secretOverviewTable", PreferenceKey.PerPage, newPerPage);
  };

  const resetSelectedEntries = useCallback(() => {
    lastSelectedEntryRef.current = null;
    setSelectedEntries({
      [EntryType.FOLDER]: {},
      [EntryType.SECRET]: {},
      [EntryType.SECRET_ROTATION]: {}
    });
  }, []);

  const keepSelectedEntries = useCallback(
    (keep: { type: EntryType.FOLDER | EntryType.SECRET; name: string; environment: string }[]) => {
      lastSelectedEntryRef.current = null;
      setSelectedEntries((currentSelections) => {
        const next: typeof currentSelections = {
          [EntryType.FOLDER]: {},
          [EntryType.SECRET]: {},
          [EntryType.SECRET_ROTATION]: {}
        };
        keep.forEach(({ type, name, environment }) => {
          if (type === EntryType.FOLDER) {
            const folder = currentSelections[EntryType.FOLDER][name]?.[environment];
            if (folder)
              next[EntryType.FOLDER][name] = {
                ...next[EntryType.FOLDER][name],
                [environment]: folder
              };
            return;
          }
          const secret = currentSelections[EntryType.SECRET][name]?.[environment];
          if (secret)
            next[EntryType.SECRET][name] = {
              ...next[EntryType.SECRET][name],
              [environment]: secret
            };
        });
        return next;
      });
    },
    []
  );

  // These are keyed by secret key, which is arbitrary user input, so they must not be plain
  // objects: a secret named "toString"/"constructor"/"__proto__" would otherwise read back a
  // truthy value inherited from Object.prototype and render a row as expanded/revealed before
  // the user asked for it. Set/Map have no such inherited entries.
  const [expandedSecretRows, setExpandedSecretRows] = useState<Set<string>>(() => new Set());
  const [expandedResourceRows, setExpandedResourceRows] = useState<Set<string>>(() => new Set());
  // Maps a revealed secret key to the identity of the secrets that were revealed, so the reveal
  // is dropped when the underlying secrets are swapped out. See secretRowIdentities below.
  const [visibleSecretRows, setVisibleSecretRows] = useState<Map<string, string>>(() => new Map());
  // Bumped when Reveal All is toggled or row state is reset, so a bulk reveal that is still
  // loading its values cannot re-reveal rows that were hidden or navigated away from meanwhile.
  const revealGenerationRef = useRef(0);

  const resetSecretRowStates = useCallback(() => {
    revealGenerationRef.current += 1;
    setExpandedSecretRows(new Set());
    setExpandedResourceRows(new Set());
    setVisibleSecretRows(new Map());
  }, []);

  const handleOpenCopySecrets = useCallback((invocation: CopySecretsInvocation) => {
    setCopySecretsInvocation(invocation);
  }, []);

  const handleCopySecret = useCallback(
    ({
      source,
      environmentSlug
    }: {
      source: {
        id: string;
        name: string;
        path: string;
        isValueHidden: boolean;
      };
      environmentSlug: string;
    }) => {
      handleOpenCopySecrets({
        origin: "row",
        sourceEnvironmentSlug: environmentSlug,
        sourcePath: source.path,
        secrets: [source]
      });
    },
    [handleOpenCopySecrets]
  );

  const handleCopySecretsCompleted = useCallback(() => {
    if (copySecretsInvocation?.origin === "bulk") resetSelectedEntries();
  }, [copySecretsInvocation?.origin, resetSelectedEntries]);

  useEffect(() => {
    const onRouteChangeStart = () => {
      resetSelectedEntries();
      resetSecretRowStates();
    };

    const unsubscribeRouterEvent = router.subscribe("onLoad", onRouteChangeStart);

    return () => {
      unsubscribeRouterEvent();
    };
  }, []);

  const userAvailableEnvs = currentProject?.environments || [];
  const isMoreEnvironmentsAllowed = hasEnvironmentCapacity(
    subscription?.environmentLimit,
    userAvailableEnvs.length
  );
  const [storedEnvIds, setStoredEnvIds] = useLocalStorageState<string[]>(
    `overview-selected-envs-${projectId}`,
    userAvailableEnvs?.[0]?.id ? [userAvailableEnvs[0].id] : [],
    { tabLocal: true }
  );

  // Apply one-shot deep-link inputs to local filters, then strip them from the URL in a SINGLE
  // navigate. These arrive from notifications, legacy dashboard bookmarks (`tags`, `filterBy`),
  // or the secret reference tree (`environments` + `search`). Handling them in one effect/navigate
  // (rather than two racing effects) guarantees every param is cleared after it's applied. That
  // matters most for `environments`: re-selecting the same environment from the reference tree
  // changes the param again and re-fires this effect instead of being a no-op. Runs reactively
  // (not mount-only) because the tree is rendered inside this page, so navigating from a node
  // updates the params without remounting.
  useEffect(() => {
    const { search, clearSearch, tags, filterBy, environments: envSlugs, ...query } = routerSearch;
    const hasEnvLink = Boolean(envSlugs?.length);

    if (!search && !clearSearch && !tags && !filterBy && !hasEnvLink) return;
    // Env link present but envs not loaded yet → wait so we don't strip it before applying.
    if (hasEnvLink && userAvailableEnvs.length === 0) return;

    if (envSlugs && envSlugs.length > 0) {
      const envIds = userAvailableEnvs
        .filter((env) => envSlugs.includes(env.slug))
        .map((env) => env.id);
      if (envIds.length > 0) {
        setStoredEnvIds(envIds.length === userAvailableEnvs.length ? [] : envIds);
      }
    }

    if (search || tags || filterBy) {
      const initialFilter = { ...DEFAULT_FILTER_STATE };
      if (filterBy) {
        filterBy
          .split(",")
          .map((value) => value.trim())
          .filter((value): value is RowType => Object.values(RowType).includes(value as RowType))
          .forEach((rowType) => {
            initialFilter[rowType] = true;
          });
      }

      const initialTagFilter = (tags ?? "")
        .split(",")
        .reduce<Record<string, boolean>>((acc, tag) => {
          const tagSlug = tag.trim();
          if (tagSlug) acc[tagSlug] = true;
          return acc;
        }, {});
      if (Object.keys(initialTagFilter).length > 0) {
        initialFilter[RowType.Secret] = true;
      }

      setFilter(initialFilter);
      setTagFilter(initialTagFilter);

      if (search) {
        setSearchFilter(search as string);
      }
    }

    if (clearSearch) setSearchFilter("");

    navigate({ search: query, replace: true });
  }, [
    routerSearch.search,
    routerSearch.clearSearch,
    routerSearch.tags,
    routerSearch.filterBy,
    routerSearch.environments?.join(","),
    userAvailableEnvs.length
  ]);

  const filteredEnvs = useMemo(() => {
    if (!storedEnvIds.length) return [];
    return userAvailableEnvs.filter((env) => storedEnvIds.includes(env.id));
  }, [storedEnvIds, userAvailableEnvs]);

  const setFilteredEnvs = useCallback(
    (value: SetStateAction<ProjectEnv[]>) => {
      setStoredEnvIds((prev) => {
        const prevEnvs = userAvailableEnvs.filter((env) => prev.includes(env.id));
        const next = typeof value === "function" ? value(prevEnvs) : value;
        return next.map((env) => env.id);
      });
    },
    [setStoredEnvIds, userAvailableEnvs]
  );

  const visibleEnvs = filteredEnvs.length ? filteredEnvs : userAvailableEnvs;
  const singleVisibleEnv = visibleEnvs.length === 1 ? visibleEnvs[0] : null;
  const copySecretsEnvironments = useMemo(
    () =>
      userAvailableEnvs.map(({ id, name, slug }) => ({
        id,
        name,
        slug
      })),
    [userAvailableEnvs]
  );

  const shouldClearSortEnvironment = Boolean(
    sortEnvironment &&
    (visibleEnvs.length === 1 ||
      !visibleEnvs.some((environment) => environment.slug === sortEnvironment))
  );
  const isTimestampSort =
    orderBy === DashboardSecretsOrderBy.CreatedAt || orderBy === DashboardSecretsOrderBy.UpdatedAt;
  const shouldResetTimestampSort =
    isTimestampSort && visibleEnvs.length > 1 && (!sortEnvironment || shouldClearSortEnvironment);

  useEffect(() => {
    if (shouldClearSortEnvironment) {
      setSortEnvironment(undefined);
    }

    if (shouldResetTimestampSort) {
      setOrderBy(DashboardSecretsOrderBy.Name);
      setOrderDirection(OrderByDirection.ASC);
    }

    if (shouldClearSortEnvironment || shouldResetTimestampSort) {
      setPage(1);
    }
  }, [
    shouldClearSortEnvironment,
    shouldResetTimestampSort,
    setOrderBy,
    setOrderDirection,
    setPage
  ]);

  const handleSecretSortChange = useCallback(
    (value: string, environment?: string) => {
      const option = SECRET_SORT_OPTIONS.find(
        ({ orderBy: nextOrderBy, orderDirection: nextOrderDirection }) =>
          getSecretSortValue(nextOrderBy, nextOrderDirection) === value
      );

      if (!option) return;

      setOrderBy(option.orderBy);
      setOrderDirection(option.orderDirection);
      setSortEnvironment(environment);
      setPage(1);
    },
    [setOrderBy, setOrderDirection, setPage]
  );

  const activeSecretSort = SECRET_SORT_OPTIONS.find(
    (option) =>
      getSecretSortValue(option.orderBy, option.orderDirection) ===
      getSecretSortValue(orderBy, orderDirection)
  );
  const ActiveSecretSortIcon = activeSecretSort?.Icon ?? ArrowUpDownIcon;
  const isNameHeaderSortActive =
    !sortEnvironment &&
    !(orderBy === DashboardSecretsOrderBy.Name && orderDirection === OrderByDirection.ASC);
  let activeSecretSortScope = "";
  if (sortEnvironment) {
    activeSecretSortScope = ` in ${
      visibleEnvs.find((environment) => environment.slug === sortEnvironment)?.name ??
      sortEnvironment
    }`;
  }

  const relevantPendingApprovalsCount = useMemo(() => {
    // Reviewers see project-wide pending requests (existing behavior).
    if (canApproveAny) return pendingApprovalsCount;

    // Requesters only see requests at the specific environment + path they're viewing,
    // so only when a single environment is selected.
    if (visibleEnvs.length !== 1) return 0;

    const selectedEnvSlug = visibleEnvs[0].slug;
    return (
      openApprovalRequests?.approvals?.filter(
        (req) =>
          req.policy?.secretPath &&
          req.environment === selectedEnvSlug &&
          picomatch.isMatch(secretPath, req.policy.secretPath, { strictSlashes: false })
      ).length ?? 0
    );
  }, [canApproveAny, pendingApprovalsCount, openApprovalRequests, visibleEnvs, secretPath]);

  const {
    data: { count: singleEnvCommitCount } = {
      count: 0
    },
    isPending: isSingleEnvCommitCountPending,
    isFetching: isSingleEnvCommitCountFetching
  } = useGetFolderCommitsCount({
    directory: secretPath,
    projectId,
    environment: singleVisibleEnv?.slug ?? "",
    isPaused: !singleVisibleEnv || !canReadCommits
  });

  const { data: boardPolicy } = useGetSecretApprovalPolicyOfABoard({
    projectId,
    environment: singleVisibleEnv?.slug ?? "",
    secretPath,
    options: { enabled: Boolean(singleVisibleEnv) }
  });
  const isProtectedBranch = Boolean(boardPolicy);

  const isSingleEnvView = visibleEnvs.length === 1;
  const [activeTableRows, setActiveTableRows] = useState<Set<TableRowActivityId>>(new Set());
  const {
    count: unsavedEditsCount,
    getEdits: getUnsavedEdits,
    isCommitting: isCommittingUnsavedEdits,
    setCommitting: setCommittingUnsavedEdits,
    dropHeldDrafts
  } = useUnsavedEdits();

  useEffect(() => {
    dropHeldDrafts();
  }, [projectId, secretPath, dropHeldDrafts]);
  const isCommittingUnsavedEditsRef = useRef(false);
  const { mutateAsync: createCommits } = useCreateCommits();
  const [layoutContainer, setLayoutContainer] = useState<HTMLElement | null>(null);

  useEffect(() => {
    setLayoutContainer(document.querySelector<HTMLElement>('[data-slot="sidebar-inset"]'));
  }, []);
  const handleTableRowActivityChange = useCallback<TableRowActivityChangeHandler>(
    (rowId, isActive) => {
      setActiveTableRows((current) => {
        if (current.has(rowId) === isActive) return current;

        const next = new Set(current);
        if (isActive) {
          next.add(rowId);
        } else {
          next.delete(rowId);
        }
        return next;
      });
    },
    []
  );
  const singleEnvSlug = isSingleEnvView ? visibleEnvs[0].slug : "";
  const singleEnvName = isSingleEnvView ? visibleEnvs[0].name : "";
  const visibleDynamicSecretEnvs = visibleEnvs.filter((env) =>
    permission.can(
      ProjectPermissionDynamicSecretActions.CreateRootCredential,
      subject(ProjectPermissionSub.DynamicSecrets, {
        environment: env.slug,
        secretPath,
        metadata: ["*"]
      })
    )
  );
  const visibleSecretRotationEnvs = visibleEnvs.filter((env) =>
    permission.can(
      ProjectPermissionSecretRotationActions.Create,
      subject(ProjectPermissionSub.SecretRotation, {
        environment: env.slug,
        secretPath
      })
    )
  );
  const visibleSecretImportEnvs = visibleEnvs.filter((env) =>
    permission.can(
      ProjectPermissionActions.Create,
      subject(ProjectPermissionSub.SecretImports, { environment: env.slug, secretPath })
    )
  );
  const userAvailableDynamicSecretEnvs = userAvailableEnvs.filter((env) =>
    permission.can(
      ProjectPermissionDynamicSecretActions.CreateRootCredential,
      subject(ProjectPermissionSub.DynamicSecrets, {
        environment: env.slug,
        secretPath,
        metadata: ["*"]
      })
    )
  );
  const userAvailableSecretRotationEnvs = userAvailableEnvs.filter((env) =>
    permission.can(
      ProjectPermissionSecretRotationActions.Create,
      subject(ProjectPermissionSub.SecretRotation, { environment: env.slug, secretPath })
    )
  );
  const secretSyncSourceEnv = visibleEnvs.find((env) =>
    permission.can(
      ProjectPermissionSecretSyncActions.Create,
      subject(ProjectPermissionSub.SecretSyncs, { environment: env.slug, secretPath })
    )
  );
  const canCreateSecretSyncs = Boolean(secretSyncSourceEnv);
  const { pathPolicies, hasPathPolicies, policies } = usePathAccessPolicies({
    secretPath,
    environment: singleEnvSlug
  });

  useEffect(() => {
    setIsSingleEnvSecretsVisible.off();
  }, [singleVisibleEnv?.slug]);

  // folder-scoped grants condition every rule on environment + secretPath, and CASL ignores
  // conditions when the check is against a bare subject type, so each gate below must evaluate a
  // concrete entity per environment in view
  const canSecretActionInVisibleEnv = (action: ProjectPermissionSecretActions) =>
    visibleEnvs.some((env) =>
      permission.can(
        action,
        subject(ProjectPermissionSub.Secrets, {
          environment: env.slug,
          secretPath,
          secretName: "*",
          secretTags: ["*"]
        })
      )
    );

  const canFolderActionInVisibleEnv = (action: ProjectPermissionActions) =>
    visibleEnvs.some((env) =>
      permission.can(
        action,
        subject(ProjectPermissionSub.SecretFolders, { environment: env.slug, secretPath })
      )
    );

  const canCreateFoldersAt = useCallback(
    (environment: string, folderPath: string) =>
      permission.can(
        ProjectPermissionActions.Create,
        subject(ProjectPermissionSub.SecretFolders, {
          environment,
          secretPath: folderPath
        })
      ),
    [permission]
  );

  const canReadSecrets =
    canSecretActionInVisibleEnv(ProjectPermissionSecretActions.DescribeSecret) ||
    canSecretActionInVisibleEnv(ProjectPermissionSecretActions.DescribeAndReadValue);

  const canEditSecrets = canSecretActionInVisibleEnv(ProjectPermissionSecretActions.Edit);

  const canDeleteSecrets = canSecretActionInVisibleEnv(ProjectPermissionSecretActions.Delete);

  const canCreateSecrets = canSecretActionInVisibleEnv(ProjectPermissionSecretActions.Create);

  const canCreateSecretsInAllVisibleEnvs = visibleEnvs.every((env) =>
    permission.can(
      ProjectPermissionSecretActions.Create,
      subject(ProjectPermissionSub.Secrets, {
        environment: env.slug,
        secretPath,
        secretName: "*",
        secretTags: ["*"]
      })
    )
  );

  const canCreateFolders = canFolderActionInVisibleEnv(ProjectPermissionActions.Create);

  const canReadFolders = canFolderActionInVisibleEnv(ProjectPermissionActions.Read);

  const canEditFolders = canFolderActionInVisibleEnv(ProjectPermissionActions.Edit);

  const canDeleteFolders = canFolderActionInVisibleEnv(ProjectPermissionActions.Delete);

  const canCreateHoneyTokens = visibleEnvs.some((env) =>
    permission.can(
      ProjectPermissionHoneyTokenActions.Create,
      subject(ProjectPermissionSub.HoneyTokens, { environment: env.slug, secretPath })
    )
  );

  const appConnectionImportEnv =
    visibleEnvs.find((env) =>
      permission.can(
        ProjectPermissionSecretActions.Create,
        subject(ProjectPermissionSub.Secrets, {
          environment: env.slug,
          secretPath,
          secretName: "*",
          secretTags: ["*"]
        })
      )
    ) ?? visibleEnvs[0];

  const canUseAppConnectionImport = useCanUseProjectAppConnectionImport(
    subject(ProjectPermissionSub.Secrets, {
      environment: appConnectionImportEnv?.slug ?? "",
      secretPath,
      secretName: "*",
      secretTags: ["*"]
    })
  );

  const { data: vaultAppConnections = [] } = useListAvailableAppConnections(
    AppConnection.HCVault,
    projectId,
    { enabled: canUseAppConnectionImport }
  );
  const { data: dopplerAppConnections = [] } = useListAvailableAppConnections(
    AppConnection.Doppler,
    projectId,
    { enabled: canUseAppConnectionImport }
  );

  const hasVaultConnection = vaultAppConnections.length > 0;
  const hasDopplerConnection = dopplerAppConnections.length > 0;

  const singleEnvChangesCount = subscription.pitRecovery ? singleEnvCommitCount : 0;
  const isSingleEnvChangesCountLoading = subscription.pitRecovery
    ? isSingleEnvCommitCountPending && isSingleEnvCommitCountFetching
    : false;

  const { secretImports, isImportedSecretPresentInEnv, getImportedSecretByKey } =
    useGetImportedSecretsAllEnvs({
      projectId,
      path: secretPath,
      environments: visibleEnvs.map(({ slug }) => slug)
    });

  const importedSecretsFlat = useMemo(() => {
    if (!visibleEnvs.length) return [];

    return (
      secretImports?.flatMap(({ data }, index) => {
        const sourceEnv = visibleEnvs[index]?.slug;
        if (!sourceEnv) return [];

        return (data ?? []).map((item) => ({
          environment: item.environment,
          secretPath: item.secretPath,
          importId: item.importId,
          sourceEnv,
          secrets: item.secrets
        }));
      }) ?? []
    );
  }, [secretImports, visibleEnvs]);

  const isFilteredByResources = Object.values(filter).some(Boolean);
  const activeTagSlugs = useMemo(
    () =>
      Object.entries(tagFilter)
        .filter(([, enabled]) => enabled)
        .map(([slug]) => slug),
    [tagFilter]
  );

  const overviewQueryParams = {
    projectId,
    environments: visibleEnvs.map((env) => env.slug),
    secretPath,
    orderDirection,
    orderBy,
    sortEnvironment,
    includeFolders: isFilteredByResources ? filter.folder : true,
    includeDynamicSecrets: isFilteredByResources ? filter.dynamic : true,
    includeSecrets: activeTagSlugs.length > 0 || (isFilteredByResources ? filter.secret : true),
    includeImports: isFilteredByResources ? (filter[RowType.SecretImport] ?? true) : true,
    includeSecretRotations: isFilteredByResources ? filter.rotation : true,
    includeHoneyTokens: isFilteredByResources ? (filter[RowType.HoneyToken] ?? true) : true,
    includeProxiedServices: isFilteredByResources ? (filter[RowType.ProxiedService] ?? true) : true,
    search: searchFilter,
    tags: tagFilter,
    limit,
    offset
  };

  const {
    isPending: isOverviewLoading,
    isError: isOverviewError,
    data: overview,
    isPlaceholderData,
    isFetching: isOverviewFetching
  } = useGetProjectSecretsOverview(overviewQueryParams, {
    enabled: isProjectV3 && !shouldClearSortEnvironment && !shouldResetTimestampSort
  });
  const isOverviewPending = isOverviewLoading || isPlaceholderData;
  const showDelayedOverviewSkeleton = useDelayedLoading(isPlaceholderData, {
    resetKey: JSON.stringify(overviewQueryParams)
  });
  const showOverviewSkeleton =
    isOverviewLoading ||
    (isPlaceholderData && !overview?.totalCount) ||
    showDelayedOverviewSkeleton;

  const {
    secrets,
    folders,
    dynamicSecrets,
    secretRotations,
    honeyTokens,
    proxiedServices,
    totalFolderCount,
    totalSecretCount,
    totalDynamicSecretCount,
    totalSecretRotationCount,
    totalProxiedServiceCount,
    totalImportCount,
    totalCount = 0,
    totalUniqueFoldersInPage,
    totalUniqueSecretsInPage,
    totalUniqueSecretImportsInPage,
    totalUniqueDynamicSecretsInPage,
    totalUniqueSecretRotationsInPage,
    totalUniqueHoneyTokensInPage,
    totalUniqueProxiedServicesInPage,
    importedByEnvs,
    usedBySecretSyncs
  } = overview ?? {};

  // Growth nudge: when the user creates a secret, ask the backend whether to surface the
  // "Invite your team" modal. The check runs at most once per session, opens the modal only if
  // the backend says so, and is a no-op on failure.
  const {
    popUp: invitePopUp,
    handlePopUpToggle: handleInvitePopUpToggle,
    checkActivation: checkSecretsActivation
  } = useSecretsActivationNudge();

  const secretImportsShaped = secretImports
    ?.flatMap(({ data }) => data)
    .filter(Boolean)
    .flatMap((item) => item?.secrets || []);

  const handleIsImportedSecretPresentInEnv = (envSlug: string, secretName: string) => {
    if (secrets?.some((s) => s.key === secretName && s.env === envSlug)) {
      return false;
    }
    if (secretImportsShaped.some((s) => s.key === secretName && s.sourceEnv === envSlug)) {
      return true;
    }
    return isImportedSecretPresentInEnv(envSlug, secretName);
  };

  useResetPageHelper({
    totalCount,
    offset,
    setPage
  });

  const { folderNamesAndDescriptions, getFolderByNameAndEnv, isFolderPresentInEnv } =
    useFolderOverview(folders);

  const [folderAccessTarget, setFolderAccessTarget] = useState<{
    folderPath: string;
    environmentSlug: string;
  } | null>(null);
  const [currentFolderAccessSource, setCurrentFolderAccessSource] =
    useState<FolderAccessSheetSource | null>(null);

  const canManageFolderAccessAt = useCallback(
    (environment: string, folderPath: string) =>
      permission.can(
        ProjectPermissionSecretFolderActions.ManageAccess,
        subject(ProjectPermissionSub.SecretFolders, { environment, secretPath: folderPath })
      ),
    [permission]
  );
  // the backend authorizes a grant against the target folder's own path, so a child row is checked
  // at its own path while the toolbar button is checked at the folder the user is currently inside
  const childFolderPath = useCallback(
    (folderName: string) => `${secretPath === "/" ? "" : secretPath}/${folderName}`,
    [secretPath]
  );
  const canManageFolderAccessInRow = useCallback(
    (folderName: string) =>
      isSingleEnvView && canManageFolderAccessAt(singleEnvSlug, childFolderPath(folderName)),
    [isSingleEnvView, singleEnvSlug, canManageFolderAccessAt, childFolderPath]
  );
  const canManageCurrentFolderAccess =
    isSingleEnvView && canManageFolderAccessAt(singleEnvSlug, secretPath);

  const {
    dynamicSecretNames,
    isDynamicSecretPresentInEnv,
    getDynamicSecretByName,
    getDynamicSecretStatusesByName
  } = useDynamicSecretOverview(dynamicSecrets);

  const {
    secretRotationNames,
    isSecretRotationPresentInEnv,
    getSecretRotationByName,
    getSecretRotationStatusesByName
  } = useSecretRotationOverview(secretRotations);

  const { honeyTokenNames, isHoneyTokenPresentInEnv, getHoneyTokenByName } =
    useHoneyTokenOverview(honeyTokens);

  const { proxiedServiceNames, isProxiedServicePresentInEnv, getProxiedServiceByName } =
    useProxiedServiceOverview(proxiedServices);

  const { secretImportNames, isSecretImportInEnv, getSecretImportByEnv, getSecretImportsForEnv } =
    useSecretImportOverview(overview?.imports);

  const { secKeys } = useSecretOverview(secrets || []);

  const getSecretByKey = useCallback(
    (env: string, key: string) => {
      const sec = secrets?.find((s) => s.env === env && s.key === key);
      return sec;
    },
    [secrets]
  );

  // A row aggregates one secret per environment, so there is no single secret id to key reveal
  // state by. Fingerprint the ids behind a row instead, and honour a reveal only while that
  // fingerprint still matches the one captured when the user clicked reveal, so deleting and
  // recreating a secret under the same name falls back to hidden rather than silently showing a
  // different secret's value. Comparing rather than pruning means a fingerprint that is only
  // transiently absent re-matches once the data returns. Changing the visible environments also
  // changes the fingerprint and re-hides the row, which is the cheap direction to fail in.
  const secretRowIdentities = useMemo(() => {
    const idsByKey = new Map<string, string[]>();
    secrets?.forEach((secret) => {
      const ids = idsByKey.get(secret.key);
      const secretIds = secret.idOverride ? [secret.id, secret.idOverride] : [secret.id];
      if (ids) ids.push(...secretIds);
      else idsByKey.set(secret.key, secretIds);
    });

    const identities = new Map<string, string>();
    idsByKey.forEach((ids, key) => identities.set(key, ids.sort().join(",")));
    return identities;
  }, [secrets]);

  // Never returns undefined, so a key with no entry cannot compare equal to a missing reveal.
  const getSecretRowIdentity = useCallback(
    (key: string) => secretRowIdentities.get(key) ?? "",
    [secretRowIdentities]
  );

  const isSecretRowVisible = useCallback(
    (key: string) => visibleSecretRows.get(key) === getSecretRowIdentity(key),
    [visibleSecretRows, getSecretRowIdentity]
  );

  const toggleSecretRowVisible = useCallback(
    (key: string) => {
      const identity = getSecretRowIdentity(key);
      setVisibleSecretRows((prev) => {
        const next = new Map(prev);
        // Compare against the current identity rather than mere presence, so revealing a row whose
        // stale entry is being ignored re-reveals it instead of clearing the stale entry.
        if (next.get(key) === identity) next.delete(key);
        else next.set(key, identity);
        return next;
      });
    },
    [getSecretRowIdentity]
  );

  const { data: tags } = useGetWsTags(
    permission.can(ProjectPermissionActions.Read, ProjectPermissionSub.Tags) ? projectId : ""
  );

  const queryClient = useQueryClient();
  const { mutateAsync: createSecretV3 } = useCreateSecretV3({
    options: { meta: { skipErrorToast: true } }
  });
  const { mutateAsync: updateSecretV3 } = useUpdateSecretV3({
    options: { meta: { skipErrorToast: true } }
  });
  const { mutateAsync: deleteSecretV3 } = useDeleteSecretV3();
  const { mutateAsync: createFolder } = useCreateFolder();
  const { mutateAsync: deleteFolder } = useDeleteFolder();
  const { mutateAsync: getOrCreateFolder } = useGetOrCreateFolder();
  const { mutateAsync: updateFolder } = useUpdateFolder();
  const { mutateAsync: updateFolderBatch } = useUpdateFolderBatch();
  const deleteDynamicSecret = useDeleteDynamicSecret();
  const { mutateAsync: deleteSecretImport } = useDeleteSecretImport();
  const { mutate: updateSecretImport } = useUpdateSecretImport();
  const { mutateAsync: deleteWsEnvironment, isPending: isDeleteEnvironmentPending } =
    useDeleteWsEnvironment();
  const { isEnvironmentManaged, lockMessage } = useProjectTemplateLink();
  const { mutateAsync: checkSecretRotationCredentials } = useCheckSecretRotationV2Credentials();

  useEffect(() => {
    localStorage.removeItem(LEGACY_OVERVIEW_BATCH_MODE_KEY);
  }, []);

  const [isReviewOpen, setIsReviewOpen] = useState(false);
  const { pendingChanges } = useBatchMode();
  const batchStoreApi = useBatchStoreApi();
  const { addPendingChange, loadPendingChanges, setExistingKeys, removePendingChange } =
    useBatchModeActions();
  const { mutateAsync: createCommit } = useCreateCommit({
    options: { meta: { skipErrorToast: true } }
  });

  const telemetryScope = useMemo<OverviewScopeProperties>(() => {
    let environmentMode: OverviewScopeProperties["environmentMode"] = "none";
    if (visibleEnvs.length === 1) environmentMode = "single";
    if (visibleEnvs.length > 1) environmentMode = "multiple";
    return {
      projectId,
      route: "/organizations/$orgId/projects/secret-management/$projectId/overview",
      environmentMode,
      folderScope: secretPath === "/" ? "root" : "nested"
    };
  }, [projectId, visibleEnvs.length, secretPath]);
  const telemetryFlowScope = `${projectId}:${secretPath}:${visibleEnvs.map((env) => env.slug).join(",")}`;
  const telemetryFlows = useMemo<OverviewFlowState>(() => new Map(), [telemetryFlowScope]);
  const overviewTelemetry = useMemo(
    () => createOverviewTelemetry(orgId, telemetryScope, telemetryFlows),
    [orgId, telemetryScope, telemetryFlows]
  );
  const previousTelemetry = useRef<{
    telemetry: typeof overviewTelemetry;
    flows: typeof telemetryFlows;
  }>(undefined);
  useEffect(() => {
    if (previousTelemetry.current && previousTelemetry.current.flows !== telemetryFlows)
      previousTelemetry.current.telemetry.cancelOpenFlows();
    previousTelemetry.current = { telemetry: overviewTelemetry, flows: telemetryFlows };
  }, [overviewTelemetry, telemetryFlows]);

  const [isRevealAll, setIsRevealAll] = useState(
    () => localStorage.getItem(OVERVIEW_REVEAL_ALL_KEY) === "true"
  );

  const toggleSecretRowExpand = useCallback(
    (key: string) => {
      if (isRevealAll && !expandedSecretRows.has(key)) {
        const identity = getSecretRowIdentity(key);
        setVisibleSecretRows((prev) => new Map(prev).set(key, identity));
      }
      setExpandedSecretRows((prev) => {
        const next = new Set(prev);
        if (!next.delete(key)) next.add(key);
        return next;
      });
    },
    [isRevealAll, expandedSecretRows, getSecretRowIdentity]
  );

  // Each visible cell fetches its own value, so revealing a full page at once would send one
  // request per cell and run into the rate limit. Load the values with one secrets-by-keys
  // request per environment instead, and seed the cache the cells read before revealing them.
  const revealSecretRows = async (keys: string[]) => {
    const generation = revealGenerationRef.current;
    // The value cache keys carry no user, so a batch that lands after logout must not write a
    // value that the next person to sign in on this tab would read.
    const authSession = getAuthSessionMarker();
    const startedAt = Date.now();
    const invalidatedAtStart = new Set(
      queryClient
        .getQueryCache()
        .findAll({ queryKey: dashboardKeys.getSecretValuesRoot() })
        .filter((query) => query.state.isInvalidated)
        .map((query) => query.queryHash)
    );
    const visibleAtStart = visibleSecretRows;
    const identities = keys.map((key) => [key, getSecretRowIdentity(key)] as const);

    const keySet = new Set(keys);
    const keysByEnv = new Map<string, string[]>();
    secrets?.forEach((secret) => {
      // secrets-by-keys rejects the whole request if any key lacks read-value permission
      if (!keySet.has(secret.key) || secret.secretValueHidden) return;
      const envKeys = keysByEnv.get(secret.env);
      if (envKeys) envKeys.push(secret.key);
      else keysByEnv.set(secret.env, [secret.key]);
    });

    const batches = [...keysByEnv].flatMap(([environment, envKeys]) =>
      Array.from(
        { length: Math.ceil(envKeys.length / SECRET_VALUE_PREFETCH_BATCH_SIZE) },
        (_, i) => ({
          environment,
          keys: envKeys.slice(
            i * SECRET_VALUE_PREFETCH_BATCH_SIZE,
            (i + 1) * SECRET_VALUE_PREFETCH_BATCH_SIZE
          )
        })
      )
    );

    // A failed batch only loses the head start: its cells fetch their own values once revealed.
    await Promise.allSettled(
      batches.map(async ({ environment, keys: batchKeys }) => {
        const { secrets: fetchedSecrets } = await fetchDashboardProjectSecretsByKeys({
          projectId,
          environment,
          secretPath,
          keys: batchKeys,
          viewSecretValue: true
        });
        if (!authSession || getAuthSessionMarker() !== authSession) return;
        fetchedSecrets.forEach(({ secretKey, secretValue, secretValueHidden, type }) => {
          if (secretValueHidden || secretValue === undefined) return;
          const isOverride = type === SecretType.Personal;
          const valueKey = dashboardKeys.getSecretValue({
            projectId,
            environment,
            secretPath,
            secretKey,
            // shared value cells omit isOverride, so it must be undefined rather than false
            // for the keys to match
            isOverride: isOverride || undefined
          });
          // A save during the bulk read invalidates or rewrites this value, and this response
          // may predate it, so leave the newer cache entry alone.
          const cached = queryClient.getQueryCache().find({ queryKey: valueKey, exact: true });
          if (
            cached &&
            (cached.state.dataUpdatedAt > startedAt ||
              (cached.state.isInvalidated && !invalidatedAtStart.has(cached.queryHash)))
          )
            return;
          queryClient.setQueryData(
            valueKey,
            isOverride ? { valueOverride: secretValue } : { value: secretValue }
          );
        });
      })
    );

    if (generation !== revealGenerationRef.current) return;
    setVisibleSecretRows((prev) => {
      const visible = new Map(prev);
      identities.forEach(([key, identity]) => {
        // Keep the user's choice for a row they revealed or hid while the values were loading.
        if (prev.get(key) === visibleAtStart.get(key)) visible.set(key, identity);
      });
      return visible;
    });
  };

  const toggleRevealAll = () => {
    const next = !isRevealAll;
    overviewTelemetry.interaction({
      action: next ? "reveal" : "hide",
      source: "header",
      resourceType: "secret"
    });
    revealGenerationRef.current += 1;
    if (next) {
      localStorage.setItem(OVERVIEW_REVEAL_ALL_KEY, "true");
      revealSecretRows([...expandedSecretRows]);
    } else {
      localStorage.removeItem(OVERVIEW_REVEAL_ALL_KEY);
      setVisibleSecretRows(new Map());
    }
    setIsRevealAll(next);
  };
  const viewedProjectRef = useRef<string>(undefined);
  const loadedProjectRef = useRef<string>(undefined);
  useEffect(() => {
    if (!isProjectV3 || viewedProjectRef.current === projectId) return;
    viewedProjectRef.current = projectId;
    loadedProjectRef.current = undefined;
    analytics.captureForOrganization(AnalyticsEvent.SecretsOverviewViewed, orgId, telemetryScope);
  }, [isProjectV3, projectId, orgId, telemetryScope]);
  useEffect(() => {
    if (
      !isProjectV3 ||
      !visibleEnvs.length ||
      isOverviewError ||
      isOverviewPending ||
      !overview ||
      loadedProjectRef.current === projectId
    )
      return;
    loadedProjectRef.current = projectId;
    analytics.captureForOrganization(AnalyticsEvent.SecretsOverviewLoaded, orgId, {
      ...telemetryScope,
      resourceCountBucket: overviewCountBucket(totalCount),
      state: totalCount === 0 ? "empty" : "populated"
    });
  }, [
    isProjectV3,
    visibleEnvs.length,
    isOverviewError,
    isOverviewPending,
    overview,
    projectId,
    orgId,
    telemetryScope,
    totalCount
  ]);
  const hasPendingBatchChanges =
    isSingleEnvView && (pendingChanges.secrets.length > 0 || pendingChanges.folders.length > 0);

  const [recentQuickAddKeys, setRecentQuickAddKeys] = useState<string[]>([]);
  const [quickAddAnnotation, setQuickAddAnnotation] = useState<{
    key: string;
    action: EnvironmentSecretAction;
  } | null>(null);
  const clearQuickAddAnnotation = useCallback(() => setQuickAddAnnotation(null), []);
  const pendingSecretRowKeys = useRef(new Map<string, string>());
  const hadPendingBatchChangesRef = useRef(hasPendingBatchChanges);
  const isRecentQuickAddClearPendingRef = useRef(false);
  useEffect(() => {
    if (hadPendingBatchChangesRef.current && !hasPendingBatchChanges)
      isRecentQuickAddClearPendingRef.current = true;
    if (hasPendingBatchChanges) isRecentQuickAddClearPendingRef.current = false;
    hadPendingBatchChangesRef.current = hasPendingBatchChanges;
    if (isRecentQuickAddClearPendingRef.current && activeTableRows.size === 0) {
      isRecentQuickAddClearPendingRef.current = false;
      setRecentQuickAddKeys([]);
    }
  }, [hasPendingBatchChanges, activeTableRows]);
  useEffect(() => {
    setRecentQuickAddKeys([]);
  }, [secretPath, singleVisibleEnv?.slug]);

  useEffect(() => {
    if (hasPendingBatchChanges) {
      resetSelectedEntries();
    }
  }, [hasPendingBatchChanges, resetSelectedEntries]);

  const storedEnvIdsKey = storedEnvIds.join(",");
  const prevStoredEnvIdsKeyRef = useRef(storedEnvIdsKey);
  useEffect(() => {
    if (prevStoredEnvIdsKeyRef.current !== storedEnvIdsKey) {
      prevStoredEnvIdsKeyRef.current = storedEnvIdsKey;
      resetSelectedEntries();
    }
  }, [storedEnvIdsKey, resetSelectedEntries]);

  useNavigationBlocker({
    shouldBlock:
      isSingleEnvView && (pendingChanges.secrets.length > 0 || pendingChanges.folders.length > 0),
    message:
      "You have unsaved changes. If you leave now, your work will be lost. Do you want to continue?",
    context: {
      projectId,
      environment: singleVisibleEnv?.slug ?? "",
      secretPath
    }
  });

  useEffect(() => {
    if (isSingleEnvView && singleVisibleEnv) {
      loadPendingChanges({
        projectId,
        environment: singleVisibleEnv.slug,
        secretPath
      });
    }
  }, [isSingleEnvView, singleVisibleEnv?.slug, secretPath, projectId, loadPendingChanges]);

  useEffect(() => {
    if (isSingleEnvView) {
      setExistingKeys(
        secKeys,
        folderNamesAndDescriptions.map((f) => f.name)
      );
    }
  }, [isSingleEnvView, secKeys, folderNamesAndDescriptions, setExistingKeys]);

  const singleEnvImports = useMemo(
    () => (isSingleEnvView ? getSecretImportsForEnv(singleEnvSlug) : []),
    [isSingleEnvView, singleEnvSlug, getSecretImportsForEnv]
  );
  const [sortableImportItems, setSortableImportItems] = useState<TSecretImport[]>([]);
  // A replication import's secrets are reported under its source's environment and path, so rows need to know
  // which groups belong to one to keep a regular import of the same source from showing them.
  const importedSecretsForRows = useMemo(() => {
    const replicationImportIds = new Set(
      sortableImportItems.filter(({ isReplication }) => isReplication).map(({ id }) => id)
    );
    return importedSecretsFlat.map((group) => ({
      ...group,
      isReplication: Boolean(group.importId && replicationImportIds.has(group.importId))
    }));
  }, [importedSecretsFlat, sortableImportItems]);

  useEffect(() => {
    if (!isOverviewFetching) {
      setSortableImportItems(singleEnvImports);
    }
  }, [isOverviewFetching, singleEnvImports]);

  const [importParsedSecrets, setImportParsedSecrets] = useState<Record<
    string,
    { value: string; comments: string[] }
  > | null>(null);
  const [importSecretsInitialFile, setImportSecretsInitialFile] = useState<File | null>(null);
  const [importSecretsInitialStep, setImportSecretsInitialStep] = useState<"upload" | "paste">(
    "upload"
  );

  const {
    handlePopUpOpen: openPopUp,
    handlePopUpToggle: togglePopUp,
    handlePopUpClose: closePopUp,
    popUp
  } = usePopUp([
    "addSecretsInAllEnvs",
    "addFolder",
    "misc",
    "updateFolder",
    "deleteFolder",
    "moveFolder",
    "addDynamicSecret",
    "addSecretRotation",
    "addHoneyToken",
    "addProxiedService",
    "editProxiedService",
    "deleteProxiedService",
    "editSecretRotation",
    "rotateSecretRotation",
    "viewSecretRotationGeneratedCredentials",
    "deleteSecretRotation",
    "reconcileSecretRotation",
    "importSecrets",
    "editDynamicSecret",
    "dynamicSecretLeases",
    "createDynamicSecretLease",
    "deleteDynamicSecret",
    "snapshots",
    "deleteSecretImport",
    "addSecretImport",
    "addSecretSync",
    "deleteEnv",
    "requestAccess",
    "importFromVault",
    "importFromDoppler",
    "editHoneyToken",
    "revokeHoneyToken",
    "deleteHoneyToken",
    "createEnvironment",
    "createSharedSecret"
  ] as const);
  const popupFlows = useMemo<
    Partial<Record<keyof typeof popUp, Omit<OverviewFlowProperties, "phase">>>
  >(
    () => ({
      addSecretsInAllEnvs: { action: "create", resourceType: "secret", source: "form" },
      addFolder: { action: "create", resourceType: "folder", source: "form" },
      updateFolder: { action: "update", resourceType: "folder", source: "form" },
      deleteFolder: { action: "delete", resourceType: "folder", source: "form" }
    }),
    []
  );
  const popupOwners = useRef<{
    scope: OverviewFlowState;
    current: Partial<Record<keyof typeof popUp, object>>;
  }>({ scope: telemetryFlows, current: {} });
  if (popupOwners.current.scope !== telemetryFlows)
    popupOwners.current = { scope: telemetryFlows, current: {} };
  const popupOwnership = useMemo(
    () => ({ ...popupOwners.current.current }),
    [popUp, telemetryFlows]
  );
  const isPopupCurrent = useCallback(
    (name: keyof typeof popUp) => popupOwners.current.current[name] === popupOwnership[name],
    [popupOwnership]
  );
  const handlePopUpOpen: typeof openPopUp = useCallback(
    (name, data) => {
      popupOwners.current.current[name] = {};
      const flow = popupFlows[name];
      if (flow) overviewTelemetry.flow({ ...flow, phase: "opened" });
      openPopUp(name, data);
    },
    [popupFlows, overviewTelemetry, openPopUp]
  );
  const handlePopUpClose: typeof closePopUp = useCallback(
    (name) => {
      if (!isPopupCurrent(name)) return;
      const flow = popupFlows[name];
      if (flow) overviewTelemetry.flow({ ...flow, phase: "canceled" });
      closePopUp(name);
      delete popupOwners.current.current[name];
    },
    [popupFlows, overviewTelemetry, closePopUp, isPopupCurrent]
  );
  const handlePopUpToggle: typeof togglePopUp = (name, isOpen) => {
    const flow = popupFlows[name];
    const opening = isOpen ?? !popUp[name].isOpen;
    if (!opening) {
      handlePopUpClose(name);
      return;
    }
    if (!popUp[name].isOpen) popupOwners.current.current[name] = {};
    if (flow) overviewTelemetry.flow({ ...flow, phase: opening ? "opened" : "canceled" });
    togglePopUp(name, isOpen);
  };
  const isShareSheetOpenRef = useRef(false);
  useEffect(() => {
    isShareSheetOpenRef.current = popUp.createSharedSecret.isOpen;
  }, [popUp.createSharedSecret.isOpen]);
  const notifySecretsCreated = useNotifySecretsCreated(
    secretPath,
    useCallback(
      (share) => {
        if (isShareSheetOpenRef.current) return false;
        handlePopUpOpen("createSharedSecret", share);
        return true;
      },
      [handlePopUpOpen]
    )
  );
  const notifyChangeRequestSubmitted = useNotifyChangeRequestSubmitted(secretPath);
  const { openUpgradeGate: openSharedUpgradeGate, upgradeGate } = useUpgradeGate();
  const [commitHistoryEnv, setCommitHistoryEnv] = useState<{ slug: string; name: string } | null>(
    null
  );

  const openUpgradeGate = useCallback(
    (request: UpgradeRequest) => {
      openSharedUpgradeGate({ ...request, paywallKey: "secret-manager.overview" });
    },
    [openSharedUpgradeGate]
  );

  const getEnvironmentUpgradeRequest = (): UpgradeRequest => ({
    intent: EnvironmentLimitUpgradeIntent
  });

  const [detailsDrawerHoneyTokenId, setDetailsDrawerHoneyTokenId] = useState<string | null>(null);
  // Auto-open honey token drawer when linked via notification/email
  useEffect(() => {
    if (routerSearch.honeyTokenId) {
      setDetailsDrawerHoneyTokenId(routerSearch.honeyTokenId);
    }
  }, [routerSearch.honeyTokenId]);

  // Auto-open dynamic secret leases modal when linked via notification/email
  useEffect(() => {
    if (routerSearch.dynamicSecretId && dynamicSecrets?.length) {
      const match = dynamicSecrets.find((ds) => ds.id === routerSearch.dynamicSecretId);
      if (match) {
        handlePopUpOpen("dynamicSecretLeases", match);
        navigate({ search: (prev) => ({ ...prev, dynamicSecretId: undefined }), replace: true });
      }
    }
  }, [routerSearch.dynamicSecretId, dynamicSecrets?.map((ds) => ds.id).join(",")]);

  const handleViewCommitHistory = (envSlug: string) => {
    if (!canReadCommits) return;
    overviewTelemetry.interaction({ action: "history", source: "header" });

    const openCommitHistory = () => {
      const env = userAvailableEnvs.find((el) => el.slug === envSlug);
      setCommitHistoryEnv({ slug: envSlug, name: env?.name ?? envSlug });
    };

    if (!subscription?.pitRecovery) {
      openUpgradeGate({
        intent: PointInTimeRecoveryUpgradeIntent
      });
      return;
    }

    openCommitHistory();
  };

  const handleFolderAccessOpen = useCallback(
    (folderName: string) => {
      const openFolderAccess = () => {
        const folder = getFolderByNameAndEnv(folderName, singleEnvSlug);
        if (!folder) return;
        setFolderAccessTarget({
          folderPath: childFolderPath(folderName),
          environmentSlug: singleEnvSlug
        });
        analytics.captureForOrganization(AnalyticsEvent.FolderAccessSheetOpened, orgId, {
          source: "overview_folder_row",
          projectId
        });
      };

      if (!subscription?.secretsFolderRbac) {
        openUpgradeGate({
          intent: FolderAccessControlsUpgradeIntent
        });
        return;
      }

      openFolderAccess();
    },
    [
      getFolderByNameAndEnv,
      singleEnvSlug,
      childFolderPath,
      orgId,
      projectId,
      subscription?.secretsFolderRbac,
      openUpgradeGate
    ]
  );

  // an inherited grant is managed on the folder that set it, so the nested sheet hands off to that one
  const handleManageInheritedAccess = useCallback(
    (inheritedPath: string, source: FolderAccessSheetSource) => {
      setFolderAccessTarget(null);
      setCurrentFolderAccessSource(null);
      navigate({ search: (prev) => ({ ...prev, secretPath: inheritedPath }) }).then(() =>
        setCurrentFolderAccessSource(source)
      );
    },
    [navigate]
  );

  const handleCurrentFolderAccessOpen = useCallback(() => {
    const openCurrentFolderAccess = () => {
      setCurrentFolderAccessSource("overview_breadcrumb");
      analytics.captureForOrganization(AnalyticsEvent.FolderAccessSheetOpened, orgId, {
        source: "overview_breadcrumb",
        projectId
      });
    };

    if (!subscription?.secretsFolderRbac) {
      openUpgradeGate({
        intent: FolderAccessControlsUpgradeIntent
      });
      return;
    }

    openCurrentFolderAccess();
  }, [
    openUpgradeGate,
    orgId,
    projectId,
    secretPath,
    singleEnvSlug,
    subscription?.secretsFolderRbac
  ]);

  const handleAddSecretImport = () => {
    handlePopUpOpen("addSecretImport");
  };

  const handleVaultImport = async ({
    vaultPaths,
    namespace,
    mountPath,
    connectionId,
    keepVaultStructure
  }: TVaultSecretImportArgs) => {
    const { status, importedPaths, approvalRequiredPaths } = await importVaultSecrets({
      projectId,
      environment: singleEnvSlug,
      secretPath,
      vaultNamespace: namespace,
      mountPath,
      vaultSecretPaths: vaultPaths,
      connectionId,
      keepVaultStructure
    });

    if (status === ExternalMigrationImportStatus.ApprovalRequired) {
      const pendingCount = approvalRequiredPaths?.length ?? vaultPaths.length;

      notifyChangeRequestSubmitted(
        [singleEnvSlug],
        pendingCount > 1
          ? `Secret change request created for ${pendingCount} Vault paths. Awaiting approval.`
          : "Secret change request created successfully. Awaiting approval."
      );
    } else {
      const folderCount = importedPaths?.length ?? 0;
      const source =
        vaultPaths.length > 1 ? `${vaultPaths.length} HashiCorp Vault paths` : "HashiCorp Vault";

      createNotification({
        type: "success",
        text:
          folderCount > 1
            ? `Imported secrets from ${source} into ${folderCount} folders`
            : `Imported secrets from ${source}`
      });
    }
  };

  const handleDopplerImport = async (
    dopplerProject: string,
    dopplerEnvironment: string,
    connectionId: string
  ) => {
    await importDopplerSecrets({
      connectionId,
      dopplerProject,
      dopplerEnvironment,
      targetProjectId: projectId,
      targetEnvironment: singleEnvSlug,
      targetSecretPath: secretPath
    });

    createNotification({
      type: "success",
      text: "Successfully imported secrets from Doppler"
    });
  };

  const enterFolder = (path: string) => {
    setSearchFilter("");
    return navigate({
      search: (prev) => ({
        ...prev,
        secretPath: `${secretPath === "/" ? "" : secretPath}/${path}`
      })
    }).then(() => {
      setFilter(DEFAULT_FILTER_STATE);
      setSearchFilter("");
    });
  };

  const handleFolderCreate = async (folderName: string, description: string | null) => {
    const flow = {
      action: "create" as const,
      resourceType: "folder" as const,
      source: "form" as const
    };
    const attempt = overviewTelemetry.startFlow(flow);
    const { location } = router.state;
    const promises = visibleEnvs
      .map((env) => {
        const environment = env.slug;
        const isFolderPresent = isFolderPresentInEnv(folderName, environment);
        if (isFolderPresent) {
          return undefined;
        }

        return createFolder({
          name: folderName,
          path: secretPath,
          environment,
          projectId,
          description
        });
      })
      .filter((promise) => promise !== undefined);

    if (promises.length === 0) {
      attempt.flow({ ...flow, phase: "empty", countBucket: "0" });
      handlePopUpClose("addFolder");
      createNotification({
        type: "info",
        text: "Folder already exists in all environments"
      });
      return;
    }

    const results = await Promise.allSettled(promises);
    const isFoldersAdded = results.some((result) => result.status === "fulfilled");
    const responseCount = results.filter((result) => result.status === "fulfilled").length;
    attempt.flow({
      ...flow,
      phase: overviewResponsePhase(responseCount, 0, results.length - responseCount),
      responseCountBucket: overviewCountBucket(responseCount),
      failureCountBucket: overviewCountBucket(results.length - responseCount),
      countBucket: overviewCountBucket(promises.length)
    });

    if (isFoldersAdded) {
      handlePopUpClose("addFolder");
      createNotification({
        type: "success",
        text: "Successfully created folder"
      });
      if (router.state.location === location && responseCount === promises.length) {
        await enterFolder(folderName);
      }
    } else {
      createNotification({
        type: "error",
        text: "Failed to create folder"
      });
    }
  };

  const handleFolderUpdate = async (newFolderName: string, description: string | null) => {
    const flow = {
      action: "update" as const,
      resourceType: "folder" as const,
      source: "form" as const
    };
    const attempt = overviewTelemetry.startFlow(flow);
    if (isSingleEnvView && singleVisibleEnv) {
      const { name: oldFolderName } = popUp.updateFolder.data as TSecretFolder;
      const folder = getFolderByNameAndEnv(oldFolderName, singleVisibleEnv.slug);

      if (!folder) {
        // Folder might be a pending create — find it in pending changes
        const pendingCreate = pendingChanges.folders.find(
          (c) => c.type === PendingAction.Create && c.folderName === oldFolderName
        );
        if (pendingCreate) {
          // Send as an Update so the store merges it into the existing Create
          addPendingChange(
            {
              id: pendingCreate.id,
              resourceType: "folder",
              type: PendingAction.Update,
              originalFolderName: oldFolderName,
              folderName: newFolderName,
              description: description ?? "",
              timestamp: Date.now()
            },
            { projectId, environment: singleVisibleEnv.slug, secretPath }
          );
          attempt.flow({ ...flow, phase: "staged", countBucket: "1" });
          handlePopUpClose("updateFolder");
          return;
        }

        // Folder might be a pending update (already renamed) — find by displayed name
        const pendingUpdate = pendingChanges.folders.find(
          (c) => c.type === PendingAction.Update && c.folderName === oldFolderName
        ) as PendingFolderUpdate | undefined;
        if (pendingUpdate) {
          addPendingChange(
            {
              id: pendingUpdate.id,
              resourceType: "folder",
              type: PendingAction.Update,
              originalFolderName: pendingUpdate.originalFolderName,
              folderName: newFolderName,
              originalDescription: pendingUpdate.originalDescription,
              description: description ?? "",
              timestamp: Date.now()
            },
            { projectId, environment: singleVisibleEnv.slug, secretPath }
          );
          attempt.flow({ ...flow, phase: "staged", countBucket: "1" });
          handlePopUpClose("updateFolder");
          return;
        }

        attempt.flow({ ...flow, phase: "empty", countBucket: "0" });
        handlePopUpClose("updateFolder");
        return;
      }

      try {
        await updateFolder({
          projectId,
          environment: singleVisibleEnv.slug,
          path: secretPath,
          folderId: folder.id,
          name: newFolderName,
          description
        });
        attempt.flow({ ...flow, phase: "response-received", countBucket: "1" });
        createNotification({ type: "success", text: `Folder "${newFolderName}" updated` });
      } catch {
        attempt.flow({ ...flow, phase: "failed", countBucket: "1" });
        createNotification({ type: "error", text: "Failed to update folder" });
      } finally {
        handlePopUpClose("updateFolder");
      }
      return;
    }

    const { name: oldFolderName } = popUp.updateFolder.data as TSecretFolder;

    const updatedFolders: TUpdateFolderBatchDTO["folders"] = [];
    userAvailableEnvs.forEach((env) => {
      if (
        permission.can(
          ProjectPermissionActions.Edit,
          subject(ProjectPermissionSub.SecretFolders, { environment: env.slug, secretPath })
        )
      ) {
        const folder = getFolderByNameAndEnv(oldFolderName, env.slug);
        if (folder) {
          updatedFolders.push({
            environment: env.slug,
            name: newFolderName,
            id: folder.id,
            path: secretPath,
            description
          });
        }
      }
    });

    if (updatedFolders.length === 0) {
      attempt.flow({ ...flow, phase: "empty", countBucket: "0" });
      createNotification({
        type: "info",
        text: "You don't have access to rename selected folder"
      });

      handlePopUpClose("updateFolder");
      return;
    }

    try {
      await updateFolderBatch({
        folders: updatedFolders,
        projectId
      });
      attempt.flow({
        ...flow,
        phase: "response-received",
        countBucket: overviewCountBucket(updatedFolders.length)
      });
      createNotification({
        type: "success",
        text: "Successfully renamed folder across environments"
      });
    } catch {
      attempt.flow({
        ...flow,
        phase: "failed",
        countBucket: overviewCountBucket(updatedFolders.length)
      });
      createNotification({
        type: "error",
        text: "Failed to rename folder across environments"
      });
    } finally {
      handlePopUpClose("updateFolder");
    }
  };

  const handleFolderDelete = async () => {
    const folderName = (popUp.deleteFolder?.data as { name: string })?.name;
    if (!folderName) return;
    const flow = {
      action: "delete" as const,
      resourceType: "folder" as const,
      source: "form" as const
    };
    const attempt = overviewTelemetry.startFlow(flow);

    if (isSingleEnvView && singleVisibleEnv) {
      const folder = getFolderByNameAndEnv(folderName, singleVisibleEnv.slug);

      if (!folder) {
        // Folder might be a pending create — just remove it
        const pendingCreate = pendingChanges.folders.find(
          (c) => c.type === PendingAction.Create && c.folderName === folderName
        );
        if (pendingCreate) {
          removePendingChange(pendingCreate.id, "folder", {
            projectId,
            environment: singleVisibleEnv.slug,
            secretPath
          });
        }
        attempt.flow({
          ...flow,
          phase: pendingCreate ? "discarded" : "empty",
          countBucket: pendingCreate ? "1" : "0",
          provenance: "pending"
        });
        handlePopUpClose("deleteFolder");
        return;
      }

      try {
        await deleteFolder({
          projectId,
          environment: singleVisibleEnv.slug,
          path: secretPath,
          folderId: folder.id
        });
        const pendingFolderChange = pendingChanges.folders.find((c) => c.id === folder.id);
        if (pendingFolderChange)
          removePendingChange(pendingFolderChange.id, "folder", {
            projectId,
            environment: singleVisibleEnv.slug,
            secretPath
          });
        attempt.flow({ ...flow, phase: "response-received", countBucket: "1" });
        createNotification({ type: "success", text: `Folder "${folderName}" deleted` });
      } catch {
        attempt.flow({ ...flow, phase: "failed", countBucket: "1" });
        createNotification({ type: "error", text: "Failed to delete folder" });
      } finally {
        handlePopUpClose("deleteFolder");
      }
      return;
    }

    const promises = userAvailableEnvs
      .filter((env) =>
        permission.can(
          ProjectPermissionActions.Delete,
          subject(ProjectPermissionSub.SecretFolders, {
            environment: env.slug,
            secretPath
          })
        )
      )
      .map((env) => {
        const folder = getFolderByNameAndEnv(folderName, env.slug);
        if (!folder) return undefined;

        return deleteFolder({
          folderId: folder.id,
          path: secretPath,
          environment: env.slug,
          projectId
        });
      })
      .filter(Boolean);

    if (promises.length === 0) {
      attempt.flow({ ...flow, phase: "empty", countBucket: "0" });
      createNotification({
        type: "info",
        text: "You don't have access to delete this folder in any environment"
      });
      handlePopUpClose("deleteFolder");
      return;
    }

    Promise.allSettled(promises).then((results) => {
      const responseCount = results.filter((result) => result.status === "fulfilled").length;
      attempt.flow({
        ...flow,
        phase: overviewResponsePhase(responseCount, 0, results.length - responseCount),
        countBucket: overviewCountBucket(promises.length),
        responseCountBucket: overviewCountBucket(responseCount),
        failureCountBucket: overviewCountBucket(results.length - responseCount)
      });
    });
    try {
      await Promise.all(promises);
      createNotification({
        type: "success",
        text: "Successfully deleted folder"
      });
    } catch {
      createNotification({
        type: "error",
        text: "Failed to delete folder"
      });
    } finally {
      handlePopUpClose("deleteFolder");
    }
  };

  const handleDynamicSecretDelete = async () => {
    const { name, environment, isForced } = popUp.deleteDynamicSecret.data as TDynamicSecret & {
      environment: string;
      isForced?: boolean;
    };
    await deleteDynamicSecret.mutateAsync({
      environmentSlug: environment,
      projectSlug,
      path: secretPath,
      name,
      isForced
    });
    handlePopUpClose("deleteDynamicSecret");
    createNotification({
      type: "success",
      text: "Dynamic secret deleted"
    });
  };

  const handleSecretImportDelete = async () => {
    const secretImportData = popUp.deleteSecretImport?.data as TSecretImport;
    if (!secretImportData || !secretImportData.environment) return;

    try {
      await deleteSecretImport({
        projectId,
        environment: secretImportData.environment,
        path: secretPath,
        id: secretImportData.id
      });
      handlePopUpClose("deleteSecretImport");
      createNotification({
        type: "success",
        text: "Successfully removed secret link"
      });
    } catch {
      createNotification({
        type: "error",
        text: "Failed to remove secret link"
      });
    }
  };

  const handleDeleteEnvironment = async () => {
    const { id } = popUp.deleteEnv.data as { id: string };
    if (!id) return;

    await deleteWsEnvironment({ projectId: currentProject.id, id });
    createNotification({ text: "Successfully removed environment", type: "success" });
    handlePopUpClose("deleteEnv");
  };

  const handleSecretImportReorder: DragEndEvent = (event) => {
    if (event.canceled) return;
    const { source } = event.operation;
    if (!source || !isSortable(source)) return;

    const oldIndex = source.sortable.initialIndex;
    const newIndex = source.sortable.index;
    if (oldIndex === newIndex) return;

    // sortableImportItems excludes reserved imports, so UI indices don't map 1:1
    // to DB positions when replications are present. Use the DB position of the
    // item currently at the target slot.
    const targetPosition = Number(sortableImportItems[newIndex].position);

    const newImportOrder = arrayMove(sortableImportItems, oldIndex, newIndex);
    setSortableImportItems(newImportOrder);
    updateSecretImport({
      projectId,
      environment: singleEnvSlug,
      path: secretPath,
      id: source.id as string,
      import: {
        position: targetPosition
      }
    });
  };

  const ensureSecretFolder = async (env: string) => {
    if (secretPath === "/") return;
    const pathSegment = secretPath.split("/").filter(Boolean);
    const parentPath = `/${pathSegment.slice(0, -1).join("/")}`;
    const folderName = pathSegment.at(-1);
    const canCreateFolder = permission.can(
      ProjectPermissionActions.Create,
      subject(ProjectPermissionSub.SecretFolders, {
        environment: env,
        secretPath: parentPath
      })
    );
    if (folderName && parentPath && canCreateFolder) {
      await getOrCreateFolder({
        projectId,
        path: parentPath,
        environment: env,
        name: folderName
      });
    }
  };

  const createSecretInEnvironment = async (
    env: string,
    key: string,
    value: string,
    type: SecretType,
    comment: string,
    source: "row" | "quick-add"
  ) => {
    await ensureSecretFolder(env);
    return observeOverviewRequest(
      overviewTelemetry,
      { action: "create", resourceType: "secret", source, countBucket: "1" },
      () =>
        createSecretV3({
          environment: env,
          projectId,
          secretPath,
          secretKey: key,
          secretValue: value,
          secretComment: comment,
          type
        })
    );
  };

  const handleSecretCreate = async (
    env: string,
    key: string,
    value: string,
    type = SecretType.Shared,
    comment = "",
    source: "row" | "quick-add" = "row",
    isDirectSave = false
  ) => {
    if (isSingleEnvView && type !== SecretType.Personal && !isDirectSave) {
      addPendingChange(
        {
          id: crypto.randomUUID(),
          resourceType: "secret",
          type: PendingAction.Create,
          secretKey: key,
          secretValue: value,
          secretComment: comment,
          timestamp: Date.now()
        },
        { projectId, environment: env, secretPath }
      );
      overviewTelemetry.flow({
        action: "create",
        resourceType: "secret",
        source,
        phase: "staged",
        countBucket: "1"
      });
      return;
    }

    const result = await createSecretInEnvironment(env, key, value, type, comment, source);

    if ("approval" in result) {
      notifyChangeRequestSubmitted([env], "Requested change has been sent for review", [
        getChangeRequestId(result)
      ]);
    } else {
      notifySecretsCreated(1, type === SecretType.Shared ? [{ environment: env, key, value }] : []);

      // The user just created a secret: check whether to surface the activation nudge.
      checkSecretsActivation();
    }
  };

  const handleQuickAddSecretCreate = async (
    environments: string[],
    key: string,
    value: string,
    comment: string,
    isDirectSave: boolean
  ) => {
    if (isSingleEnvView) {
      setRecentQuickAddKeys((prev) => [key, ...prev.filter((recentKey) => recentKey !== key)]);
      if (!isDirectSave)
        return Promise.allSettled([
          handleSecretCreate(
            environments[0],
            key,
            value,
            SecretType.Shared,
            comment,
            "quick-add",
            isDirectSave
          )
        ]);
    }

    const results = await Promise.allSettled(
      environments.map((env) =>
        createSecretInEnvironment(env, key, value, SecretType.Shared, comment, "quick-add")
      )
    );
    const envsWithOutcome = (isApproval: boolean) =>
      environments.filter((_, index) => {
        const result = results[index];
        return result.status === "fulfilled" && "approval" in result.value === isApproval;
      });
    const approvalEnvs = envsWithOutcome(true);
    const createdEnvs = envsWithOutcome(false);

    if (approvalEnvs.length) {
      notifyChangeRequestSubmitted(
        approvalEnvs,
        environments.length === 1
          ? "Requested change has been sent for review"
          : `Change request submitted for ${
              approvalEnvs.length > 1 ? "environments" : "environment"
            }: ${approvalEnvs.join(", ")}`,
        results.map((result) =>
          result.status === "fulfilled" ? getChangeRequestId(result.value) : undefined
        )
      );
    }

    if (createdEnvs.length) {
      notifySecretsCreated(
        1,
        createdEnvs.map((environment) => ({ environment, key, value })),
        createdEnvs.length > 1 ? `Added to ${createdEnvs.length} environments` : undefined
      );
      checkSecretsActivation();
    }

    return results;
  };

  const handleSecretUpdate = async ({
    env,
    key,
    value,
    secretValueHidden,
    type = SecretType.Shared,
    newSecretName,
    secretComment,
    tags: updatedTags,
    secretMetadata: updatedMetadata,
    skipMultilineEncoding: updatedSkipMultilineEncoding,
    originalValue: providedOriginalValue
  }: {
    env: string;
    key: string;
    value: string | undefined;
    secretValueHidden: boolean;
    type?: SecretType;
    secretId?: string;
    newSecretName?: string;
    secretComment?: string;
    tags?: { id: string; slug: string }[];
    secretMetadata?: { key: string; value: string; isEncrypted?: boolean }[];
    skipMultilineEncoding?: boolean | null;
    originalValue?: string;
  }) => {
    if (isSingleEnvView && type !== SecretType.Personal) {
      const existingSecret = getSecretByKey(env, key);

      let batchSecretValue: string | undefined = value;
      if (
        secretValueHidden &&
        (value === HIDDEN_SECRET_VALUE_API_MASK || value === HIDDEN_SECRET_VALUE)
      ) {
        batchSecretValue = undefined;
      }

      if (!existingSecret) {
        // Secret might be a pending create — find it in pending changes
        const pendingCreate = pendingChanges.secrets.find(
          (c): c is PendingSecretCreate => c.type === PendingAction.Create && c.secretKey === key
        );
        if (!pendingCreate) return;

        if (newSecretName && newSecretName !== key) {
          pendingSecretRowKeys.current.delete(
            overviewRowKey("secret", projectId, env, secretPath, key)
          );
          pendingSecretRowKeys.current.set(
            overviewRowKey("secret", projectId, env, secretPath, newSecretName),
            pendingCreate.id
          );
        }
        addPendingChange(
          {
            ...pendingCreate,
            secretKey: newSecretName || pendingCreate.secretKey,
            secretValue: batchSecretValue ?? pendingCreate.secretValue,
            secretComment: secretComment ?? pendingCreate.secretComment,
            skipMultilineEncoding:
              updatedSkipMultilineEncoding !== undefined
                ? (updatedSkipMultilineEncoding ?? false)
                : pendingCreate.skipMultilineEncoding,
            tags: updatedTags ?? pendingCreate.tags,
            secretMetadata: updatedMetadata ?? pendingCreate.secretMetadata,
            timestamp: Date.now()
          },
          { projectId, environment: env, secretPath }
        );
        if (newSecretName && newSecretName !== key)
          setRecentQuickAddKeys((prev) => [
            ...new Set(prev.map((recentKey) => (recentKey === key ? newSecretName : recentKey)))
          ]);
        overviewTelemetry.flow({
          action: "update",
          resourceType: "secret",
          source: "row",
          phase: "staged",
          countBucket: "1"
        });
        return;
      }

      addPendingChange(
        {
          id: existingSecret.id,
          resourceType: "secret",
          type: PendingAction.Update,
          secretKey: key,
          newSecretName,
          originalValue: providedOriginalValue ?? existingSecret.value,
          secretValue: batchSecretValue,
          originalComment: existingSecret.comment,
          secretComment,
          originalSkipMultilineEncoding: existingSecret.skipMultilineEncoding ?? false,
          skipMultilineEncoding:
            updatedSkipMultilineEncoding !== undefined
              ? (updatedSkipMultilineEncoding ?? false)
              : undefined,
          originalTags: existingSecret.tags?.map((tag) => ({ id: tag.id, slug: tag.slug })),
          tags: updatedTags,
          originalSecretMetadata: existingSecret.secretMetadata?.map((m) => ({
            key: m.key,
            value: m.value
          })),
          secretMetadata: updatedMetadata,
          existingSecret,
          timestamp: Date.now()
        },
        { projectId, environment: env, secretPath }
      );
      overviewTelemetry.flow({
        action: "update",
        resourceType: "secret",
        source: "row",
        phase: "staged",
        countBucket: "1"
      });
      return;
    }

    let secretValue: string | undefined = value;

    if (
      secretValueHidden &&
      (value === HIDDEN_SECRET_VALUE_API_MASK || value === HIDDEN_SECRET_VALUE)
    ) {
      secretValue = undefined;
    }

    const result = await observeOverviewRequest(
      overviewTelemetry,
      { action: "update", resourceType: "secret", source: "row", countBucket: "1" },
      () =>
        updateSecretV3({
          environment: env,
          projectId,
          secretPath,
          secretKey: key,
          secretValue,
          type,
          newSecretName,
          secretComment,
          tagIds: updatedTags?.map((tag) => tag.id),
          secretMetadata: updatedMetadata,
          skipMultilineEncoding: updatedSkipMultilineEncoding
        })
    );

    if ("approval" in result) {
      notifyChangeRequestSubmitted([env], "Requested change has been sent for review", [
        getChangeRequestId(result)
      ]);
    } else {
      createNotification({
        type: "success",
        text: "Successfully updated secret"
      });
    }
  };

  const getUnsavedChanges = () => getUnsavedEdits().flatMap((edit) => edit.getChanges());

  const handleCommitUnsavedEdits = async (message: string) => {
    const edits = getUnsavedEdits().map((edit) => ({ edit, changes: edit.getChanges() }));
    const changes = edits.flatMap((edit) => edit.changes);
    if (!changes.length || isCommittingUnsavedEditsRef.current) return false;

    const commitLimitError = [...new Set(changes.map((change) => change.environment))]
      .map((environment) => {
        const envChanges = changes.filter((change) => change.environment === environment);
        return getCommitLimitError(
          envChanges.filter((change) => change.isCreate).length,
          envChanges.filter((change) => !change.isCreate).length,
          maxSecretsPerBatchRequest
        );
      })
      .find(Boolean);
    if (commitLimitError) {
      showSecretWriteErrors([{ error: commitLimitError }]);
      return false;
    }

    isCommittingUnsavedEditsRef.current = true;
    setCommittingUnsavedEdits(true);
    try {
      const createEnvironments = [
        ...new Set(changes.filter((change) => change.isCreate).map((change) => change.environment))
      ];
      const preparedFolders = await Promise.allSettled(createEnvironments.map(ensureSecretFolder));
      const folderFailures = createEnvironments.flatMap((environment, index) => {
        const result = preparedFolders[index];
        return result.status === "rejected"
          ? [{ environment, commit: undefined, error: result.reason as unknown }]
          : [];
      });
      const sendableChanges = changes.filter(
        (change) => !folderFailures.some(({ environment }) => environment === change.environment)
      );
      const updateEnvironments = [
        ...new Set(
          sendableChanges.filter((change) => !change.isCreate).map((change) => change.environment)
        )
      ];
      const fetchedSecrets = await Promise.allSettled(
        updateEnvironments.map((environment) =>
          fetchProjectSecrets({ projectId, environment, secretPath, viewSecretValue: false })
        )
      );
      const currentSecrets = new Map(
        updateEnvironments.flatMap((environment, index) => {
          const result = fetchedSecrets[index];
          return result.status === "fulfilled"
            ? [[environment, result.value.secrets] as const]
            : [];
        })
      );
      const isDeleted = (change: TUnsavedChange) =>
        !change.isCreate &&
        currentSecrets.has(change.environment) &&
        !currentSecrets
          .get(change.environment)
          ?.some(({ secretKey }) => secretKey === change.secretKey);
      const deletedChanges = sendableChanges.filter(isDeleted);
      const savableChanges = sendableChanges.filter((change) => !isDeleted(change));
      if (deletedChanges.length) {
        createNotification({
          type: "warning",
          text: `${deletedChanges.length} change${deletedChanges.length === 1 ? " wasn't" : "s weren't"} saved because the secret wasn't found. Discard ${deletedChanges.length === 1 ? "it" : "them"} if the secret was deleted.`
        });
      }
      const { commits: sentCommits } = savableChanges.length
        ? await createCommits({
            projectId,
            secretPath,
            message,
            secrets: savableChanges.map((change) => {
              if (change.isCreate) return change;
              const current = currentSecrets
                .get(change.environment)
                ?.find(({ secretKey }) => secretKey === change.secretKey);
              return current
                ? {
                    ...change,
                    secretComment: current.secretComment,
                    tagIds: current.tags?.map((tag) => tag.id)
                  }
                : change;
            })
          })
        : { commits: [] };
      const commits = [...sentCommits, ...folderFailures];
      const failedEnvironments = commits
        .filter(({ commit }) => !commit)
        .map(({ environment }) => environment);
      const reviewEnvironments = commits
        .filter(({ commit }) => commit?.approval)
        .map(({ environment }) => environment);
      edits.forEach(({ edit, changes: editChanges }) => {
        const committed = editChanges.filter(
          (change) =>
            !failedEnvironments.includes(change.environment) && !deletedChanges.includes(change)
        );
        if (committed.length) edit.settle(committed, reviewEnvironments);
      });
      showSecretWriteErrors(
        commits.flatMap(({ environment, error }) =>
          error
            ? [
                {
                  error,
                  environmentName: changes.find((change) => change.environment === environment)
                    ?.environmentName
                }
              ]
            : []
        )
      );

      const reviewEnvironmentNames = [
        ...new Set(
          changes
            .filter((change) => reviewEnvironments.includes(change.environment))
            .map((change) => change.environmentName)
        )
      ];
      const committedCount = savableChanges.filter(
        (change) =>
          !reviewEnvironments.includes(change.environment) &&
          !failedEnvironments.includes(change.environment)
      ).length;

      if (committedCount > 0) {
        createNotification({
          type: "success",
          text: `Committed ${committedCount} change${committedCount === 1 ? "" : "s"}`
        });
      }
      if (reviewEnvironmentNames.length > 0) {
        notifyChangeRequestSubmitted(
          reviewEnvironments,
          `Change request opened for ${reviewEnvironmentNames.join(", ")}`,
          commits.map(({ commit }) => commit?.approval?.id)
        );
      }
      return failedEnvironments.length < commits.length;
    } catch (error) {
      showSecretWriteErrors([{ error }]);
      return false;
    } finally {
      isCommittingUnsavedEditsRef.current = false;
      setCommittingUnsavedEdits(false);
    }
  };

  const handleSecretDelete = async (
    env: string,
    key: string,
    secretId?: string,
    type = SecretType.Shared
  ) => {
    if (isSingleEnvView && type !== SecretType.Personal) {
      const existingSecret = getSecretByKey(env, key);

      if (!existingSecret) {
        // Secret might be a pending create — just remove it
        const pendingCreate = pendingChanges.secrets.find(
          (c) => c.type === PendingAction.Create && c.secretKey === key
        );
        if (pendingCreate) {
          removePendingChange(pendingCreate.id, "secret", {
            projectId,
            environment: env,
            secretPath
          });
          overviewTelemetry.flow({
            action: "discard",
            resourceType: "secret",
            source: "row",
            phase: "discarded",
            countBucket: "1",
            provenance: "pending"
          });
        }
        return;
      }
    }

    const result = await observeOverviewRequest(
      overviewTelemetry,
      { action: "delete", resourceType: "secret", source: "row", countBucket: "1" },
      () =>
        deleteSecretV3({
          environment: env,
          projectId,
          secretPath,
          secretKey: key,
          secretId,
          type
        })
    );

    const deletedSecretId =
      isSingleEnvView && type !== SecretType.Personal ? getSecretByKey(env, key)?.id : undefined;
    if (
      deletedSecretId &&
      batchStoreApi.getState().pendingChanges.secrets.some((c) => c.id === deletedSecretId)
    )
      removePendingChange(deletedSecretId, "secret", {
        projectId,
        environment: env,
        secretPath
      });

    if ("approval" in result) {
      notifyChangeRequestSubmitted([env], "Requested change has been sent for review", [
        getChangeRequestId(result)
      ]);
    } else {
      createNotification({
        type: "success",
        text: "Successfully deleted secret"
      });
    }
  };

  // Batch mode: merged data for display
  const { quickAddedSecKeys, sortedSecKeys } = useMemo(() => {
    if (!isSingleEnvView) return { quickAddedSecKeys: [], sortedSecKeys: secKeys };

    // If resource filter is active, secrets are excluded, and no tag filter is active, don't add pending creates
    if (isFilteredByResources && !filter.secret && !activeTagSlugs.length)
      return { quickAddedSecKeys: [], sortedSecKeys: secKeys };

    const recentKeys = new Set(recentQuickAddKeys);
    const searchLower = searchFilter.trim().toLowerCase();
    const matchesSearch = (key: string) => !searchLower || key.toLowerCase().includes(searchLower);
    const pendingCreateKeys = new Set(
      pendingChanges.secrets.flatMap((change) =>
        change.type === PendingAction.Create ? [change.secretKey] : []
      )
    );
    const quickAdded =
      page === 1
        ? recentQuickAddKeys.filter(
            (key) => secKeys.includes(key) || (pendingCreateKeys.has(key) && matchesSearch(key))
          )
        : [];
    const quickAddedSet = new Set(quickAdded);
    const sorted = secKeys.filter((key) => !quickAddedSet.has(key));
    pendingCreateKeys.forEach((key) => {
      if (!recentKeys.has(key) && !sorted.includes(key) && matchesSearch(key)) sorted.unshift(key);
    });
    return { quickAddedSecKeys: quickAdded, sortedSecKeys: sorted };
  }, [
    recentQuickAddKeys,
    secKeys,
    isSingleEnvView,
    pendingChanges.secrets,
    searchFilter,
    isFilteredByResources,
    filter.secret,
    page
  ]);

  const mergedSecKeys = useMemo(
    () => [...quickAddedSecKeys, ...sortedSecKeys],
    [quickAddedSecKeys, sortedSecKeys]
  );

  const quickAddReservedKeys = useMemo(
    () => [
      ...mergedSecKeys,
      ...pendingChanges.secrets.flatMap((change) => {
        if (change.type === PendingAction.Create) return [change.secretKey];
        return change.type === PendingAction.Update && change.newSecretName
          ? [change.newSecretName]
          : [];
      })
    ],
    [mergedSecKeys, pendingChanges.secrets]
  );

  const setResourceRowExpanded = useCallback((rowKey: string, isExpanded: boolean) => {
    setExpandedResourceRows((prev) => {
      if (prev.has(rowKey) === isExpanded) return prev;
      const next = new Set(prev);
      if (isExpanded) next.add(rowKey);
      else next.delete(rowKey);
      return next;
    });
  }, []);

  const expandableResourceRowKeys = useMemo(
    () =>
      isSingleEnvView
        ? []
        : [
            ...secretImportNames.map(({ importEnvSlug, importPath }) =>
              overviewRowKey("import", importEnvSlug, importPath)
            ),
            ...dynamicSecretNames.map((name) => overviewRowKey("dynamic-secret", name)),
            ...secretRotationNames.map((name) => overviewRowKey("secret-rotation", name)),
            ...honeyTokenNames.map((name) => overviewRowKey("honey-token", name)),
            ...proxiedServiceNames.map((name) => overviewRowKey("proxied-service", name))
          ],
    [
      isSingleEnvView,
      secretImportNames,
      dynamicSecretNames,
      secretRotationNames,
      honeyTokenNames,
      proxiedServiceNames
    ]
  );

  const hasExpandableRows = mergedSecKeys.length > 0 || expandableResourceRowKeys.length > 0;
  const areAllRowsExpanded =
    hasExpandableRows &&
    mergedSecKeys.every((key) => expandedSecretRows.has(key)) &&
    expandableResourceRowKeys.every((key) => expandedResourceRows.has(key));

  const toggleExpandAllRows = () => {
    overviewTelemetry.interaction({
      action: areAllRowsExpanded ? "collapse-all" : "expand-all",
      source: "header"
    });
    if (areAllRowsExpanded) {
      setExpandedSecretRows(new Set());
      setExpandedResourceRows(new Set());
      return;
    }
    setExpandedSecretRows((prev) => new Set([...prev, ...mergedSecKeys]));
    setExpandedResourceRows((prev) => new Set([...prev, ...expandableResourceRowKeys]));
    if (isRevealAll) revealSecretRows(mergedSecKeys);
  };

  const getSecretByKeyWithPending = useCallback(
    (env: string, key: string) => {
      if (!isSingleEnvView) return getSecretByKey(env, key);

      // Check for pending create
      const pendingCreate = pendingChanges.secrets.find(
        (c) => c.type === PendingAction.Create && c.secretKey === key
      );
      if (pendingCreate && pendingCreate.type === PendingAction.Create) {
        return {
          id: pendingCreate.id,
          key: pendingCreate.secretKey,
          value: pendingCreate.secretValue,
          comment: pendingCreate.secretComment || "",
          env,
          type: SecretType.Shared,
          tags:
            pendingCreate.tags?.map((tag) => ({ ...tag, createdAt: "", updatedAt: "" }) as WsTag) ??
            [],
          secretMetadata: pendingCreate.secretMetadata ?? [],
          skipMultilineEncoding: pendingCreate.skipMultilineEncoding ?? false,
          version: 0,
          createdAt: "",
          updatedAt: "",
          secretValueHidden: false,
          isPending: true,
          pendingAction: PendingAction.Create
        } as SecretV3RawSanitized;
      }

      const existing = getSecretByKey(env, key);
      if (!existing) return existing;

      // Check for pending update
      const pendingUpdate = pendingChanges.secrets.find(
        (c) => c.type === PendingAction.Update && c.secretKey === key
      );
      if (pendingUpdate && pendingUpdate.type === PendingAction.Update) {
        return {
          ...existing,
          key: pendingUpdate.newSecretName || existing.key,
          value:
            pendingUpdate.secretValue !== undefined ? pendingUpdate.secretValue : existing.value,
          comment:
            pendingUpdate.secretComment !== undefined
              ? pendingUpdate.secretComment
              : existing.comment,
          tags: pendingUpdate.tags !== undefined ? pendingUpdate.tags : existing.tags,
          secretMetadata:
            pendingUpdate.secretMetadata !== undefined
              ? pendingUpdate.secretMetadata
              : existing.secretMetadata,
          skipMultilineEncoding:
            pendingUpdate.skipMultilineEncoding !== undefined
              ? pendingUpdate.skipMultilineEncoding
              : existing.skipMultilineEncoding,
          isPending: true,
          hasPendingValueChange: pendingUpdate.secretValue !== undefined,
          pendingAction: PendingAction.Update
        } as SecretV3RawSanitized;
      }

      // Check for pending delete
      const pendingDelete = pendingChanges.secrets.find(
        (c) => c.type === PendingAction.Delete && c.secretKey === key
      );
      if (pendingDelete) {
        return {
          ...existing,
          isPending: true,
          pendingAction: PendingAction.Delete
        } as SecretV3RawSanitized;
      }

      return existing;
    },
    [getSecretByKey, isSingleEnvView, pendingChanges.secrets]
  );

  const mergedFolderNamesAndDescriptions = useMemo(() => {
    if (!isSingleEnvView)
      return folderNamesAndDescriptions.map((f) => ({ ...f, pendingAction: undefined }));

    const result = folderNamesAndDescriptions.map((f) => ({
      ...f,
      pendingAction: undefined as PendingAction | undefined
    }));

    // If resource filter is active and folders are excluded, skip pending folder creates
    const includePendingFolderCreates = !isFilteredByResources || filter.folder;

    const searchLower = searchFilter.toLowerCase();
    pendingChanges.folders.forEach((change) => {
      if (change.type === PendingAction.Create) {
        if (
          includePendingFolderCreates &&
          (!searchLower || change.folderName.toLowerCase().includes(searchLower))
        ) {
          result.unshift({
            name: change.folderName,
            description: change.description,
            pendingAction: PendingAction.Create
          });
        }
      } else if (change.type === PendingAction.Update) {
        const idx = result.findIndex((f) => f.name === change.originalFolderName);
        if (idx >= 0) {
          result[idx] = {
            ...result[idx],
            name: change.folderName,
            description:
              change.description !== undefined ? change.description : result[idx].description,
            pendingAction: PendingAction.Update
          };
        }
      } else if (change.type === PendingAction.Delete) {
        const idx = result.findIndex((f) => f.name === change.folderName);
        if (idx >= 0) {
          result[idx] = {
            ...result[idx],
            pendingAction: PendingAction.Delete
          };
        }
      }
    });

    return result;
  }, [
    folderNamesAndDescriptions,
    isSingleEnvView,
    pendingChanges.folders,
    searchFilter,
    isFilteredByResources,
    filter.folder
  ]);

  // Batch mode: revert a pending change (e.g. when user reverts value to original)
  const handleBatchRevert = useCallback(
    (env: string, key: string) => {
      if (!isSingleEnvView) return;
      const pendingSecret = batchStoreApi
        .getState()
        .pendingChanges.secrets.find((c) => c.secretKey === key);
      if (pendingSecret) {
        removePendingChange(pendingSecret.id, "secret", {
          projectId,
          environment: env,
          secretPath
        });
      }
    },
    [isSingleEnvView, pendingChanges.secrets, removePendingChange, projectId, secretPath]
  );

  const handleBatchFolderRevert = useCallback(
    (folderName: string) => {
      if (!isSingleEnvView || !singleVisibleEnv) return;
      const pendingFolder = batchStoreApi
        .getState()
        .pendingChanges.folders.find(
          (c) =>
            c.folderName === folderName ||
            (c.type === PendingAction.Update && c.originalFolderName === folderName)
        );
      if (pendingFolder) {
        removePendingChange(pendingFolder.id, "folder", {
          projectId,
          environment: singleVisibleEnv.slug,
          secretPath
        });
      }
    },
    [
      isSingleEnvView,
      singleVisibleEnv,
      pendingChanges.folders,
      removePendingChange,
      projectId,
      secretPath
    ]
  );

  const isSavingPendingRef = useRef(false);
  const [isSavingPending, setIsSavingPending] = useState(false);
  const savePendingChanges = useCallback(
    async (changes: PendingChanges, message: string, source: "bulk" | "row") => {
      if (!singleVisibleEnv) return [];
      if (isSavingPendingRef.current)
        throw new Error(
          "Another save is still in progress. Wait for it to finish, then save again."
        );
      const commitLimitError = getCommitLimitError(
        changes.secrets.filter((change) => change.type === PendingAction.Create).length,
        changes.secrets.filter((change) => change.type === PendingAction.Update).length,
        maxSecretsPerBatchRequest
      );
      if (commitLimitError) throw commitLimitError;
      isSavingPendingRef.current = true;
      setIsSavingPending(true);
      const environment = singleVisibleEnv.slug;
      try {
        const changeCount = changes.secrets.length + changes.folders.length;
        const isSingleChange = changeCount === 1;
        const [secretChange] = changes.secrets;
        const [folderChange] = changes.folders;
        let resourceType: "secret" | "folder" | "mixed" = "mixed";
        if (isSingleChange) resourceType = secretChange ? "secret" : "folder";

        const attempt = overviewTelemetry.startFlow({
          action: "commit",
          resourceType,
          source,
          countBucket: overviewCountBucket(changeCount),
          commitKind: isSingleChange ? "single" : "batch"
        });

        let isApprovalRequested = false;
        let changeRequestId: string | undefined;
        let appliedSecrets: SecretV3Raw[] = [];
        try {
          if (!isSingleChange) {
            const result = await createCommit({
              projectId,
              environment,
              secretPath,
              pendingChanges: changes,
              message
            });
            isApprovalRequested = Boolean(result.approval);
            changeRequestId = result.approval?.id;
            appliedSecrets = [...result.secrets.created, ...result.secrets.updated];
          } else if (secretChange) {
            let result: object;
            if (secretChange.type === PendingAction.Create) {
              result = await createSecretV3({
                projectId,
                environment,
                secretPath,
                type: SecretType.Shared,
                secretKey: secretChange.secretKey,
                secretValue: secretChange.secretValue,
                secretComment: secretChange.secretComment ?? "",
                skipMultilineEncoding: secretChange.skipMultilineEncoding,
                tagIds: secretChange.tags?.map((tag) => tag.id),
                secretMetadata: secretChange.secretMetadata
              });
            } else if (secretChange.type === PendingAction.Update) {
              result = await updateSecretV3({
                projectId,
                environment,
                secretPath,
                type: SecretType.Shared,
                secretKey: secretChange.secretKey,
                newSecretName:
                  secretChange.newSecretName &&
                  secretChange.newSecretName !== secretChange.secretKey
                    ? secretChange.newSecretName
                    : undefined,
                secretValue: secretChange.secretValue,
                secretComment: secretChange.secretComment,
                skipMultilineEncoding: secretChange.skipMultilineEncoding,
                tagIds: secretChange.tags?.map((tag) => tag.id),
                secretMetadata: secretChange.secretMetadata
              });
            } else {
              result = await deleteSecretV3({
                projectId,
                environment,
                secretPath,
                type: SecretType.Shared,
                secretKey: secretChange.secretKey
              });
            }
            isApprovalRequested = "approval" in result;
            changeRequestId = getChangeRequestId(result);
            if (secretChange.type !== PendingAction.Delete && "secret" in result)
              appliedSecrets = [result.secret as SecretV3Raw];
          } else if (folderChange.type === PendingAction.Create) {
            await createFolder({
              projectId,
              environment,
              path: secretPath,
              name: folderChange.folderName,
              description: folderChange.description || undefined
            });
          } else if (folderChange.type === PendingAction.Update) {
            await updateFolder({
              projectId,
              environment,
              path: secretPath,
              folderId: folderChange.id,
              name: folderChange.folderName,
              description: folderChange.description === "" ? null : folderChange.description
            });
          } else {
            await deleteFolder({
              projectId,
              environment,
              path: secretPath,
              folderId: folderChange.id
            });
          }
        } catch (error) {
          attempt.flow({ phase: "failed" });
          throw error;
        }
        attempt.flow({ phase: isApprovalRequested ? "approval-requested" : "response-received" });

        const isUpdateValueOmitted =
          isSingleChange &&
          secretChange?.type === PendingAction.Update &&
          secretChange.secretValue === undefined;
        appliedSecrets.forEach((secret) => {
          if (isUpdateValueOmitted || secret.secretValueHidden || secret.secretValue === undefined)
            return;
          queryClient.setQueryData(
            dashboardKeys.getSecretValue({
              projectId,
              environment,
              secretPath,
              secretKey: secret.secretKey,
              isOverride: false
            }),
            { value: secret.secretValue }
          );
        });

        await queryClient.invalidateQueries({
          queryKey: dashboardKeys.getDashboardSecrets({ projectId, secretPath })
        });

        if (isApprovalRequested) {
          notifyChangeRequestSubmitted(
            [environment],
            isSingleChange
              ? "Requested change has been sent for review"
              : "Requested changes have been sent for review",
            [changeRequestId]
          );
          return [];
        }

        const createdSecrets = changes.secrets.flatMap((change) =>
          change.type === PendingAction.Create
            ? [
                {
                  environment,
                  key: change.secretKey,
                  value: change.secretValue,
                  tags: change.tags?.map((tag) => tag.slug)
                }
              ]
            : []
        );
        if (createdSecrets.length) {
          notifySecretsCreated(
            createdSecrets.length,
            createdSecrets,
            createdSecrets.length === changeCount ? undefined : `${changeCount} changes committed`
          );
        } else if (isSingleChange) {
          const change = secretChange ?? folderChange;
          const pastTense = {
            [PendingAction.Create]: "created",
            [PendingAction.Update]: "updated",
            [PendingAction.Delete]: "deleted"
          }[change.type];
          const label = secretChange
            ? `Secret "${secretChange.type === PendingAction.Update && secretChange.newSecretName ? secretChange.newSecretName : secretChange.secretKey}"`
            : `Folder "${folderChange.folderName}"`;
          createNotification({ type: "success", text: `${label} ${pastTense}` });
        } else {
          createNotification({ type: "success", text: `${changeCount} changes committed` });
        }

        if (changes.secrets.some((secret) => secret.type === PendingAction.Create)) {
          checkSecretsActivation();
        }
        return appliedSecrets;
      } finally {
        isSavingPendingRef.current = false;
        setIsSavingPending(false);
      }
    },
    [
      overviewTelemetry,
      singleVisibleEnv,
      projectId,
      secretPath,
      queryClient,
      createCommit,
      createSecretV3,
      updateSecretV3,
      deleteSecretV3,
      createFolder,
      updateFolder,
      deleteFolder,
      checkSecretsActivation,
      notifySecretsCreated,
      notifyChangeRequestSubmitted,
      maxSecretsPerBatchRequest
    ]
  );

  const handlePendingSecretSave = useCallback(
    async (env: string, key: string, pendingChangeId?: string) => {
      const pendingSecret = batchStoreApi
        .getState()
        .pendingChanges.secrets.find((c) =>
          pendingChangeId ? c.id === pendingChangeId : c.secretKey === key
        );
      if (!pendingSecret) return;
      const appliedSecrets = await savePendingChanges(
        { secrets: [pendingSecret], folders: [] },
        "",
        "row"
      );
      const [createdSecret] = appliedSecrets;
      if (pendingSecret.type === PendingAction.Create && createdSecret) {
        pendingSecretRowKeys.current.forEach((rowId, identity) => {
          if (rowId === pendingSecret.id) pendingSecretRowKeys.current.delete(identity);
        });
        pendingSecretRowKeys.current.set(
          overviewRowKey("secret", projectId, env, secretPath, createdSecret.secretKey),
          pendingSecret.id
        );
      }
      const context = { projectId, environment: env, secretPath };
      const draft = batchStoreApi
        .getState()
        .pendingChanges.secrets.find((change) => change.id === pendingSecret.id);
      if (draft === pendingSecret) {
        removePendingChange(pendingSecret.id, "secret", context);
        return;
      }

      const savedKey =
        pendingSecret.type === PendingAction.Update
          ? appliedSecrets.find((secret) => secret.id === pendingSecret.id)?.secretKey
          : undefined;
      if (
        pendingSecret.type === PendingAction.Update &&
        savedKey &&
        draft?.type === PendingAction.Update
      ) {
        removePendingChange(draft.id, "secret", context);
        addPendingChange(
          {
            ...draft,
            secretKey: savedKey,
            newSecretName: draft.newSecretName !== savedKey ? draft.newSecretName : undefined,
            originalValue: pendingSecret.secretValue ?? draft.originalValue,
            originalComment: pendingSecret.secretComment ?? draft.originalComment,
            originalSkipMultilineEncoding:
              pendingSecret.skipMultilineEncoding ?? draft.originalSkipMultilineEncoding,
            originalTags: pendingSecret.tags ?? draft.originalTags,
            originalSecretMetadata: pendingSecret.secretMetadata ?? draft.originalSecretMetadata,
            timestamp: Date.now()
          },
          context
        );
        return;
      }

      if (
        pendingSecret.type !== PendingAction.Create ||
        draft?.type !== PendingAction.Create ||
        !createdSecret
      )
        return;

      const [existingSecret] = mergePersonalSecrets([createdSecret]);
      const originalSecretMetadata = existingSecret.secretMetadata?.map((m) => ({
        key: m.key,
        value: m.value
      }));
      const serializeMetadata = (
        metadata?: { key: string; value: string; isEncrypted?: boolean }[]
      ) =>
        JSON.stringify(
          metadata?.map((m) => ({
            key: m.key,
            value: m.value,
            isEncrypted: m.isEncrypted ?? false
          })) ?? []
        );
      const isMetadataUnchanged =
        serializeMetadata(draft.secretMetadata) ===
        serializeMetadata(existingSecret.secretMetadata);
      removePendingChange(draft.id, "secret", context);
      addPendingChange(
        {
          id: existingSecret.id,
          resourceType: "secret",
          type: PendingAction.Update,
          secretKey: existingSecret.key,
          newSecretName: draft.secretKey,
          originalValue: existingSecret.value,
          secretValue: draft.secretValue,
          originalComment: existingSecret.comment,
          secretComment: draft.secretComment,
          originalSkipMultilineEncoding: existingSecret.skipMultilineEncoding ?? false,
          skipMultilineEncoding: draft.skipMultilineEncoding ?? false,
          originalTags: existingSecret.tags?.map((tag) => ({ id: tag.id, slug: tag.slug })),
          tags: draft.tags,
          originalSecretMetadata,
          secretMetadata: isMetadataUnchanged ? undefined : draft.secretMetadata,
          existingSecret,
          timestamp: Date.now()
        } satisfies PendingSecretUpdate,
        context
      );
    },
    [
      batchStoreApi,
      savePendingChanges,
      removePendingChange,
      addPendingChange,
      projectId,
      secretPath
    ]
  );

  const handlePendingFolderSave = useCallback(
    async (folderName: string) => {
      if (!singleVisibleEnv) return;
      const pendingFolder = batchStoreApi
        .getState()
        .pendingChanges.folders.find(
          (c) =>
            c.folderName === folderName ||
            (c.type === PendingAction.Update && c.originalFolderName === folderName)
        );
      if (!pendingFolder) return;
      await savePendingChanges({ secrets: [], folders: [pendingFolder] }, "", "row");
      const isDraftUnchanged = batchStoreApi
        .getState()
        .pendingChanges.folders.some((change) => change === pendingFolder);
      if (!isDraftUnchanged) return;
      removePendingChange(pendingFolder.id, "folder", {
        projectId,
        environment: singleVisibleEnv.slug,
        secretPath
      });
    },
    [
      singleVisibleEnv,
      batchStoreApi,
      savePendingChanges,
      removePendingChange,
      projectId,
      secretPath
    ]
  );

  const handleFolderClick = (path: string) => {
    if (isOverviewFetching) return;
    overviewTelemetry.interaction({
      action: "folder-navigation",
      source: "row",
      resourceType: "folder"
    });

    enterFolder(path);
  };

  const handleClearTags = useCallback(() => {
    overviewTelemetry.interaction({ action: "clear-tags", source: "header" });
    setTagFilter({});
  }, [overviewTelemetry]);

  const handleToggleRowType = useCallback(
    (rowType: RowType) => {
      overviewTelemetry.interaction({ action: "resource-filter", source: "header" });
      setFilter((state) => {
        const newValue = !state[rowType];
        if (rowType === RowType.Secret && !newValue) {
          setTagFilter({});
        }
        return {
          ...state,
          [rowType]: newValue
        };
      });
    },
    [overviewTelemetry]
  );

  const handleToggleTag = useCallback(
    (tagSlug: string) => {
      overviewTelemetry.interaction({ action: "tag-filter", source: "header" });
      setTagFilter((state) => {
        const isActivating = !state[tagSlug];
        if (isActivating) {
          setFilter((filterState) => ({ ...filterState, [RowType.Secret]: true }));
        }
        return { ...state, [tagSlug]: isActivating };
      });
    },
    [overviewTelemetry]
  );

  const hasSelectableRows = Boolean(
    secrets?.length || folders?.length || secretRotationNames?.length
  );

  const hasSelectedEntries = Object.values(selectedEntries).some(
    (entries) => Object.keys(entries).length > 0
  );
  const hasSelectedEntriesOnPage =
    mergedFolderNamesAndDescriptions.some(({ name }) => selectedEntries.folder[name]) ||
    secretRotationNames.some((name) => selectedEntries.secretRotation[name]) ||
    mergedSecKeys.some((key) => selectedEntries.secret[key]);

  const allRowsSelectedOnPage = useMemo(() => {
    if (!hasSelectableRows) return { isChecked: false, isIndeterminate: false };

    if (
      (!secrets?.length ||
        secrets?.every((secret) => selectedEntries[EntryType.SECRET][secret.key])) &&
      (!folders?.length ||
        folders?.every((folder) => selectedEntries[EntryType.FOLDER][folder.name])) &&
      (!secretRotationNames?.length ||
        secretRotationNames?.every((name) => selectedEntries[EntryType.SECRET_ROTATION][name]))
    )
      return { isChecked: true, isIndeterminate: false };

    if (
      secrets?.some((secret) => selectedEntries[EntryType.SECRET][secret.key]) ||
      folders?.some((folder) => selectedEntries[EntryType.FOLDER][folder.name]) ||
      secretRotationNames?.some((name) => selectedEntries[EntryType.SECRET_ROTATION][name])
    )
      return { isChecked: true, isIndeterminate: true };

    return { isChecked: false, isIndeterminate: false };
  }, [selectedEntries, secrets, folders, secretRotationNames, hasSelectableRows]);

  const selectableRows = useMemo(
    () => [
      ...quickAddedSecKeys.map((key) => ({ type: EntryType.SECRET, key })),
      ...mergedFolderNamesAndDescriptions.map(({ name: key }) => ({
        type: EntryType.FOLDER,
        key
      })),
      ...secretRotationNames.map((key) => ({ type: EntryType.SECRET_ROTATION, key })),
      ...sortedSecKeys.map((key) => ({ type: EntryType.SECRET, key }))
    ],
    [quickAddedSecKeys, mergedFolderNamesAndDescriptions, secretRotationNames, sortedSecKeys]
  );

  const toggleSelectedEntry = useCallback(
    (type: EntryType, key: string, isShiftKey = false) => {
      overviewTelemetry.interaction({ action: "selection", source: "row" });
      const currentEntry = { type, key };
      const anchor = lastSelectedEntryRef.current;
      const anchorIndex = anchor
        ? selectableRows.findIndex((row) => row.type === anchor.type && row.key === anchor.key)
        : -1;
      const currentIndex = selectableRows.findIndex(
        (row) => row.type === currentEntry.type && row.key === currentEntry.key
      );
      const entriesToSelect =
        isShiftKey && anchorIndex >= 0 && currentIndex >= 0
          ? selectableRows.slice(
              Math.min(anchorIndex, currentIndex),
              Math.max(anchorIndex, currentIndex) + 1
            )
          : [currentEntry];

      setSelectedEntries((currentSelections) => {
        const newChecks = {
          ...currentSelections,
          [EntryType.FOLDER]: { ...currentSelections[EntryType.FOLDER] },
          [EntryType.SECRET]: { ...currentSelections[EntryType.SECRET] },
          [EntryType.SECRET_ROTATION]: { ...currentSelections[EntryType.SECRET_ROTATION] }
        };

        if (!isShiftKey && currentSelections[type][key]) {
          delete newChecks[type][key];
          return newChecks;
        }

        entriesToSelect.forEach((entry) => {
          if (entry.type === EntryType.SECRET) {
            newChecks[EntryType.SECRET][entry.key] = {};
            userAvailableEnvs.forEach((env) => {
              const resource = getSecretByKey(env.slug, entry.key);
              if (resource) newChecks[EntryType.SECRET][entry.key][env.slug] = resource;
            });
          } else if (entry.type === EntryType.FOLDER) {
            newChecks[EntryType.FOLDER][entry.key] = {};
            userAvailableEnvs.forEach((env) => {
              const resource = getFolderByNameAndEnv(entry.key, env.slug);
              if (resource) newChecks[EntryType.FOLDER][entry.key][env.slug] = resource;
            });
          } else {
            newChecks[EntryType.SECRET_ROTATION][entry.key] = {};
            userAvailableEnvs.forEach((env) => {
              const resource = getSecretRotationByName(env.slug, entry.key);
              if (resource) newChecks[EntryType.SECRET_ROTATION][entry.key][env.slug] = resource;
            });
          }
        });

        return newChecks;
      });

      if (!isShiftKey || anchorIndex < 0) lastSelectedEntryRef.current = currentEntry;
    },
    [
      overviewTelemetry,
      selectableRows,
      userAvailableEnvs,
      getFolderByNameAndEnv,
      getSecretByKey,
      getSecretRotationByName
    ]
  );

  // folders move one at a time from the inline row action. build the per-env record (same shape the
  // bulk move uses) for just this folder and open the move modal, which runs the eligibility check.
  const handleMoveFolder = useCallback(
    (folderName: string) => {
      const folderByEnv: Record<string, TSecretFolder> = {};
      userAvailableEnvs.forEach((env) => {
        const folder = getFolderByNameAndEnv(folderName, env.slug);
        if (folder) folderByEnv[env.slug] = folder;
      });

      handlePopUpOpen("moveFolder", { folders: { [folderName]: folderByEnv } });
    },
    [userAvailableEnvs, getFolderByNameAndEnv, handlePopUpOpen]
  );

  const toggleSelectAllRows = () => {
    overviewTelemetry.interaction({
      action: "select-page",
      source: "bulk",
      countBucket: overviewCountBucket(selectableRows.length)
    });
    const newChecks = { ...selectedEntries };

    userAvailableEnvs.forEach((env) => {
      secrets?.forEach((secret) => {
        if (allRowsSelectedOnPage.isChecked) {
          delete newChecks[EntryType.SECRET][secret.key];
        } else {
          if (!newChecks[EntryType.SECRET][secret.key])
            newChecks[EntryType.SECRET][secret.key] = {};

          const resource = getSecretByKey(env.slug, secret.key);

          if (resource) newChecks[EntryType.SECRET][secret.key][env.slug] = resource;
        }
      });

      folders?.forEach((folder) => {
        if (allRowsSelectedOnPage.isChecked) {
          delete newChecks[EntryType.FOLDER][folder.name];
        } else {
          if (!newChecks[EntryType.FOLDER][folder.name])
            newChecks[EntryType.FOLDER][folder.name] = {};

          const resource = getFolderByNameAndEnv(folder.name, env.slug);

          if (resource) newChecks[EntryType.FOLDER][folder.name][env.slug] = resource;
        }
      });

      secretRotationNames?.forEach((rotationName) => {
        if (allRowsSelectedOnPage.isChecked) {
          delete newChecks[EntryType.SECRET_ROTATION][rotationName];
        } else {
          if (!newChecks[EntryType.SECRET_ROTATION][rotationName])
            newChecks[EntryType.SECRET_ROTATION][rotationName] = {};

          const resource = getSecretRotationByName(env.slug, rotationName);

          if (resource) newChecks[EntryType.SECRET_ROTATION][rotationName][env.slug] = resource;
        }
      });
    });

    setSelectedEntries(newChecks);
  };

  const selectedKeysCount = Object.keys(selectedEntries.secret).length;

  const secretsToDeleteKeys = useMemo(() => {
    return Object.values(selectedEntries.secret).flatMap((entries) =>
      Object.values(entries).map((secret) => secret.key)
    );
  }, [selectedEntries]);

  const filterAndMergeEnvironments = (
    envNames: string[],
    envs: { environment: string; importedBy: ProjectSecretsImportedBy[] }[]
  ): ProjectSecretsImportedBy[] => {
    const environments = envs.filter((env) => envNames.includes(env.environment));

    if (environments.length === 0) return [];

    const allImportedBy = environments.flatMap((env) => env.importedBy);
    // Group by (projectId, envSlug) so cross-project items with the same env name stay separate
    const groupedByKey: Record<string, ProjectSecretsImportedBy[]> = {};

    allImportedBy.forEach((item) => {
      const key = `${item.project?.id ?? ""}::${item.environment.slug}`;
      if (!groupedByKey[key]) groupedByKey[key] = [];
      groupedByKey[key].push(item);
    });

    const mergedImportedBy = Object.values(groupedByKey).map((group) => {
      const { environment, project } = group[0];
      const allFolders = group.flatMap((item) => item.folders);

      const foldersByName: Record<string, (typeof allFolders)[number][]> = {};
      allFolders.forEach((folder) => {
        if (!foldersByName[folder.name]) foldersByName[folder.name] = [];
        foldersByName[folder.name].push(folder);
      });

      const mergedFolders = Object.entries(foldersByName).map(([name, foldersData]) => {
        const isImported = foldersData.some((folder) => folder.isImported);
        const allSecrets = foldersData.flatMap((folder) => folder.secrets || []);

        const uniqueSecrets: {
          secretId: string;
          referencedSecretKey: string;
          referencedSecretEnv: string;
        }[] = [];
        const secretIds = new Set<string>();

        allSecrets
          .filter(
            (secret) =>
              !secretsToDeleteKeys ||
              secretsToDeleteKeys.length === 0 ||
              secretsToDeleteKeys.includes(secret.referencedSecretKey)
          )
          .forEach((secret) => {
            if (!secretIds.has(secret.secretId)) {
              secretIds.add(secret.secretId);
              uniqueSecrets.push(secret);
            }
          });

        return {
          name,
          isImported,
          ...(uniqueSecrets.length > 0 ? { secrets: uniqueSecrets } : {})
        };
      });

      return {
        environment,
        ...(project ? { project } : {}),
        folders: mergedFolders.filter(
          (folder) => folder.isImported || (folder.secrets && folder.secrets.length > 0)
        )
      };
    });

    return mergedImportedBy;
  };

  const importedBy = useMemo(() => {
    if (!importedByEnvs) return [];
    if (selectedKeysCount === 0) {
      return filterAndMergeEnvironments(
        visibleEnvs.map(({ slug }) => slug),
        importedByEnvs
      );
    }
    return filterAndMergeEnvironments(
      Object.values(selectedEntries.secret).flatMap((entries) => Object.keys(entries)),
      importedByEnvs
    );
  }, [importedByEnvs, selectedEntries, selectedKeysCount]);

  // scott: keeping incase we add back header adjustments
  // const storedHeight = Number.parseInt(
  //   localStorage.getItem("overview-header-height") ?? DEFAULT_COLLAPSED_HEADER_HEIGHT.toString(),
  //   10
  // );
  // const { headerHeight, handleMouseDown, isResizing } = useResizableHeaderHeight({
  //   initialHeight: Number.isNaN(storedHeight) ? DEFAULT_COLLAPSED_HEADER_HEIGHT : storedHeight,
  //   minHeight: DEFAULT_COLLAPSED_HEADER_HEIGHT,
  //   maxHeight: 288
  // });
  // const debouncedHeaderHeight = useDebounce(headerHeight);
  // useEffect(() => {
  //   localStorage.setItem("overview-header-height", debouncedHeaderHeight.toString());
  // }, [debouncedHeaderHeight]);

  const [storedColumnWidths, setStoredColumnWidths] = useLocalStorageState<
    Record<string, number[]>
  >(`overview-column-widths-${projectId}`, {});
  const columnResize = useRef<{
    index: number;
    startX: number;
    widths: number[];
    next?: number[];
    handle: HTMLElement;
    columnKey: string;
  } | null>(null);
  const columnKey = `${isSingleEnvView ? "single" : "multi"}:${visibleEnvs.map(({ id }) => id).join(":")}`;
  const columnMinWidths = isSingleEnvView ? [280, 368] : Array(visibleEnvs.length + 1).fill(240);
  const minColumnTotal = columnMinWidths.reduce((total, width) => total + width, 0);
  const savedWidths = storedColumnWidths?.[columnKey];
  const getNameMaxWidth = (tableWidth: number) =>
    Math.max(isSingleEnvView ? 280 : 240, tableWidth * 0.8);

  const getColumnWidths = (tableWidth: number, saved: number[] | undefined) => {
    if (!isSingleEnvView && tableWidth < 520) {
      const columnWidth = Math.max(112, Math.floor((tableWidth - 40) / 2));
      return columnMinWidths.map(() => columnWidth);
    }
    const hasSavedWidths =
      Array.isArray(saved) &&
      saved.length === columnMinWidths.length &&
      saved.every((width) => Number.isFinite(width) && width > 0);
    const defaultWidth =
      tableWidth >= 40 + minColumnTotal ? (tableWidth - 40) / columnMinWidths.length : 0;
    const widths = columnMinWidths.map((minWidth, index) =>
      Math.min(
        index === 0 ? getNameMaxWidth(tableWidth) : Infinity,
        Math.max(minWidth, hasSavedWidths ? saved[index] : defaultWidth)
      )
    );
    if (tableWidth < 40 + minColumnTotal) return widths;

    widths[widths.length - 1] += Math.max(
      0,
      tableWidth - 40 - widths.reduce((total, width) => total + width, 0)
    );
    let excess = Math.max(0, widths.reduce((total, width) => total + width, 0) - (tableWidth - 40));
    for (let index = widths.length - 1; index >= 0 && excess > 0; index -= 1) {
      const shrink = Math.min(excess, widths[index] - columnMinWidths[index]);
      widths[index] -= shrink;
      excess -= shrink;
    }
    return widths;
  };

  // Column and table widths are written to the DOM directly so resizing a column or the
  // page doesn't re-render every row on each frame
  const applyColumnWidths = (
    saved: number[] | undefined,
    tableWidth = tableRef.current?.clientWidth ?? 0
  ) => {
    const element = tableRef.current;
    const table = element?.querySelector<HTMLTableElement>(":scope > table");
    if (!element || !table) return;
    const widths = getColumnWidths(tableWidth, saved);
    element.style.setProperty("--overview-table-width", `${tableWidth}px`);
    element.style.setProperty("--name-column-width", `${widths[0]}px`);
    table.querySelectorAll<HTMLTableColElement>(":scope > colgroup > col").forEach((col, index) => {
      if (index > 0) col.style.setProperty("width", `${widths[index - 1]}px`);
    });
    table.style.width = `max(100%, ${40 + widths.reduce((total, width) => total + width, 0)}px)`;
  };

  const getCurrentColumnWidths = () =>
    Array.from(tableRef.current?.querySelectorAll(":scope > table > thead > tr > th") ?? [])
      .slice(1)
      .map((header) => header.getBoundingClientRect().width);

  const getResizedColumnWidths = (widths: number[], index: number, delta: number) => {
    const next = [...widths];
    const tableWidth = tableRef.current?.clientWidth ?? 40;
    const availableWidth = tableWidth - 40;
    const spareWidth = Math.max(
      0,
      availableWidth - widths.reduce((total, width) => total + width, 0)
    );
    const maxGrowth = widths[index + 1] - columnMinWidths[index + 1] + spareWidth;
    const left = Math.max(
      columnMinWidths[index],
      Math.min(
        widths[index] + delta,
        availableWidth >= minColumnTotal ? widths[index] + maxGrowth : Infinity,
        index === 0 ? getNameMaxWidth(tableWidth) : Infinity
      )
    );
    next[index] = left;
    if (left < widths[index]) {
      const overflow = Math.max(
        0,
        widths.reduce((total, width) => total + width, 0) - availableWidth
      );
      next[index + 1] = widths[index + 1] + Math.max(0, widths[index] - left - overflow);
    } else {
      next[index + 1] = Math.max(
        columnMinWidths[index + 1],
        widths[index + 1] - (left - widths[index])
      );
    }
    return next;
  };

  const saveColumnWidths = (widths: number[]) =>
    setStoredColumnWidths((current) => ({ ...current, [columnKey]: widths }));

  const resizeHandle = (index: number) => (
    <button
      type="button"
      aria-label={`Resize ${index === 0 ? "Name" : visibleEnvs[index - 1].name} column`}
      title="Drag or use arrow keys to resize"
      className={twMerge(
        "group absolute top-0 -right-1 z-20 h-full w-2 cursor-col-resize touch-none focus-visible:outline-none",
        !isSingleEnvView && "@max-[520px]:hidden"
      )}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        columnResize.current = {
          index,
          startX: event.clientX,
          widths: getCurrentColumnWidths(),
          handle: event.currentTarget,
          columnKey
        };
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        if (!columnResize.current) return;
        if (Math.abs(event.clientX - columnResize.current.startX) < 3) return;
        columnResize.current.next = getResizedColumnWidths(
          columnResize.current.widths,
          columnResize.current.index,
          event.clientX - columnResize.current.startX
        );
        applyColumnWidths(columnResize.current.next);
      }}
      onPointerUp={() => {
        if (columnResize.current?.next) saveColumnWidths(columnResize.current.next);
        columnResize.current = null;
      }}
      onPointerCancel={() => {
        columnResize.current = null;
        applyColumnWidths(savedWidths);
      }}
      onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        saveColumnWidths(
          getResizedColumnWidths(
            getCurrentColumnWidths(),
            index,
            event.key === "ArrowRight" ? 16 : -16
          )
        );
      }}
    >
      <span className="pointer-events-none absolute top-0 left-0 h-full w-full group-focus-visible:outline-2 group-focus-visible:outline-ring" />
    </button>
  );

  const getSecretRowKey = (key: string, rowKey: string) => {
    if (!singleVisibleEnv) return rowKey;

    const identity = overviewRowKey("secret", projectId, singleVisibleEnv.slug, secretPath, key);
    const pendingCreate = pendingChanges.secrets.find(
      (change) => change.type === PendingAction.Create && change.secretKey === key
    );
    if (pendingCreate) pendingSecretRowKeys.current.set(identity, pendingCreate.id);
    return pendingSecretRowKeys.current.get(identity) ?? rowKey;
  };

  const renderSecretRow = (key: string, rowKey: string) => (
    <SecretTableRow
      initialAction={quickAddAnnotation?.key === key ? quickAddAnnotation.action : undefined}
      onInitialActionHandled={clearQuickAddAnnotation}
      isSelected={!hasPendingBatchChanges && Boolean(selectedEntries.secret[key])}
      onToggleSecretSelect={(_, isShiftKey) => {
        if (!hasPendingBatchChanges) toggleSelectedEntry(EntryType.SECRET, key, isShiftKey);
      }}
      isExpanded={expandedSecretRows.has(key)}
      onToggleExpand={toggleSecretRowExpand}
      isSecretVisible={isSecretRowVisible(key)}
      onToggleSecretVisible={toggleSecretRowVisible}
      secretPath={secretPath}
      getImportedSecretByKey={getImportedSecretByKey}
      isImportedSecretPresentInEnv={handleIsImportedSecretPresentInEnv}
      onSecretCreate={handleSecretCreate}
      onSecretDelete={handleSecretDelete}
      onSecretUpdate={handleSecretUpdate}
      key={getSecretRowKey(key, rowKey)}
      environments={visibleEnvs}
      secretKey={key}
      getSecretByKey={getSecretByKeyWithPending}
      importedBy={importedBy}
      isSingleEnvSecretsVisible={isSingleEnvSecretsVisible}
      onBatchRevert={handleBatchRevert}
      onPendingSave={handlePendingSecretSave}
      isSelectionDisabled={hasPendingBatchChanges}
      onCopySecret={handleCopySecret}
      onAccessInsightsUpgrade={() =>
        openUpgradeGate({
          intent: SecretAccessInsightsUpgradeIntent
        })
      }
      activityId={getTableRowActivityId("secret", getSecretRowKey(key, rowKey))}
      onActivityChange={handleTableRowActivityChange}
      timestampSortField={isTimestampSort ? orderBy : undefined}
    />
  );

  const hasPendingCreates =
    mergedSecKeys.length > secKeys.length ||
    mergedFolderNamesAndDescriptions.some((f) => f.pendingAction === PendingAction.Create);
  const isTableEmpty = totalCount === 0 && !hasPendingCreates && !isOverviewPending;
  const isTagFilterEmpty =
    activeTagSlugs.length > 0 &&
    mergedSecKeys.length === 0 &&
    mergedFolderNamesAndDescriptions.length === 0 &&
    dynamicSecretNames.length === 0 &&
    secretRotationNames.length === 0 &&
    honeyTokenNames.length === 0 &&
    proxiedServiceNames.length === 0 &&
    secretImportNames.length === 0 &&
    !isOverviewPending;

  useEffect(() => {
    // track previous page size to make navigation loading rows less janky
    if (!isOverviewPending) prevPageSize.current = Math.min(perPage, totalCount);
  }, [isOverviewPending, totalCount, perPage]);

  // This is needed to also show imports from other paths – right now those are missing.
  // const combinedKeys = [...secKeys, ...secretImports.map((impSecrets) => impSecrets?.data?.map((impSec) => impSec.secrets?.map((impSecKey) => impSecKey.key))).flat().flat()];

  const isTableFiltered = isFilteredByResources;

  const tableView = (() => {
    if (userAvailableEnvs.length === 0) return "no-environments" as const;
    if (isTagFilterEmpty) return "tag-filter-empty" as const;
    if (isTableEmpty) {
      if (isTableFiltered || searchFilter || !canCreateSecrets) return "filter-empty" as const;
      return "table" as const;
    }
    return "table" as const;
  })();
  const isTableVisible = tableView !== "no-environments";

  useLayoutEffect(() => {
    const element = tableRef.current;
    if (!element) return;

    // Sizes come from the observer entry: reading layout here would force an extra full-table
    // layout on every frame of a sidebar or window resize
    const resizeObserver = new ResizeObserver(([entry]) => {
      if (!columnResize.current) applyColumnWidths(savedWidths, entry.contentRect.width);
    });
    resizeObserver.observe(element);
    applyColumnWidths(savedWidths);

    // eslint-disable-next-line consistent-return
    return () => {
      resizeObserver.disconnect();
      if (!columnResize.current?.handle.isConnected || columnResize.current.columnKey !== columnKey)
        columnResize.current = null;
    };
  }, [tableRef, tableView, isTableEmpty, columnKey, savedWidths?.join(",")]);

  let quickAddSaveLabel: string | undefined;
  if (visibleEnvs.length > 1) quickAddSaveLabel = "Add to all environments";

  if (!isProjectV3)
    return (
      <>
        <PageTitle title={t("dashboard.title")} />
        <div className="flex h-full w-full flex-col items-center justify-center px-6 text-foreground">
          <SecretV2MigrationSection />
        </div>
      </>
    );

  const dynamicSecretLeaseData = popUp.dynamicSecretLeases?.data as
    | (TDynamicSecret & { environment: string })
    | undefined;
  const dynamicSecretLeaseCreateData = popUp.createDynamicSecretLease?.data as
    | (TDynamicSecret & { environment: string })
    | undefined;
  const dynamicSecretDeleteData = popUp.deleteDynamicSecret?.data as
    | (TDynamicSecret & { environment: string; isForced?: boolean })
    | undefined;

  async function handleAddHoneyToken(): Promise<void> {
    if (!subscription?.honeyTokens) {
      openUpgradeGate({
        intent: HoneyTokensUpgradeIntent
      });
      return;
    }

    try {
      const { data } = await apiRequest.get<{ used: number; limit: number }>(
        "/api/v1/honey-tokens/limits",
        {
          params: { projectId }
        }
      );

      if (data.limit !== null && data.used >= data.limit) {
        openUpgradeGate({
          intent: {
            ...HoneyTokensUpgradeIntent,
            upgradeLabel: "Increase Honey Token Limit",
            quota: data,
            quotaNotice: `You have used ${data.used} out of the ${data.limit} honey token limit.`
          }
        });
        return;
      }
    } catch {
      createNotification({
        text: "Failed to check honey token limits. Please try again.",
        type: "error"
      });
      return;
    }

    handlePopUpOpen("addHoneyToken");
  }

  const addResourceButtonsProps: AddResourceButtonsProps = {
    onMenuOpen: (source, menuLevel) =>
      analytics.captureForOrganization(AnalyticsEvent.SecretsAddResourceMenuOpened, orgId, {
        projectId,
        source,
        menuLevel,
        environmentMode: isSingleEnvView ? "single" : "multiple"
      }),
    onActionSelect: (action, source) =>
      analytics.captureForOrganization(AnalyticsEvent.SecretsAddResourceActionSelected, orgId, {
        projectId,
        source,
        action,
        environmentMode: isSingleEnvView ? "single" : "multiple"
      }),
    onAddSecret: () => handlePopUpOpen("addSecretsInAllEnvs"),
    onAddFolder: () => handlePopUpOpen("addFolder"),
    onImportSecrets: () => handlePopUpOpen("importSecrets"),
    onAddDyanamicSecret: () => {
      if (subscription?.dynamicSecret) {
        handlePopUpOpen("addDynamicSecret");
        return;
      }
      openUpgradeGate({
        intent: DynamicSecretsUpgradeIntent
      });
    },
    onAddSecretRotation: () => {
      if (subscription?.secretRotation) {
        handlePopUpOpen("addSecretRotation");
        return;
      }
      openUpgradeGate({
        intent: SecretRotationsUpgradeIntent
      });
    },
    onAddHoneyToken: handleAddHoneyToken,
    onAddProxiedService: () => handlePopUpOpen("addProxiedService"),
    onCopySecrets: () =>
      handleOpenCopySecrets({
        origin: "toolbar",
        sourcePath: secretPath,
        sourceEnvironmentSlug: singleVisibleEnv?.slug ?? ""
      }),
    canCopySecrets: canReadSecrets || canReadFolders,
    isCopySecretsDisabled: hasPendingBatchChanges,
    copySecretsDisabledReason: hasPendingBatchChanges
      ? "Commit or discard pending changes first"
      : undefined,
    isDyanmicSecretAvailable: visibleDynamicSecretEnvs.length > 0,
    isSecretRotationAvailable: visibleSecretRotationEnvs.length > 0,
    isHoneyTokenAvailable: true,
    onAddSecretImport: handleAddSecretImport,
    onAddSecretSync: () => handlePopUpOpen("addSecretSync"),
    isSecretImportAvailable: visibleSecretImportEnvs.length > 0,
    isSingleEnvSelected: isSingleEnvView,
    hasVaultConnection,
    hasDopplerConnection,
    canCreateSecrets,
    canCreateFolders,
    canCreateHoneyTokens,
    canCreateSecretSyncs,
    onImportFromVault: () => handlePopUpOpen("importFromVault"),
    onImportFromDoppler: () => handlePopUpOpen("importFromDoppler")
  };

  return withOverviewTelemetry(
    overviewTelemetry,
    <div className="mx-auto flex max-w-8xl flex-col">
      <OverviewFileDrop
        disabled={
          isOverviewPending ||
          isOverviewError ||
          !visibleEnvs.length ||
          popUp.importSecrets.isOpen ||
          !canCreateSecrets
        }
        onFile={(file) => {
          overviewTelemetry.flow({
            action: "import",
            resourceType: "mixed",
            source: "drop",
            phase: "input-received"
          });
          setImportSecretsInitialFile(file);
          handlePopUpOpen("importSecrets");
        }}
      >
        <div className="pointer-events-none fixed inset-0 z-50 grid animate-in place-items-center bg-black/50 p-4 duration-150 fade-in-0">
          <div className="flex flex-col items-center gap-3 rounded-lg border border-border bg-popover px-8 py-6 text-foreground shadow-md">
            <FileTextIcon className="size-6 text-muted" />
            <p className="text-sm font-medium">Drop to import secrets</p>
          </div>
        </div>
      </OverviewFileDrop>
      <PageTitle title={t("dashboard.title")} />
      <meta property="og:title" content={String(t("dashboard.og-title"))} />
      <meta name="og:description" content={String(t("dashboard.og-description"))} />
      <PageHeader
        className="mb-6 md:mb-10"
        scope={ProjectType.SecretManager}
        title={currentProject.name}
        description={currentProject.description}
        backLink={
          <Link
            to="/organizations/$orgId/projects/$type"
            params={{ orgId, type: "secret-management" }}
          >
            <ChevronLeftIcon aria-hidden className="size-4" />
            All Projects
          </Link>
        }
      />
      <Card className="min-w-0">
        <CardHeader className="min-w-0">
          <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2 @min-[48rem]/card-header:grid-cols-[auto_minmax(0,1fr)_auto]">
            <div className="col-start-1 row-start-1 min-w-0">
              <EnvironmentSelect
                selectedEnvs={filteredEnvs}
                setSelectedEnvs={(value) => {
                  overviewTelemetry.interaction({
                    action: "environment-selection",
                    source: "header"
                  });
                  setFilteredEnvs(value);
                }}
                onUpgradePlan={() => openUpgradeGate(getEnvironmentUpgradeRequest())}
                isDisabled={
                  isSingleEnvView &&
                  (pendingChanges.secrets.length > 0 || pendingChanges.folders.length > 0)
                }
              />
            </div>
            <div
              className={`col-span-2 flex min-w-0 items-center gap-2 @min-[48rem]/card-header:col-span-1 @min-[48rem]/card-header:col-start-2 @min-[48rem]/card-header:row-start-1 ${
                userAvailableEnvs.length > 0
                  ? "row-start-3 @min-[15rem]/card-header:row-start-2"
                  : "row-start-2"
              }`}
            >
              <ResourceSearchInput
                key={secretPath}
                className="min-w-0 flex-1"
                value={searchFilter}
                tags={tags}
                onChange={(value) => {
                  if (Boolean(value.trim()) !== Boolean(searchFilter.trim()))
                    overviewTelemetry.interaction({
                      action: value.trim() ? "search-started" : "search-cleared",
                      source: "search"
                    });
                  setSearchFilter(value);
                }}
                onSelectResult={({ search }) => {
                  if (search.trim() && !searchFilter.trim())
                    overviewTelemetry.interaction({ action: "search-started", source: "search" });
                  setSearchFilter(search);
                }}
                isSearchAllFoldersOpen={isSearchAllFoldersOpen}
                onSearchAllFoldersOpenChange={(isOpen) => {
                  if (isOpen && !isSearchAllFoldersOpen)
                    overviewTelemetry.interaction({
                      action: "search-all-folders",
                      source: "search"
                    });
                  setIsSearchAllFoldersOpen(isOpen);
                }}
                environments={userAvailableEnvs}
                projectId={currentProject?.id}
              />
              {userAvailableEnvs.length > 0 && (
                <>
                  <ResourceFilter
                    rowTypeFilter={filter}
                    onToggleRowType={handleToggleRowType}
                    tags={tags}
                    selectedTagSlugs={tagFilter}
                    onToggleTag={handleToggleTag}
                    onClearTags={handleClearTags}
                  />
                  <DownloadEnvButton
                    secretPath={secretPath}
                    environments={visibleEnvs}
                    projectId={projectId}
                  />
                </>
              )}
            </div>
            {userAvailableEnvs.length > 0 && (
              <div className="col-start-2 row-start-2 justify-self-end @min-[15rem]/card-header:row-start-1 @min-[48rem]/card-header:col-start-3">
                <AddResourceButtons {...addResourceButtonsProps} />
              </div>
            )}
          </div>
        </CardHeader>
        <CardContent className="min-w-0">
          {relevantPendingApprovalsCount > 0 && (
            <Alert variant="info" className="-mt-2 mb-3 py-1.5">
              <AlertTitle className="flex items-center gap-3">
                <InfoIcon className="size-4 shrink-0 text-info" />
                <span>
                  You have {relevantPendingApprovalsCount} pending secret change request
                  {relevantPendingApprovalsCount === 1 ? "" : "s"}.
                  {!canApproveAny && " Once approved, your changes will be applied to this folder."}
                </span>
                {canApproveAny && (
                  <Link
                    to={ROUTE_PATHS.SecretManager.ApprovalPage.path}
                    params={{ orgId, projectId }}
                    search={{ selectedTab: "approval-requests", requestId: "" }}
                    className="ml-auto flex shrink-0 items-center gap-1 text-xs underline underline-offset-2"
                  >
                    Review
                    <ChevronRightIcon className="mt-px size-4" />
                  </Link>
                )}
              </AlertTitle>
            </Alert>
          )}
          {isSingleEnvView &&
            hasPathPolicies &&
            // eslint-disable-next-line no-nested-ternary
            (!canReadSecrets ? (
              <Alert variant="info" className="mb-6 py-1.5">
                <InfoIcon className="mt-1" />
                <AlertTitle className="flex items-center">
                  <span>You do not have permission to read secrets in this folder</span>
                  <Button
                    variant="outline"
                    size="xs"
                    className="ml-auto"
                    onClick={() =>
                      handlePopUpOpen("requestAccess", [ProjectPermissionActions.Read])
                    }
                  >
                    Request Access
                  </Button>
                </AlertTitle>
              </Alert>
            ) : !canCreateSecrets || !canEditSecrets || !canDeleteSecrets ? (
              <Alert variant="info" className="mb-6 py-1.5">
                <InfoIcon className="mt-1" />
                <AlertTitle className="flex items-center">
                  <span>
                    You do not have permission to{" "}
                    {(() => {
                      const missing = [
                        ...(!canCreateSecrets ? ["create"] : []),
                        ...(!canEditSecrets ? ["edit"] : []),
                        ...(!canDeleteSecrets ? ["delete"] : [])
                      ];
                      if (missing.length <= 2) return missing.join(" or ");
                      return `${missing.slice(0, -1).join(", ")}, or ${missing[missing.length - 1]}`;
                    })()}{" "}
                    secrets in this folder
                  </span>
                  <Button
                    variant="outline"
                    size="xs"
                    className="ml-auto"
                    onClick={() =>
                      handlePopUpOpen("requestAccess", [
                        ...(!canCreateSecrets ? [ProjectPermissionActions.Create] : []),
                        ...(!canEditSecrets ? [ProjectPermissionActions.Edit] : []),
                        ...(!canDeleteSecrets ? [ProjectPermissionActions.Delete] : [])
                      ])
                    }
                  >
                    Request Access
                  </Button>
                </AlertTitle>
              </Alert>
            ) : null)}
          <div
            className={twMerge(
              "flex h-10 min-w-0 items-center border border-border bg-container-hover whitespace-nowrap",
              isTableVisible ? "rounded-t-md border-b-0" : "mb-3 rounded-md"
            )}
          >
            <FolderBreadcrumb secretPath={secretPath} />
            {isTableVisible && !isSingleEnvView && (
              <>
                <EnvironmentPager tableRef={tableRef} count={visibleEnvs.length} />
                <Button
                  variant="ghost"
                  size="xs"
                  className="mr-1.5 shrink-0"
                  disabled={!hasExpandableRows}
                  onClick={toggleExpandAllRows}
                >
                  {areAllRowsExpanded ? (
                    <>
                      <ChevronsDownUpIcon />
                      <span className="max-sm:sr-only">Close All</span>
                    </>
                  ) : (
                    <>
                      <ChevronsUpDownIcon />
                      <span className="max-sm:sr-only">Open All</span>
                    </>
                  )}
                </Button>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="xs"
                      className="mr-1.5 shrink-0"
                      aria-pressed={isRevealAll}
                      onClick={toggleRevealAll}
                    >
                      {isRevealAll ? (
                        <>
                          <EyeOffIcon />
                          <span className="max-sm:sr-only">Hide Values</span>
                        </>
                      ) : (
                        <>
                          <EyeIcon />
                          <span className="max-sm:sr-only">Show Values</span>
                        </>
                      )}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>
                    {isRevealAll
                      ? "Values of every secret you open are shown. Select to hide them."
                      : "Show values of open secrets and any you open later. Remembered in this browser."}
                  </TooltipContent>
                </Tooltip>
              </>
            )}
            {isSingleEnvView && (
              <Tooltip open={canManageCurrentFolderAccess ? false : undefined}>
                <TooltipTrigger asChild>
                  <span
                    tabIndex={canManageCurrentFolderAccess ? undefined : 0}
                    className="mr-1.5 shrink-0"
                  >
                    <Button
                      variant="ghost"
                      size="xs"
                      isDisabled={!canManageCurrentFolderAccess}
                      onClick={handleCurrentFolderAccessOpen}
                    >
                      <UsersIcon />
                      Manage Access
                    </Button>
                  </span>
                </TooltipTrigger>
                <TooltipContent>Access Restricted</TooltipContent>
              </Tooltip>
            )}
          </div>
          {tableView === "no-environments" && (
            <EmptyResourceDisplay
              variant="no-environments"
              onAddEnvironment={() => {
                if (isMoreEnvironmentsAllowed) {
                  handlePopUpOpen("createEnvironment");
                } else {
                  openUpgradeGate(getEnvironmentUpgradeRequest());
                }
              }}
            />
          )}
          {isTableVisible && (
            <>
              <DragDropProvider onDragEnd={handleSecretImportReorder}>
                <Table
                  ref={tableRef}
                  className="w-full table-fixed border-separate border-spacing-0 [&_tbody>tr>td:nth-child(2)]:pl-1 [&_thead>tr>th:nth-child(2)>button]:pl-1"
                  containerClassName="@container overscroll-x-none rounded-t-none"
                  style={{ minWidth: isSingleEnvView ? 40 + minColumnTotal : undefined }}
                >
                  <colgroup>
                    <col className="w-10" />
                    <col />
                    {isSingleEnvView ? <col /> : visibleEnvs.map(({ id }) => <col key={id} />)}
                  </colgroup>
                  <TableHeader className="relative z-20">
                    <TableRow className="h-10 has-[>th:nth-child(2):hover]:[&>th:nth-child(-n+2)]:bg-container-hover">
                      <TableHead
                        className={twMerge(
                          !isSingleEnvView && "sticky",
                          "left-0 z-10 w-[40px] max-w-[40px] min-w-[40px] bg-container p-0"
                        )}
                      >
                        <div className="flex h-full items-center justify-center [&>svg]:size-4">
                          <Checkbox
                            variant="project"
                            isDisabled={!hasSelectableRows || hasPendingBatchChanges}
                            id="checkbox-select-all-rows"
                            isChecked={allRowsSelectedOnPage.isChecked}
                            isIndeterminate={allRowsSelectedOnPage.isIndeterminate}
                            onCheckedChange={toggleSelectAllRows}
                          />
                        </div>
                      </TableHead>
                      <TableHead
                        className={twMerge(
                          isSingleEnvView ? "relative min-w-[280px]" : "sticky left-10",
                          "z-10 border-r bg-container p-0"
                        )}
                      >
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <button
                              type="button"
                              className="flex h-full w-full cursor-pointer items-center justify-between px-3 text-left focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
                              aria-label={`Sort secrets. Current order: ${activeSecretSort?.label ?? "Name (A to Z)"}${activeSecretSortScope}`}
                            >
                              <span className="flex min-w-0 items-center gap-x-2 text-sm font-medium text-muted">
                                <span
                                  className={twMerge(
                                    "truncate",
                                    isNameHeaderSortActive && "text-foreground"
                                  )}
                                >
                                  Name
                                </span>
                                {isNameHeaderSortActive && (
                                  <ActiveSecretSortIcon className="size-3.5 shrink-0 text-foreground" />
                                )}
                              </span>
                              <ChevronDownIcon className="size-3.5 shrink-0 text-muted" />
                            </button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent
                            align="start"
                            className="w-64"
                            onCloseAutoFocus={(event) => event.preventDefault()}
                          >
                            <DropdownMenuLabel>
                              {visibleEnvs.length > 1 ? "Sort secret names" : "Sort secrets"}
                            </DropdownMenuLabel>
                            <DropdownMenuRadioGroup
                              value={
                                sortEnvironment ? "" : getSecretSortValue(orderBy, orderDirection)
                              }
                              onValueChange={(value) => {
                                overviewTelemetry.interaction({ action: "sort", source: "header" });
                                handleSecretSortChange(value);
                              }}
                            >
                              {SECRET_SORT_OPTIONS.filter(
                                ({ orderBy: sortField }) =>
                                  visibleEnvs.length === 1 ||
                                  sortField === DashboardSecretsOrderBy.Name
                              ).map((option) => (
                                <DropdownMenuRadioItem
                                  key={getSecretSortValue(option.orderBy, option.orderDirection)}
                                  value={getSecretSortValue(option.orderBy, option.orderDirection)}
                                >
                                  <option.Icon />
                                  {option.label}
                                </DropdownMenuRadioItem>
                              ))}
                            </DropdownMenuRadioGroup>
                          </DropdownMenuContent>
                        </DropdownMenu>
                        {resizeHandle(0)}
                      </TableHead>
                      {visibleEnvs.length > 1 ? (
                        visibleEnvs?.map(({ name, slug, id }, index) => {
                          return (
                            <TableHead
                              className="relative border-r p-0 text-left whitespace-nowrap last:border-r-0"
                              key={`secret-overview-${name}-${index + 1}`}
                            >
                              <DropdownMenu>
                                <DropdownMenuTrigger asChild>
                                  <button
                                    type="button"
                                    title={name}
                                    aria-label={`Open ${name} environment menu${
                                      sortEnvironment === slug
                                        ? `. Currently sorting by ${activeSecretSort?.label ?? "recency"}`
                                        : ""
                                    }`}
                                    className="flex h-full w-full cursor-pointer items-center justify-between gap-x-2 px-3 text-sm font-medium text-muted hover:bg-foreground/5 focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
                                  >
                                    <span
                                      className={twMerge(
                                        "min-w-0 truncate",
                                        sortEnvironment === slug && "text-foreground"
                                      )}
                                    >
                                      {name}
                                    </span>
                                    {sortEnvironment === slug ? (
                                      <ActiveSecretSortIcon className="size-3.5 shrink-0 text-foreground" />
                                    ) : (
                                      <ChevronDownIcon className="size-3.5 shrink-0" />
                                    )}
                                  </button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent
                                  align="end"
                                  onCloseAutoFocus={(event) => event.preventDefault()}
                                >
                                  <DropdownMenuSub>
                                    <DropdownMenuSubTrigger>
                                      <ArrowUpDownIcon />
                                      Sort Secrets by Recency
                                    </DropdownMenuSubTrigger>
                                    <DropdownMenuSubContent>
                                      <DropdownMenuLabel>Use {name} Timestamps</DropdownMenuLabel>
                                      <DropdownMenuRadioGroup
                                        value={
                                          sortEnvironment === slug
                                            ? getSecretSortValue(orderBy, orderDirection)
                                            : ""
                                        }
                                        onValueChange={(value) =>
                                          handleSecretSortChange(value, slug)
                                        }
                                      >
                                        {SECRET_SORT_OPTIONS.filter(
                                          ({ orderBy: sortField }) =>
                                            sortField !== DashboardSecretsOrderBy.Name
                                        ).map((option) => (
                                          <DropdownMenuRadioItem
                                            key={getSecretSortValue(
                                              option.orderBy,
                                              option.orderDirection
                                            )}
                                            value={getSecretSortValue(
                                              option.orderBy,
                                              option.orderDirection
                                            )}
                                          >
                                            <option.Icon />
                                            {option.label}
                                          </DropdownMenuRadioItem>
                                        ))}
                                      </DropdownMenuRadioGroup>
                                    </DropdownMenuSubContent>
                                  </DropdownMenuSub>
                                  <DropdownMenuSeparator />
                                  <DropdownMenuItem
                                    onClick={async () => {
                                      if (!(await copyToClipboardOrNotify(slug))) return;
                                      createNotification({
                                        type: "info",
                                        text: "Environment slug copied to clipboard"
                                      });
                                    }}
                                  >
                                    <CopyIcon />
                                    Copy Environment Slug
                                  </DropdownMenuItem>
                                  <DropdownMenuItem
                                    onClick={async () => {
                                      try {
                                        const { secrets: envSecrets, imports: importedSecrets } =
                                          await fetchProjectSecrets({
                                            projectId,
                                            expandSecretReferences: true,
                                            includeImports: true,
                                            environment: slug,
                                            secretPath
                                          });
                                        downloadSecretEnvFile(slug, envSecrets, importedSecrets);
                                      } catch (err) {
                                        if (err instanceof AxiosError) {
                                          const error = err?.response?.data as TApiErrors;
                                          if (
                                            error?.error === ApiErrorTypes.ForbiddenError &&
                                            error.message.includes("readValue")
                                          ) {
                                            createNotification({
                                              title:
                                                "You don't have permission to download secrets",
                                              text: "You don't have permission to view one or more of the secrets in the current folder. Please contact your administrator.",
                                              type: "error"
                                            });
                                            return;
                                          }
                                        }
                                        createNotification({
                                          title: "Failed to download secrets",
                                          text: "Please try again later.",
                                          type: "error"
                                        });
                                      }
                                    }}
                                  >
                                    <DownloadIcon />
                                    Download as .env
                                  </DropdownMenuItem>
                                  <DropdownMenuItem onClick={() => handleViewCommitHistory(slug)}>
                                    <GitCommitIcon />
                                    View Commit History
                                  </DropdownMenuItem>
                                  <ProjectPermissionCan
                                    I={ProjectPermissionActions.Delete}
                                    a={ProjectPermissionSub.Environments}
                                  >
                                    {(isAllowed) => (
                                      <Tooltip
                                        open={
                                          !isAllowed || isEnvironmentManaged(id) ? undefined : false
                                        }
                                      >
                                        <TooltipTrigger className="block w-full">
                                          <DropdownMenuItem
                                            variant="danger"
                                            isDisabled={!isAllowed || isEnvironmentManaged(id)}
                                            onClick={() =>
                                              handlePopUpOpen("deleteEnv", {
                                                name,
                                                slug,
                                                id
                                              })
                                            }
                                          >
                                            <TrashIcon />
                                            Delete Environment
                                          </DropdownMenuItem>
                                        </TooltipTrigger>
                                        <TooltipContent side="left" className="max-w-xs">
                                          {isAllowed && isEnvironmentManaged(id)
                                            ? lockMessage
                                            : "Access Restricted"}
                                        </TooltipContent>
                                      </Tooltip>
                                    )}
                                  </ProjectPermissionCan>
                                </DropdownMenuContent>
                              </DropdownMenu>
                              {index < visibleEnvs.length - 1 && resizeHandle(index + 1)}
                            </TableHead>
                          );
                        })
                      ) : (
                        <TableHead className="min-w-[368px] text-sm font-medium text-muted">
                          <div className="flex w-full items-center justify-between gap-2">
                            Value
                            <div className="-mr-1.5 flex items-center gap-2">
                              {(mergedSecKeys.length > 0 || sortableImportItems.length > 0) && (
                                <Badge variant="ghost" asChild>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      overviewTelemetry.interaction({
                                        action: isSingleEnvSecretsVisible ? "hide" : "reveal",
                                        source: "header",
                                        resourceType: "secret"
                                      });
                                      setIsSingleEnvSecretsVisible.toggle();
                                    }}
                                  >
                                    {isSingleEnvSecretsVisible ? (
                                      <>
                                        <EyeOffIcon />
                                        Hide Values
                                      </>
                                    ) : (
                                      <>
                                        <EyeIcon />
                                        Reveal All
                                      </>
                                    )}
                                  </button>
                                </Badge>
                              )}
                              {isProtectedBranch && (
                                <Tooltip>
                                  <TooltipTrigger>
                                    <Badge variant="info">
                                      <LockIcon />
                                      Protected
                                    </Badge>
                                  </TooltipTrigger>
                                  <TooltipContent>
                                    Protected
                                    {boardPolicy?.name ? ` by policy ${boardPolicy.name}` : ""}
                                  </TooltipContent>
                                </Tooltip>
                              )}
                              <Badge
                                asChild
                                className="float-right cursor-pointer"
                                variant="neutral"
                              >
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (singleVisibleEnv) {
                                      handleViewCommitHistory(singleVisibleEnv.slug);
                                    }
                                  }}
                                >
                                  <GitCommitIcon />
                                  {/* eslint-disable-next-line no-nested-ternary */}
                                  {subscription.pitRecovery
                                    ? isSingleEnvChangesCountLoading
                                      ? "Loading..."
                                      : `${singleEnvChangesCount} Commit${singleEnvChangesCount === 1 ? "" : "s"}`
                                    : "Commit History"}
                                </button>
                              </Badge>
                              <SecretSyncStatusBadgeOverview
                                environmentSlugs={visibleEnvs.map((e) => e.slug)}
                              />
                            </div>
                          </div>
                        </TableHead>
                      )}
                    </TableRow>
                  </TableHeader>
                  <TableBody
                    className={twMerge(
                      "transition-all duration-500",
                      TABLE_BODY_ROW_FILTER_CLASS_NAME,
                      (activeTableRows.size > 0 || hasSelectedEntriesOnPage) &&
                        TABLE_BODY_ROW_FILTER_DIMMED_CLASS_NAME
                    )}
                  >
                    {tableView !== "table" && (
                      <TableFilteredEmptyRow
                        colSpan={visibleEnvs.length + 2}
                        isFiltered={
                          tableView === "tag-filter-empty" ||
                          isTableFiltered ||
                          Boolean(searchFilter.trim())
                        }
                        hasSearch={Boolean(searchFilter.trim())}
                        onSearchAllFolders={() => setIsSearchAllFoldersOpen(true)}
                        onClearSearch={() => {
                          overviewTelemetry.interaction({
                            action: "search-cleared",
                            source: "empty-state"
                          });
                          setSearchFilter("");
                        }}
                      />
                    )}
                    {showOverviewSkeleton ? (
                      Array.from({ length: prevPageSize.current || perPage }).map((_, index) => (
                        <TableRow className="group" key={`loading-row-${index + 1}`}>
                          <TableCell
                            className={twMerge(
                              !isSingleEnvView && "sticky",
                              "left-0 z-10 w-10 max-w-10 min-w-10 bg-container p-0 group-hover:bg-container-hover"
                            )}
                          >
                            <Skeleton className="mx-auto size-4" />
                          </TableCell>
                          <TableCell
                            className={twMerge(
                              !isSingleEnvView && "sticky",
                              "left-10 z-10 border-r bg-container group-hover:bg-container-hover"
                            )}
                          >
                            <Skeleton className="h-4 w-full" />
                          </TableCell>
                          {visibleEnvs.map((env) => {
                            return (
                              <TableCell
                                className="border-r last:border-r-0"
                                key={`loading-env-row-${env.slug}+${index + 1}`}
                              >
                                <Skeleton className="h-4 w-full" />
                              </TableCell>
                            );
                          })}
                        </TableRow>
                      ))
                    ) : (
                      <>
                        {visibleEnvs.length > 0 &&
                          tableView === "table" &&
                          canCreateSecretsInAllVisibleEnvs &&
                          page === 1 &&
                          !isTableEmpty && (
                            <QuickAddSecretRow
                              onAnnotate={
                                isSingleEnvView
                                  ? (key, action) => {
                                      if (
                                        !key
                                          .toLowerCase()
                                          .includes(searchFilter.trim().toLowerCase())
                                      )
                                        setSearchFilter("");
                                      if (isFilteredByResources && !filter.secret)
                                        setFilter((state) => ({ ...state, secret: true }));
                                      setQuickAddAnnotation({ key, action });
                                    }
                                  : undefined
                              }
                              autoQueueOnBlur={isSingleEnvView}
                              activityId={getTableRowActivityId("quick-add", secretPath)}
                              environments={visibleEnvs.map((env) => env.slug)}
                              existingSecretKeys={quickAddReservedKeys}
                              onActivityChange={handleTableRowActivityChange}
                              saveLabel={quickAddSaveLabel}
                              onCreateSecret={handleQuickAddSecretCreate}
                              onQueuedSecretConflict={(draft) => {
                                const pendingCreate = batchStoreApi
                                  .getState()
                                  .pendingChanges.secrets.find(
                                    (change) =>
                                      change.type === PendingAction.Create &&
                                      change.secretKey === draft.key &&
                                      change.secretValue === draft.value &&
                                      (change.secretComment ?? "") === draft.comment
                                  );
                                if (!pendingCreate || !singleVisibleEnv) return false;
                                removePendingChange(pendingCreate.id, "secret", {
                                  projectId,
                                  environment: singleVisibleEnv.slug,
                                  secretPath
                                });
                                return true;
                              }}
                              onPasteSecrets={(env) => {
                                overviewTelemetry.flow({
                                  action: "import",
                                  resourceType: "mixed",
                                  source: "paste",
                                  phase: "input-received",
                                  countBucket: overviewCountBucket(Object.keys(env).length)
                                });
                                setImportParsedSecrets(env);
                                setImportSecretsInitialStep("paste");
                                handlePopUpOpen("importSecrets");
                              }}
                              renderResourceTypeTrigger={(isDisabled) => (
                                <AddResourceButtons
                                  {...addResourceButtonsProps}
                                  isDisabled={isDisabled}
                                  variant="object-type"
                                />
                              )}
                              secretPath={secretPath}
                            />
                          )}
                        {quickAddedSecKeys.map((key) =>
                          renderSecretRow(key, overviewRowKey("quick-added-secret", key))
                        )}
                        {isSingleEnvView &&
                          sortableImportItems.map((imp, idx) => (
                            <SecretImportTableRow
                              key={overviewRowKey("import", imp.id)}
                              isExpanded={expandedResourceRows.has(
                                overviewRowKey("import", imp.id)
                              )}
                              onExpandedChange={(isExpanded) =>
                                setResourceRowExpanded(overviewRowKey("import", imp.id), isExpanded)
                              }
                              index={idx}
                              secretImport={imp}
                              importEnvSlug={imp.importEnv.slug}
                              importEnvName={imp.importEnv.name}
                              importPath={imp.importPath}
                              environments={visibleEnvs}
                              isSecretImportInEnv={isSecretImportInEnv}
                              getSecretImportByEnv={getSecretImportByEnv}
                              secretPath={secretPath}
                              searchFilter={searchFilter}
                              onDelete={(secretImport) =>
                                handlePopUpOpen("deleteSecretImport", secretImport)
                              }
                              importedSecrets={importedSecretsForRows}
                              isVisible={isSingleEnvSecretsVisible}
                              activityId={getTableRowActivityId("secret-import", imp.id)}
                              onActivityChange={handleTableRowActivityChange}
                            />
                          ))}
                        {!isSingleEnvView &&
                          secretImportNames.map(
                            ({ importEnvSlug, importEnvName, importPath }, index) => (
                              <SecretImportTableRow
                                key={overviewRowKey("import", importEnvSlug, importPath)}
                                isExpanded={expandedResourceRows.has(
                                  overviewRowKey("import", importEnvSlug, importPath)
                                )}
                                onExpandedChange={(isExpanded) =>
                                  setResourceRowExpanded(
                                    overviewRowKey("import", importEnvSlug, importPath),
                                    isExpanded
                                  )
                                }
                                index={index}
                                importEnvSlug={importEnvSlug}
                                importEnvName={importEnvName}
                                importPath={importPath}
                                environments={visibleEnvs}
                                isSecretImportInEnv={isSecretImportInEnv}
                                getSecretImportByEnv={getSecretImportByEnv}
                                secretPath={secretPath}
                                searchFilter={searchFilter}
                                onDelete={(secretImport) =>
                                  handlePopUpOpen("deleteSecretImport", secretImport)
                                }
                                importedSecrets={importedSecretsForRows}
                                isVisible={isSingleEnvSecretsVisible}
                                activityId={getTableRowActivityId(
                                  "secret-import",
                                  importEnvSlug,
                                  importPath
                                )}
                                onActivityChange={handleTableRowActivityChange}
                              />
                            )
                          )}
                        {mergedFolderNamesAndDescriptions.map(
                          (
                            { name: folderName, description, pendingAction: folderPendingAction },
                            index
                          ) => (
                            <FolderTableRow
                              folderName={folderName}
                              secretPath={secretPath}
                              isNavigationDisabled={isOverviewPending}
                              description={description}
                              isFolderPresentInEnv={isFolderPresentInEnv}
                              isSelected={
                                !hasPendingBatchChanges &&
                                Boolean(selectedEntries.folder[folderName])
                              }
                              onToggleFolderSelect={(_, isShiftKey) => {
                                if (!hasPendingBatchChanges)
                                  toggleSelectedEntry(EntryType.FOLDER, folderName, isShiftKey);
                              }}
                              environments={visibleEnvs}
                              key={overviewRowKey("folder", folderName, index)}
                              onClick={handleFolderClick}
                              onToggleFolderEdit={(name: string) =>
                                handlePopUpOpen("updateFolder", { name, description })
                              }
                              onToggleFolderMove={(name: string) => handleMoveFolder(name)}
                              onToggleFolderDelete={(name: string) =>
                                handlePopUpOpen("deleteFolder", { name })
                              }
                              onToggleFolderAccess={
                                isSingleEnvView ? handleFolderAccessOpen : undefined
                              }
                              canManageFolderAccess={canManageFolderAccessInRow(folderName)}
                              canEditFolder={canEditFolders}
                              canDeleteFolder={canDeleteFolders}
                              pendingAction={folderPendingAction}
                              onBatchRevert={handleBatchFolderRevert}
                              onPendingSave={handlePendingFolderSave}
                              isSelectionDisabled={hasPendingBatchChanges}
                            />
                          )
                        )}
                        {dynamicSecretNames.map((dynamicSecretName) => (
                          <DynamicSecretTableRow
                            dynamicSecretName={dynamicSecretName}
                            isDynamicSecretInEnv={isDynamicSecretPresentInEnv}
                            getDynamicSecretByName={getDynamicSecretByName}
                            getDynamicSecretStatusesByName={getDynamicSecretStatusesByName}
                            environments={visibleEnvs}
                            secretPath={secretPath}
                            key={overviewRowKey("dynamic-secret", dynamicSecretName)}
                            isExpanded={expandedResourceRows.has(
                              overviewRowKey("dynamic-secret", dynamicSecretName)
                            )}
                            onExpandedChange={(isExpanded) =>
                              setResourceRowExpanded(
                                overviewRowKey("dynamic-secret", dynamicSecretName),
                                isExpanded
                              )
                            }
                            onEdit={(dynamicSecret) =>
                              handlePopUpOpen("editDynamicSecret", dynamicSecret)
                            }
                            onViewLeases={(dynamicSecret) =>
                              handlePopUpOpen("dynamicSecretLeases", dynamicSecret)
                            }
                            onGenerateLease={(dynamicSecret) =>
                              handlePopUpOpen("createDynamicSecretLease", dynamicSecret)
                            }
                            onDelete={(dynamicSecret) =>
                              handlePopUpOpen("deleteDynamicSecret", dynamicSecret)
                            }
                            onForceDelete={(dynamicSecret) =>
                              handlePopUpOpen("deleteDynamicSecret", {
                                ...dynamicSecret,
                                isForced: true
                              })
                            }
                          />
                        ))}
                        {secretRotationNames.map((secretRotationName) => (
                          <SecretRotationTableRow
                            secretRotationName={secretRotationName}
                            isSecretRotationInEnv={isSecretRotationPresentInEnv}
                            environments={visibleEnvs}
                            getSecretRotationByName={getSecretRotationByName}
                            getSecretRotationStatusesByName={getSecretRotationStatusesByName}
                            key={overviewRowKey("secret-rotation", secretRotationName)}
                            isExpanded={expandedResourceRows.has(
                              overviewRowKey("secret-rotation", secretRotationName)
                            )}
                            onExpandedChange={(isExpanded) =>
                              setResourceRowExpanded(
                                overviewRowKey("secret-rotation", secretRotationName),
                                isExpanded
                              )
                            }
                            isSelected={Boolean(selectedEntries.secretRotation[secretRotationName])}
                            onToggleRotationSelect={(_, isShiftKey) =>
                              toggleSelectedEntry(
                                EntryType.SECRET_ROTATION,
                                secretRotationName,
                                isShiftKey
                              )
                            }
                            onEdit={(secretRotation) =>
                              handlePopUpOpen("editSecretRotation", secretRotation)
                            }
                            onRotate={(secretRotation) =>
                              handlePopUpOpen("rotateSecretRotation", secretRotation)
                            }
                            onReconcile={(secretRotation) =>
                              handlePopUpOpen("reconcileSecretRotation", secretRotation)
                            }
                            onViewGeneratedCredentials={(secretRotation) =>
                              handlePopUpOpen(
                                "viewSecretRotationGeneratedCredentials",
                                secretRotation
                              )
                            }
                            onDelete={(secretRotation) =>
                              handlePopUpOpen("deleteSecretRotation", secretRotation)
                            }
                            onCheckActiveCredentials={async (secretRotation) => {
                              await checkSecretRotationCredentials({
                                rotationId: secretRotation.id,
                                type: secretRotation.type
                              });
                              createNotification({
                                type: "success",
                                title: "Credentials verified",
                                text: `Successfully authenticated to ${SECRET_ROTATION_MAP[secretRotation.type].name} with the current rotated credentials for ${secretRotation.name}`
                              });
                            }}
                            activityId={getTableRowActivityId(
                              "secret-rotation",
                              secretRotationName
                            )}
                            onActivityChange={handleTableRowActivityChange}
                          />
                        ))}
                        {honeyTokenNames.map((honeyTokenName) => (
                          <HoneyTokenTableRow
                            honeyTokenName={honeyTokenName}
                            secretPath={secretPath}
                            isHoneyTokenInEnv={isHoneyTokenPresentInEnv}
                            environments={visibleEnvs}
                            getHoneyTokenByName={getHoneyTokenByName}
                            key={overviewRowKey("honey-token", honeyTokenName)}
                            isExpanded={expandedResourceRows.has(
                              overviewRowKey("honey-token", honeyTokenName)
                            )}
                            onExpandedChange={(isExpanded) =>
                              setResourceRowExpanded(
                                overviewRowKey("honey-token", honeyTokenName),
                                isExpanded
                              )
                            }
                            onEdit={(honeyToken) => handlePopUpOpen("editHoneyToken", honeyToken)}
                            onRevoke={(honeyToken) =>
                              handlePopUpOpen("revokeHoneyToken", honeyToken)
                            }
                            onDelete={(honeyToken) =>
                              handlePopUpOpen("deleteHoneyToken", honeyToken)
                            }
                            onViewDetails={(honeyToken) =>
                              setDetailsDrawerHoneyTokenId(honeyToken.id)
                            }
                          />
                        ))}
                        {proxiedServiceNames.map((proxiedServiceName) => (
                          <ProxiedServiceTableRow
                            key={overviewRowKey("proxied-service", proxiedServiceName)}
                            isExpanded={expandedResourceRows.has(
                              overviewRowKey("proxied-service", proxiedServiceName)
                            )}
                            onExpandedChange={(isExpanded) =>
                              setResourceRowExpanded(
                                overviewRowKey("proxied-service", proxiedServiceName),
                                isExpanded
                              )
                            }
                            proxiedServiceName={proxiedServiceName}
                            environments={visibleEnvs}
                            isProxiedServiceInEnv={isProxiedServicePresentInEnv}
                            getProxiedServiceByName={getProxiedServiceByName}
                            onEdit={(proxiedService) =>
                              handlePopUpOpen("editProxiedService", proxiedService)
                            }
                            onDelete={(proxiedService) =>
                              handlePopUpOpen("deleteProxiedService", proxiedService)
                            }
                          />
                        ))}
                        {sortedSecKeys.map((key) =>
                          renderSecretRow(key, overviewRowKey("secret", key))
                        )}
                        {tableView === "table" && (
                          <SecretNoAccessTableRow
                            environments={visibleEnvs}
                            count={Math.max(
                              (page * perPage > totalCount ? totalCount % perPage : perPage) -
                                (totalUniqueFoldersInPage || 0) -
                                (totalUniqueDynamicSecretsInPage || 0) -
                                (totalUniqueSecretsInPage || 0) -
                                (totalUniqueSecretImportsInPage || 0) -
                                (totalUniqueSecretRotationsInPage || 0) -
                                (totalUniqueHoneyTokensInPage || 0) -
                                (totalUniqueProxiedServicesInPage || 0),
                              0
                            )}
                          />
                        )}
                        {tableView === "table" && isTableEmpty && (
                          <TableEmptyRow
                            colSpan={visibleEnvs.length + 2}
                            onImportSecrets={(step) => {
                              overviewTelemetry.interaction({
                                action: "import-entry",
                                resourceType: "mixed",
                                source: "empty-state"
                              });
                              setImportSecretsInitialStep(step);
                              handlePopUpOpen("importSecrets");
                            }}
                            onAddSecret={() => {
                              overviewTelemetry.interaction({
                                action: "create-entry",
                                resourceType: "secret",
                                source: "empty-state"
                              });
                              handlePopUpOpen("addSecretsInAllEnvs");
                            }}
                          />
                        )}
                      </>
                    )}
                  </TableBody>
                </Table>
                <DragOverlay
                  tag="table"
                  className="w-full caption-bottom text-sm"
                  style={{ width: tableRef.current?.clientWidth }}
                >
                  {null}
                </DragOverlay>
              </DragDropProvider>
              {totalCount > 0 && (
                <Pagination
                  startAdornment={
                    <ResourceCount
                      dynamicSecretCount={totalDynamicSecretCount}
                      secretCount={totalSecretCount}
                      folderCount={totalFolderCount}
                      importCount={totalImportCount}
                      secretRotationCount={totalSecretRotationCount}
                      proxiedServiceCount={totalProxiedServiceCount}
                    />
                  }
                  count={totalCount}
                  page={page}
                  perPage={perPage}
                  onChangePage={(newPage) => {
                    overviewTelemetry.interaction({ action: "pagination", source: "header" });
                    setPage(newPage);
                  }}
                  onChangePerPage={handlePerPageChange}
                />
              )}
            </>
          )}
        </CardContent>
      </Card>
      <SelectionPanel
        secretPath={secretPath}
        selectedEntries={selectedEntries}
        resetSelectedEntries={resetSelectedEntries}
        keepSelectedEntries={keepSelectedEntries}
        importedBy={importedBy}
        secretsToDeleteKeys={secretsToDeleteKeys}
        usedBySecretSyncs={usedBySecretSyncs}
        visibleEnvs={visibleEnvs}
        isImportedSecretPresentInEnv={handleIsImportedSecretPresentInEnv}
        onCopySecrets={handleOpenCopySecrets}
      />
      <Sheet
        open={popUp.addSecretsInAllEnvs.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("addSecretsInAllEnvs", isOpen)}
      >
        <SheetContent
          className="flex h-full min-h-0 flex-col gap-y-0 overflow-hidden sm:max-w-lg"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            document.getElementById("create-secret-0-key")?.focus();
          }}
        >
          <SheetHeader className="border-b">
            <SheetTitle>Create Secret</SheetTitle>
          </SheetHeader>
          <CreateSecretForm
            secretPath={secretPath}
            defaultSelectedEnvs={filteredEnvs}
            onClose={() => handlePopUpClose("addSecretsInAllEnvs")}
            onSecretCreated={checkSecretsActivation}
            notifySecretsCreated={notifySecretsCreated}
            onUploadSecrets={(env) => {
              setImportParsedSecrets(env ?? null);
              handlePopUpClose("addSecretsInAllEnvs");
              handlePopUpOpen("importSecrets");
            }}
          />
        </SheetContent>
      </Sheet>
      <Dialog
        open={popUp.addFolder.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("addFolder", isOpen)}
      >
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Add Folder</DialogTitle>
            <DialogDescription>Add a new folder to organize your secrets.</DialogDescription>
          </DialogHeader>
          <FolderForm onCreateFolder={handleFolderCreate} />
        </DialogContent>
      </Dialog>
      <Dialog
        open={popUp.updateFolder.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("updateFolder", isOpen)}
      >
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Edit Folder</DialogTitle>
            <DialogDescription>Update the folder name and description.</DialogDescription>
          </DialogHeader>
          <FolderForm
            isEdit
            defaultFolderName={(popUp.updateFolder?.data as Pick<TSecretFolder, "name">)?.name}
            defaultDescription={
              (popUp.updateFolder?.data as Pick<TSecretFolder, "description">)?.description
            }
            onUpdateFolder={handleFolderUpdate}
            showDescriptionOverwriteWarning={visibleEnvs.length > 1}
          />
        </DialogContent>
      </Dialog>
      <CreateDynamicSecretForm
        isOpen={popUp.addDynamicSecret.isOpen}
        onToggle={(isOpen) => handlePopUpToggle("addDynamicSecret", isOpen)}
        projectSlug={projectSlug}
        environments={userAvailableDynamicSecretEnvs}
        secretPath={secretPath}
      />
      <Dialog
        open={popUp.dynamicSecretLeases.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("dynamicSecretLeases", isOpen)}
      >
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle className="flex min-w-0 items-center gap-2 pr-6">
              <span>Dynamic Secret Leases</span>
              {dynamicSecretLeaseData?.name && (
                <Badge variant="neutral" isTruncatable>
                  {dynamicSecretLeaseData.name}
                </Badge>
              )}
            </DialogTitle>
            <DialogDescription>Revoke or renew active leases.</DialogDescription>
          </DialogHeader>
          {dynamicSecretLeaseData && (
            <DynamicSecretLease
              dynamicSecret={dynamicSecretLeaseData}
              onClickNewLease={() =>
                handlePopUpOpen("createDynamicSecretLease", dynamicSecretLeaseData)
              }
              onClose={() => handlePopUpClose("dynamicSecretLeases")}
              projectSlug={projectSlug}
              key={dynamicSecretLeaseData.id}
              dynamicSecretName={dynamicSecretLeaseData.name}
              secretPath={secretPath}
              environment={dynamicSecretLeaseData.environment}
            />
          )}
        </DialogContent>
      </Dialog>
      <EditDynamicSecretForm
        isOpen={popUp.editDynamicSecret.isOpen}
        onToggle={(state) => handlePopUpToggle("editDynamicSecret", state)}
        projectSlug={projectSlug}
        dynamicSecretName={
          (popUp.editDynamicSecret?.data as TDynamicSecret & { environment: string })?.name
        }
        secretPath={secretPath}
        environment={
          (popUp.editDynamicSecret?.data as TDynamicSecret & { environment: string })?.environment
        }
      />
      <Dialog
        open={popUp.createDynamicSecretLease.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("createDynamicSecretLease", isOpen)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Provision Lease</DialogTitle>
            <DialogDescription>
              Generate temporary credentials from this dynamic secret.
            </DialogDescription>
          </DialogHeader>
          {dynamicSecretLeaseCreateData && (
            <DialogBody className="flex flex-col overflow-visible">
              <CreateDynamicSecretLease
                provider={dynamicSecretLeaseCreateData.type}
                onClose={() => handlePopUpClose("createDynamicSecretLease")}
                projectSlug={projectSlug}
                dynamicSecretName={dynamicSecretLeaseCreateData.name}
                secretPath={secretPath}
                environment={dynamicSecretLeaseCreateData.environment}
              />
            </DialogBody>
          )}
        </DialogContent>
      </Dialog>
      <AlertDialog
        isPending={deleteDynamicSecret.isPending}
        open={popUp.deleteDynamicSecret.isOpen}
        confirmationValue={dynamicSecretDeleteData?.name}
        onOpenChange={(isOpen) => {
          handlePopUpToggle("deleteDynamicSecret", isOpen);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogMedia>
              <TrashIcon />
            </AlertDialogMedia>
            <AlertDialogTitle>
              {dynamicSecretDeleteData?.isForced
                ? `Force Delete ${dynamicSecretDeleteData.name}?`
                : `Delete ${dynamicSecretDeleteData?.name ?? "Dynamic Secret"}?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {dynamicSecretDeleteData?.isForced
                ? "This removes the dynamic secret and its leases from Infisical without revoking them in the external provider. This cannot be undone."
                : "This deletes the dynamic secret configuration and revokes its active leases. This cannot be undone."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogConfirmationField
            inputProps={{
              placeholder: `Type ${dynamicSecretDeleteData?.name ?? "the dynamic secret name"} here`
            }}
            onConfirm={() => {
              handleDynamicSecretDelete().catch(() => undefined);
            }}
          />
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="danger"
              onClick={(event) => {
                event.preventDefault();
                handleDynamicSecretDelete().catch(() => undefined);
              }}
            >
              {dynamicSecretDeleteData?.isForced ? "Force Delete" : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog
        open={popUp.deleteSecretImport.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("deleteSecretImport", isOpen)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogMedia>
              <TrashIcon />
            </AlertDialogMedia>
            <AlertDialogTitle>Remove Secret Import</AlertDialogTitle>
            <AlertDialogDescription className="max-w-full overflow-hidden">
              This will unlink secrets imported from{" "}
              <span className="inline-block max-w-full truncate align-bottom text-foreground">
                {(popUp.deleteSecretImport?.data as TSecretImport)?.importEnv?.name}
              </span>
              . The source secrets will not be affected.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="danger" onClick={handleSecretImportDelete}>
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <CreateSecretImportForm
        environment={singleEnvSlug}
        projectId={projectId}
        secretPath={secretPath}
        isOpen={popUp.addSecretImport.isOpen}
        onClose={() => {
          handlePopUpClose("addSecretImport");
        }}
        onTogglePopUp={(isOpen) => {
          if (!isOpen) {
            handlePopUpClose("addSecretImport");
          }
        }}
        onUpgradePlan={() =>
          openUpgradeGate({
            intent: SecretImportReplicationUpgradeIntent
          })
        }
      />
      <CreateSecretSyncModal
        isOpen={popUp.addSecretSync.isOpen}
        initialFormData={
          isSingleEnvView && secretSyncSourceEnv
            ? { environment: secretSyncSourceEnv, secretPath }
            : undefined
        }
        initialFormDataIsDirty={false}
        startOnDestination={false}
        onOpenChange={(isOpen) => handlePopUpToggle("addSecretSync", isOpen)}
        onEnterpriseUpgrade={() =>
          openUpgradeGate({
            intent: EnterpriseSecretSyncsUpgradeIntent
          })
        }
      />
      {upgradeGate}
      <AddEnvironmentModal
        isOpen={popUp.createEnvironment.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("createEnvironment", isOpen)}
        onComplete={async () => {
          await queryClient.refetchQueries({
            queryKey: projectKeys.getProjectById(projectId)
          });
        }}
      />
      <CreateSecretRotationV2Modal
        secretPath={secretPath}
        environments={userAvailableSecretRotationEnvs}
        isOpen={popUp.addSecretRotation.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("addSecretRotation", isOpen)}
      />
      <CreateHoneyTokenModal
        secretPath={secretPath}
        environments={userAvailableEnvs}
        isOpen={popUp.addHoneyToken.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("addHoneyToken", isOpen)}
      />
      <AgentProxyMovedModal
        isOpen={popUp.addProxiedService.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("addProxiedService", isOpen)}
      />
      <EditProxiedServiceModal
        isOpen={popUp.editProxiedService.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("editProxiedService", isOpen)}
        proxiedService={popUp.editProxiedService.data as TDashboardProxiedService}
        projectId={projectId}
        existingNames={proxiedServiceNames}
      />
      <DeleteProxiedServiceModal
        isOpen={popUp.deleteProxiedService.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("deleteProxiedService", isOpen)}
        proxiedService={popUp.deleteProxiedService.data as TDashboardProxiedService}
      />
      <EditSecretRotationV2Modal
        isOpen={popUp.editSecretRotation.isOpen}
        secretRotation={popUp.editSecretRotation.data as TSecretRotationV2}
        onOpenChange={(isOpen) => handlePopUpToggle("editSecretRotation", isOpen)}
      />
      <RotateSecretRotationV2Modal
        isOpen={popUp.rotateSecretRotation.isOpen}
        secretRotation={popUp.rotateSecretRotation.data as TSecretRotationV2}
        onOpenChange={(isOpen) => handlePopUpToggle("rotateSecretRotation", isOpen)}
      />
      <ReconcileLocalAccountRotationModal
        isOpen={
          popUp.reconcileSecretRotation.isOpen &&
          ((popUp.reconcileSecretRotation.data as TSecretRotationV2)?.type ===
            SecretRotationV2.UnixLinuxLocalAccount ||
            (popUp.reconcileSecretRotation.data as TSecretRotationV2)?.type ===
              SecretRotationV2.WindowsLocalAccount ||
            (popUp.reconcileSecretRotation.data as TSecretRotationV2)?.type ===
              SecretRotationV2.HpIloLocalAccount)
        }
        secretRotation={popUp.reconcileSecretRotation.data as TSecretRotationV2}
        onOpenChange={(isOpen) => handlePopUpToggle("reconcileSecretRotation", isOpen)}
      />
      <ViewSecretRotationV2GeneratedCredentialsModal
        isOpen={popUp.viewSecretRotationGeneratedCredentials.isOpen}
        secretRotation={popUp.viewSecretRotationGeneratedCredentials.data as TSecretRotationV2}
        onOpenChange={(isOpen) =>
          handlePopUpToggle("viewSecretRotationGeneratedCredentials", isOpen)
        }
      />
      <DeleteSecretRotationV2Modal
        isOpen={popUp.deleteSecretRotation.isOpen}
        secretRotation={popUp.deleteSecretRotation.data as TSecretRotationV2}
        onOpenChange={(isOpen) => handlePopUpToggle("deleteSecretRotation", isOpen)}
      />
      <EditHoneyTokenModal
        secretPath={secretPath}
        isOpen={popUp.editHoneyToken.isOpen}
        honeyToken={popUp.editHoneyToken.data as TDashboardHoneyToken}
        onOpenChange={(isOpen) => handlePopUpToggle("editHoneyToken", isOpen)}
      />
      <RevokeHoneyTokenModal
        isOpen={popUp.revokeHoneyToken.isOpen}
        honeyToken={popUp.revokeHoneyToken.data as TDashboardHoneyToken}
        onOpenChange={(isOpen) => handlePopUpToggle("revokeHoneyToken", isOpen)}
      />
      <DeleteHoneyTokenModal
        isOpen={popUp.deleteHoneyToken.isOpen}
        honeyToken={popUp.deleteHoneyToken.data as TDashboardHoneyToken}
        onOpenChange={(isOpen) => handlePopUpToggle("deleteHoneyToken", isOpen)}
      />
      {commitHistoryEnv && (
        <CommitHistorySheet
          isOpen
          onOpenChange={(isOpen) => {
            if (!isOpen) setCommitHistoryEnv(null);
          }}
          projectId={projectId}
          environment={commitHistoryEnv.slug}
          environmentName={commitHistoryEnv.name}
          secretPath={secretPath}
        />
      )}
      <HoneyTokenDetailsDrawer
        projectId={projectId}
        honeyTokenId={detailsDrawerHoneyTokenId}
        onClose={() => {
          setDetailsDrawerHoneyTokenId(null);
          if (routerSearch.honeyTokenId) {
            navigate({ search: (prev) => ({ ...prev, honeyTokenId: undefined }), replace: true });
          }
        }}
      />
      <CopySecretsSheet
        projectId={projectId}
        isOpen={Boolean(copySecretsInvocation)}
        invocation={copySecretsInvocation}
        environments={copySecretsEnvironments}
        canCreateFoldersAt={canCreateFoldersAt}
        onCompleted={handleCopySecretsCompleted}
        onOpenChange={(isOpen) => {
          if (!isOpen)
            setCopySecretsInvocation((current) =>
              current === copySecretsInvocation ? null : current
            );
        }}
      />
      <ImportSecretsSheet
        isOpen={popUp.importSecrets.isOpen}
        onOpenChange={(isOpen) => {
          if (!isPopupCurrent("importSecrets")) return;
          handlePopUpToggle("importSecrets", isOpen);
          if (!isOpen) {
            setImportParsedSecrets(null);
            setImportSecretsInitialFile(null);
            setImportSecretsInitialStep("upload");
          }
        }}
        environments={userAvailableEnvs}
        projectId={projectId}
        secretPath={secretPath}
        initialParsedSecrets={importParsedSecrets}
        initialFile={importSecretsInitialFile}
        initialStep={importSecretsInitialStep}
        initialSelectedEnvironments={visibleEnvs}
        notifySecretsCreated={notifySecretsCreated}
        onComplete={(envSlugs) => {
          const visibleSlugs = new Set(visibleEnvs.map((e) => e.slug));
          const allTargetEnvsVisible = envSlugs.every((slug) => visibleSlugs.has(slug));

          if (!allTargetEnvsVisible) {
            const targetEnvs = userAvailableEnvs.filter((env) => envSlugs.includes(env.slug));
            if (targetEnvs.length) {
              setFilteredEnvs(targetEnvs);
            }
          }
        }}
      />
      <VaultSecretImportModal
        isOpen={popUp.importFromVault.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("importFromVault", isOpen)}
        appConnections={vaultAppConnections}
        destinationPath={secretPath}
        onImport={handleVaultImport}
      />
      {hasDopplerConnection && (
        <DopplerSecretImportModal
          isOpen={popUp.importFromDoppler.isOpen}
          onOpenChange={(isOpen) => handlePopUpToggle("importFromDoppler", isOpen)}
          connections={dopplerAppConnections}
          environment={singleEnvSlug}
          secretPath={secretPath}
          onImport={handleDopplerImport}
        />
      )}
      <AlertDialog
        open={popUp.deleteFolder.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("deleteFolder", isOpen)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogMedia>
              <TrashIcon />
            </AlertDialogMedia>
            <AlertDialogTitle>Delete Folder</AlertDialogTitle>
            <AlertDialogDescription>
              {subscription?.pitRecovery
                ? "This folder and all its contents will be removed. You can reverse this action by rolling back to a previous commit."
                : "This folder and all its contents will be removed. Rolling back to a previous commit isn't available on your current plan. Upgrade to enable this feature."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="danger" onClick={handleFolderDelete}>
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <MoveSecretsModal
        isOpen={popUp.moveFolder.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("moveFolder", isOpen)}
        environments={userAvailableEnvs}
        visibleEnvs={visibleEnvs}
        projectId={projectId}
        projectName={currentProject.name}
        projectSlug={projectSlug}
        sourceSecretPath={secretPath}
        secrets={{}}
        rotations={{}}
        folders={
          (popUp.moveFolder?.data as { folders: Record<string, Record<string, TSecretFolder>> })
            ?.folders ?? {}
        }
        onComplete={() => handlePopUpClose("moveFolder")}
      />
      {folderAccessTarget && (
        <FolderAccessSheet
          isOpen
          onOpenChange={(isOpen) => {
            if (!isOpen) setFolderAccessTarget(null);
          }}
          projectId={projectId}
          environmentSlug={folderAccessTarget.environmentSlug}
          folderPath={folderAccessTarget.folderPath}
          environmentName={
            userAvailableEnvs.find((env) => env.slug === folderAccessTarget.environmentSlug)
              ?.name ?? folderAccessTarget.environmentSlug
          }
          onManageInheritedAccess={(path) =>
            handleManageInheritedAccess(path, "overview_folder_row")
          }
          source="overview_folder_row"
        />
      )}
      {currentFolderAccessSource && (
        <FolderAccessSheet
          isOpen
          onOpenChange={(isOpen) => {
            if (!isOpen) setCurrentFolderAccessSource(null);
          }}
          projectId={projectId}
          environmentSlug={singleEnvSlug}
          folderPath={secretPath}
          environmentName={singleEnvName}
          onManageInheritedAccess={(path) =>
            handleManageInheritedAccess(path, currentFolderAccessSource)
          }
          source={currentFolderAccessSource}
        />
      )}
      <ConfirmationAlertDialog
        isOpen={popUp.deleteEnv.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("deleteEnv", isOpen)}
        title="Delete Environment"
        description={
          <>
            This will permanently delete the environment and all its secrets. This action cannot be
            undone.
          </>
        }
        confirmKey={(popUp.deleteEnv.data as { name?: string } | undefined)?.name ?? ""}
        confirmLabel="Delete Environment"
        isPending={isDeleteEnvironmentPending}
        onConfirm={handleDeleteEnvironment}
      />
      <AddShareSecretModal popUp={popUp} handlePopUpToggle={handlePopUpToggle} />
      {!!pathPolicies && pathPolicies.length > 0 && (
        <RequestAccessModal
          policies={policies}
          isOpen={popUp.requestAccess.isOpen}
          onOpenChange={() => {
            handlePopUpClose("requestAccess");
          }}
          selectedActions={popUp.requestAccess.data as ProjectPermissionActions[] | undefined}
          secretPath={secretPath}
          environment={singleEnvSlug}
        />
      )}
      <SecretsActivationNudge
        popUp={invitePopUp}
        handlePopUpToggle={handleInvitePopUpToggle}
        isLifted={hasPendingBatchChanges || hasSelectedEntries || unsavedEditsCount > 0}
      />
      {isSingleEnvView && singleVisibleEnv && (
        <CommitForm
          onCommit={async (changes, message) => {
            await savePendingChanges(changes, message, "bulk");
          }}
          environment={singleVisibleEnv.slug}
          projectId={projectId}
          secretPath={secretPath}
          isCommitting={isSavingPending}
          isReviewOpen={isReviewOpen}
          onReviewOpenChange={setIsReviewOpen}
        />
      )}
      {!isSingleEnvView && (
        <UnsavedEditsBar
          count={hasSelectedEntries ? 0 : unsavedEditsCount}
          isCommitting={isCommittingUnsavedEdits}
          portalContainer={layoutContainer}
          getChanges={getUnsavedChanges}
          onCommit={handleCommitUnsavedEdits}
          onDiscardAll={() => getUnsavedEdits().forEach((edit) => edit.discard())}
        />
      )}
    </div>
  );
};

export const OverviewPage = () => (
  <StoreProvider>
    <UnsavedEditsScope>
      <OverviewPageContent />
    </UnsavedEditsScope>
  </StoreProvider>
);
