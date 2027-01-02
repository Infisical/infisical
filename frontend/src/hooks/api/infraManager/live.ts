import { useEffect, useMemo } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { isAxiosError } from "axios";

import { apiRequest } from "@app/config/request";
import { useUser } from "@app/context";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import {
  useGitHubIacConnectionListBranches,
  useGitHubIacConnectionListRepositories
} from "@app/hooks/api/appConnections/github-iac";
import { useListAvailableAppConnections } from "@app/hooks/api/appConnections/queries";
import { gatewayPoolsQueryKeys } from "@app/hooks/api/gateway-pools/queries";
import { gatewaysQueryKeys } from "@app/hooks/api/gateways/queries";
import { useGetWorkspaceUsers } from "@app/hooks/api/projects/queries";
import { queryClient } from "@app/hooks/api/reactQuery";

import { isInfraRunActive } from "./display";
import { getInfraEngineLabel } from "./seed";
import {
  InfraChangeAction,
  InfraEngine,
  InfraRunKind,
  InfraRunStatus,
  InfraRunTrigger,
  InfraStateBackendType,
  InfraTriggerMode,
  InfraVariableCategory,
  InfraVcsProvider,
  TInfraAttributeChange,
  TInfraManagerActions,
  TInfraOutput,
  TInfraResource,
  TInfraResourceChange,
  TInfraRun,
  TInfraProject,
  TInfraScope,
  TInfraSettings,
  TInfraStack,
  TInfraStackRef,
  TInfraVariable
} from "./types";

type TApiLock =
  | { kind: "run"; runId: string; lockedAt: string }
  | { kind: "user"; userId: string; reason: string; lockedAt: string };

type TApiSettings = {
  projectId: string;
  gatewayId: string | null;
  gatewayPoolId: string | null;
};

type TApiRun = {
  id: string;
  projectId: string;
  status: InfraRunStatus;
  isWaitingToApply: boolean;
  kind: InfraRunKind;
  trigger: InfraRunTrigger;
  message: string;
  branch: string;
  commitSha: string;
  links: { commit: string | null; branch: string | null; pullRequest: string | null } | null;
  pullRequestNumber: number | null;
  createdByUserId: string | null;
  engine: InfraEngine;
  engineVersion: string;
  resourcesToAdd: number | null;
  resourcesToChange: number | null;
  resourcesToDestroy: number | null;
  errorMessage: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
};

type TApiStack = {
  id: string;
  name: string;
  description: string;
  engine: InfraEngine;
  engineVersion: string;
  customImage: string | null;
  customCommand: string | null;
  workingDirectory: string;
  autoApply: boolean;
  branch: string | null;
  triggerPaths: string[];
  lock: TApiLock | null;
  createdAt: string;
  latestRun: TApiRun | null;
};

type TApiVariable = {
  id: string;
  key: string;
  category: InfraVariableCategory;
  value: string | null;
  isSensitive: boolean;
  isHcl: boolean;
  description: string;
  updatedAt: string;
};

type TApiStateVersion = {
  id: string;
  runId: string | null;
  createdByUserId: string | null;
  resourceCount: number;
  sizeBytes: number;
  createdAt: string;
};

type TApiState = {
  version: TApiStateVersion;
  resources: Omit<TInfraResource, "updatedAt">[];
  outputs: TInfraOutput[];
};

type TApiVcsConnection = {
  appConnectionId: string;
  repository: string;
  branch: string;
  speculativePlansEnabled: boolean;
  postPlanComments: boolean;
};

type TPlanJson = {
  resource_changes_omitted?: number;
  output_changes?: {
    name: string;
    actions: string[];
    before: unknown;
    after: unknown;
    after_unknown: boolean;
    sensitive: boolean;
  }[];
  resource_changes?: {
    address: string;
    previous_address?: string;
    importing?: boolean;
    values_omitted?: boolean;
    type: string;
    provider_name?: string;
    action_reason?: string;
    replace_paths?: (string | number)[][];
    change: {
      actions: string[];
      before: Record<string, unknown> | null;
      after: Record<string, unknown> | null;
      after_unknown?: Record<string, unknown>;
      before_sensitive?: Record<string, unknown> | boolean;
      after_sensitive?: Record<string, unknown> | boolean;
    };
  }[];
};

const projectBase = (projectId: string) => `/api/v1/iac/projects/${projectId}`;
const stackBase = ({ projectId, stackId }: TInfraStackRef) =>
  `${projectBase(projectId)}/stacks/${stackId}`;
const scopeBase = ({ projectId, stackId }: TInfraScope) =>
  stackId ? stackBase({ projectId, stackId }) : projectBase(projectId);

export const infraManagerKeys = {
  project: (projectId: string) => ["infra-manager", projectId] as const,
  settings: (projectId: string) => [...infraManagerKeys.project(projectId), "settings"] as const,
  vcs: (projectId: string) => [...infraManagerKeys.project(projectId), "vcs"] as const,
  stacks: (projectId: string) => [...infraManagerKeys.project(projectId), "stacks"] as const,
  stack: ({ projectId, stackId }: TInfraStackRef) =>
    [...infraManagerKeys.stacks(projectId), stackId] as const,
  runs: (stack: TInfraStackRef) => [...infraManagerKeys.stack(stack), "runs"] as const,
  run: (stack: TInfraStackRef, runId: string) => [...infraManagerKeys.runs(stack), runId] as const,
  state: (stack: TInfraStackRef) => [...infraManagerKeys.stack(stack), "state"] as const,
  stateVersions: (stack: TInfraStackRef) =>
    [...infraManagerKeys.stack(stack), "state-versions"] as const,
  variables: ({ projectId, stackId }: TInfraScope) =>
    stackId
      ? ([...infraManagerKeys.stack({ projectId, stackId }), "variables"] as const)
      : ([...infraManagerKeys.project(projectId), "variables"] as const)
};

const ACTIVE_POLL_MS = 3000;
const IDLE_POLL_MS = 15000;
const PAGE_SIZE = 100;

const nextOffset = (pageCount: number, lastPageSize: number, totalCount: number) =>
  lastPageSize === PAGE_SIZE && pageCount * PAGE_SIZE < totalCount
    ? pageCount * PAGE_SIZE
    : undefined;

const uniqueById = <T extends { id: string }>(rows: T[]) => [
  ...new Map(rows.map((row) => [row.id, row])).values()
];

const errorMessage = (error: unknown) => {
  const message: unknown = isAxiosError(error) ? error.response?.data?.message : undefined;
  return typeof message === "string" && message
    ? message
    : "Couldn't load this project's infrastructure data. Try again.";
};

const STACK_NOT_FOUND = "This stack doesn't exist. It may have been deleted.";

const toVariable = (variable: TApiVariable): TInfraVariable => ({
  id: variable.id,
  key: variable.key,
  category: variable.category,
  value: variable.value ?? "",
  sensitive: variable.isSensitive,
  hcl: variable.isHcl,
  description: variable.description,
  updatedAt: variable.updatedAt
});

const fetchVariables = async (scope: TInfraScope) =>
  (await apiRequest.get<{ variables: TApiVariable[] }>(`${scopeBase(scope)}/variables`)).data
    .variables;

const stackPatch = (patch: Partial<TInfraSettings>) => {
  const body: Record<string, unknown> = {};
  if (patch.engine !== undefined) body.engine = patch.engine;
  if (patch.engineVersion !== undefined) body.engineVersion = patch.engineVersion;
  if (patch.customImage !== undefined) body.customImage = patch.customImage || null;
  if (patch.customCommand !== undefined) body.customCommand = patch.customCommand || null;
  if (patch.workingDirectory !== undefined) body.workingDirectory = patch.workingDirectory;
  if (patch.autoApply !== undefined) body.autoApply = patch.autoApply;
  if (patch.branch !== undefined) body.branch = patch.branch || null;
  if (patch.triggerPaths !== undefined || patch.triggerMode !== undefined) {
    body.triggerPaths = patch.triggerMode === InfraTriggerMode.Always ? [] : patch.triggerPaths;
  }
  return body;
};
// A role may read some subjects and not others: what it cannot read stays empty instead of failing every page.
const isForbidden = (error: unknown) => isAxiosError(error) && error.response?.status === 403;
const APPLY_LOG_MARKER = "Fetching source for apply...";

const display = (value: unknown) => {
  if (value === null || value === undefined) return null;
  return typeof value === "string" ? value : JSON.stringify(value);
};

const isMarked = (marks: Record<string, unknown> | boolean | undefined, key: string) => {
  if (typeof marks === "boolean") return marks;
  const mark = marks?.[key];
  return (
    mark === true || (typeof mark === "object" && mark !== null && Object.keys(mark).length > 0)
  );
};

const PLAN_ACTIONS: Record<string, InfraChangeAction> = {
  create: InfraChangeAction.Create,
  update: InfraChangeAction.Update,
  delete: InfraChangeAction.Delete,
  "delete,create": InfraChangeAction.Replace,
  "create,delete": InfraChangeAction.Replace
};

const PLAN_ACTION_REASONS: Record<string, string> = {
  replace_because_tainted: "Marked as tainted, so it is destroyed and created again",
  replace_because_cannot_update: "Cannot be updated in place",
  replace_by_request: "Replacement was requested for this run",
  replace_by_triggers: "A resource in its replace_triggered_by changed",
  delete_because_no_resource_config: "Removed from the configuration",
  delete_because_no_module: "Its module was removed from the configuration",
  delete_because_wrong_repetition:
    "The resource no longer uses count or for_each the way this instance needs",
  delete_because_count_index: "Its index is outside the resource's count",
  delete_because_each_key: "Its key is no longer in the resource's for_each",
  delete_because_no_move_target: "Moved to an address that is not in the configuration"
};

const pathLabel = (path: (string | number)[]) =>
  path.map((step, index) => (index === 0 ? step : `[${JSON.stringify(step)}]`)).join("");

const toInfraChangeReason = (reason: string | undefined, paths: (string | number)[][]) => {
  if (reason === "replace_because_cannot_update" && paths.length)
    return `${paths.map(pathLabel).join(", ")} cannot be updated in place`;
  return reason ? PLAN_ACTION_REASONS[reason] : undefined;
};

// An output that changes is listed beside the resources, addressed as `output.<name>`.
const toInfraOutputChanges = (plan: TPlanJson | null): TInfraResourceChange[] =>
  (plan?.output_changes ?? []).flatMap((output) => {
    const action = PLAN_ACTIONS[output.actions.join(",")];
    if (!action) return [];
    return [
      {
        address: `output.${output.name}`,
        type: "output",
        provider: "Output",
        action,
        attributes: [
          {
            key: "value",
            before: display(output.before),
            after: output.after_unknown ? "(known after apply)" : display(output.after),
            sensitive: output.sensitive
          }
        ]
      }
    ];
  });

const toInfraPlannedResources = (plan: TPlanJson | null): TInfraResourceChange[] =>
  (plan?.resource_changes ?? []).flatMap((resource) => {
    const moved: TInfraAttributeChange[] = resource.previous_address
      ? [
          {
            key: "address (moved)",
            before: resource.previous_address,
            after: resource.address,
            sensitive: false
          }
        ]
      : [];
    const forgotten = resource.change.actions.includes("forget");
    const stateOnly: TInfraAttributeChange[] = [
      ...moved,
      ...(resource.importing
        ? [{ key: "state", before: "not managed", after: "imported", sensitive: false }]
        : []),
      ...(forgotten
        ? [
            {
              key: "state",
              before: "managed",
              after: "removed from state, resource kept",
              sensitive: false
            }
          ]
        : [])
    ];
    // A move, import or removal from state with nothing else to change is still written by the apply.
    const action =
      PLAN_ACTIONS[resource.change.actions.filter((name) => name !== "forget").join(",")] ??
      (stateOnly.length ? InfraChangeAction.Update : undefined);
    if (!action) return [];
    const { before, after, after_unknown: unknown } = resource.change;
    const replacePaths = resource.replace_paths ?? [];
    const replacedBy = new Set(replacePaths.map((path) => String(path[0])));
    const keys = [
      ...new Set([
        ...Object.keys(before ?? {}),
        ...Object.keys(after ?? {}),
        ...Object.keys(unknown ?? {})
      ])
    ];
    const attributes = keys.flatMap((key): TInfraAttributeChange[] => {
      const sensitive =
        isMarked(resource.change.before_sensitive, key) ||
        isMarked(resource.change.after_sensitive, key);
      const beforeValue = display(before?.[key]);
      const afterValue = unknown?.[key] ? "(known after apply)" : display(after?.[key]);
      if (beforeValue === afterValue && !sensitive) return [];
      if (beforeValue === null && afterValue === null) return [];
      return [
        {
          key,
          before: beforeValue,
          after: afterValue,
          sensitive,
          ...(replacedBy.has(key) ? { forcesReplacement: true } : {})
        }
      ];
    });
    return [
      {
        address: resource.address,
        type: resource.type,
        provider: (resource.provider_name ?? "").split("/").slice(-2).join("/"),
        action,
        reason: toInfraChangeReason(resource.action_reason, replacePaths),
        attributes: [...moved, ...attributes]
      }
    ];
  });

export const toInfraResourceChanges = (plan: TPlanJson | null): TInfraResourceChange[] => [
  ...toInfraPlannedResources(plan),
  ...toInfraOutputChanges(plan)
];

type TRunDetail = {
  run: TApiRun;
  changes: ReturnType<typeof toInfraResourceChanges>;
  omissions: NonNullable<TInfraRun["planOmissions"]>;
  log: string;
  // The server has sent every log line of a run that has ended.
  isLogComplete: boolean;
  logCursor: string | null;
};

// `previous` is the last result for this run: its log is kept and only what was added since is downloaded.
const fetchRunDetail = async (
  stack: TInfraStackRef,
  runId: string,
  previous?: TRunDetail
): Promise<TRunDetail> => {
  const url = `${stackBase(stack)}/runs/${runId}`;
  const [{ data: detail }, { data: plan }] = await Promise.all([
    apiRequest.get<{ run: TApiRun }>(url),
    apiRequest.get<{ plan: TPlanJson | null }>(`${url}/plan`)
  ]);
  let text = previous?.log ?? "";
  let cursor: string | null = previous?.logCursor ?? null;
  let isLogComplete = false;
  // Each page is one chunk the executor uploaded; an absent next cursor means the end was reached.
  for (let page = 0; page < 500; page += 1) {
    const { data }: { data: { text: string; nextCursor: string | null; isComplete: boolean } } =
      // eslint-disable-next-line no-await-in-loop
      await apiRequest.get(`${url}/logs`, { params: cursor ? { cursor } : undefined });
    text += data.text;
    isLogComplete = data.isComplete;
    if (!data.nextCursor || data.nextCursor === cursor || !data.text) break;
    cursor = data.nextCursor;
  }
  return {
    run: detail.run,
    changes: toInfraResourceChanges(plan.plan),
    omissions: {
      changes: plan.plan?.resource_changes_omitted ?? 0,
      values: (plan.plan?.resource_changes ?? []).some((resource) => resource.values_omitted)
    },
    log: text,
    isLogComplete,
    logCursor: cursor
  };
};

const durationSeconds = (run: TApiRun) => {
  if (!run.startedAt) return 0;
  const end = run.finishedAt ? new Date(run.finishedAt).getTime() : Date.now();
  return Math.max(0, Math.round((end - new Date(run.startedAt).getTime()) / 1000));
};

const DEFAULT_SETTINGS: TInfraSettings = {
  engine: InfraEngine.OpenTofu,
  engineVersion: "",
  customImage: "",
  customCommand: "",
  executor: null,
  workingDirectory: "",
  branch: "",
  triggerMode: InfraTriggerMode.Always,
  triggerPaths: [],
  autoApply: false,
  autoApplyRunTriggers: false,
  vcs: null,
  stateBackend: {
    type: InfraStateBackendType.Managed,
    connectionId: "",
    connectionName: "",
    bucket: "",
    region: "",
    keyPrefix: "",
    retainVersions: 0
  },
  lock: null
};

export const useInfraRepositories = (connectionId: string) => {
  const { data, isPending, error } = useGitHubIacConnectionListRepositories(connectionId, {
    enabled: Boolean(connectionId)
  });
  return {
    data: data?.map(({ name }) => name),
    isPending: Boolean(connectionId) && isPending,
    error
  };
};

export const useInfraBranches = (connectionId: string, repository: string) => {
  const isEnabled = Boolean(connectionId && repository);
  const { data, isPending, error } = useGitHubIacConnectionListBranches(connectionId, repository, {
    enabled: isEnabled
  });
  return { data: data?.map(({ name }) => name), isPending: isEnabled && isPending, error };
};

// Listing a project's connections needs a project permission the organization's connections do not, so a member
// without it still gets the organization's.
export const useInfraAvailableConnections = (app: AppConnection, projectId: string) => {
  const withProject = useListAvailableAppConnections(app, projectId);
  // A failed refresh keeps the project's list it already has.
  const isProjectUnreadable = withProject.isError && !withProject.data;
  const orgOnly = useListAvailableAppConnections(app, undefined, { enabled: isProjectUnreadable });
  return isProjectUnreadable ? orgOnly : withProject;
};

const stacksQueryOptions = (projectId: string) => ({
  queryKey: infraManagerKeys.stacks(projectId),
  queryFn: async () =>
    (await apiRequest.get<{ stacks: TApiStack[] }>(`${projectBase(projectId)}/stacks`)).data.stacks
});

// For the navigation around a stack's pages, which needs its name and nothing else.
export const useInfraStackName = (projectId: string, stackId: string | null) =>
  useQuery({
    ...stacksQueryOptions(projectId),
    enabled: Boolean(projectId && stackId),
    select: (stacks) => stacks.find(({ id }) => id === stackId)?.name
  }).data;

export const useInfraProject = (
  projectId: string,
  stackId: string | null,
  detailRunId?: string
): TInfraProject => {
  const isStack = Boolean(stackId);
  const stackRef = useMemo(() => ({ projectId, stackId: stackId ?? "" }), [projectId, stackId]);

  const runsQuery = useInfiniteQuery({
    queryKey: infraManagerKeys.runs(stackRef),
    initialPageParam: 0,
    queryFn: async ({ pageParam }) =>
      (
        await apiRequest.get<{ runs: TApiRun[]; totalCount: number }>(
          `${stackBase(stackRef)}/runs`,
          { params: { limit: PAGE_SIZE, offset: pageParam } }
        )
      ).data,
    getNextPageParam: (last, pages) => nextOffset(pages.length, last.runs.length, last.totalCount),
    enabled: isStack,
    refetchInterval: (query) =>
      query.state.data?.pages.some((page) => page.runs.some(isInfraRunActive))
        ? ACTIVE_POLL_MS
        : IDLE_POLL_MS
  });
  // A run started while older pages load shifts every offset, so a run can arrive on two pages.
  const apiRuns = useMemo(
    () => uniqueById(runsQuery.data?.pages.flatMap((page) => page.runs) ?? []),
    [runsQuery.data]
  );
  const hasActiveRun = apiRuns.some(isInfraRunActive);
  const latestRunMark = apiRuns[0] ? `${apiRuns[0].id}:${apiRuns[0].status}` : "";

  const stacksQuery = useQuery({
    ...stacksQueryOptions(projectId),
    refetchInterval: (query) =>
      hasActiveRun ||
      query.state.data?.some(({ latestRun }) => latestRun && isInfraRunActive(latestRun))
        ? ACTIVE_POLL_MS
        : IDLE_POLL_MS
  });
  const settingsQuery = useQuery({
    queryKey: infraManagerKeys.settings(projectId),
    queryFn: async () =>
      (await apiRequest.get<{ settings: TApiSettings }>(`${projectBase(projectId)}/settings`)).data
        .settings
  });
  const projectVariablesQuery = useQuery({
    queryKey: infraManagerKeys.variables({ projectId, stackId: null }),
    queryFn: () => fetchVariables({ projectId, stackId: null })
  });
  const stackVariablesQuery = useQuery({
    queryKey: infraManagerKeys.variables(stackRef),
    queryFn: () => fetchVariables(stackRef),
    enabled: isStack
  });
  const stateQuery = useQuery({
    queryKey: infraManagerKeys.state(stackRef),
    queryFn: async () =>
      (await apiRequest.get<{ state: TApiState | null }>(`${stackBase(stackRef)}/state`)).data
        .state,
    enabled: isStack
  });
  const stateVersionsQuery = useInfiniteQuery({
    queryKey: infraManagerKeys.stateVersions(stackRef),
    initialPageParam: 0,
    queryFn: async ({ pageParam }) =>
      (
        await apiRequest.get<{ versions: TApiStateVersion[]; totalCount: number }>(
          `${stackBase(stackRef)}/state-versions`,
          { params: { limit: PAGE_SIZE, offset: pageParam } }
        )
      ).data,
    getNextPageParam: (last, pages) =>
      nextOffset(pages.length, last.versions.length, last.totalCount),
    enabled: isStack
  });
  const apiStateVersions = useMemo(
    () => uniqueById(stateVersionsQuery.data?.pages.flatMap((page) => page.versions) ?? []),
    [stateVersionsQuery.data]
  );
  const vcsQuery = useQuery({
    queryKey: infraManagerKeys.vcs(projectId),
    queryFn: async () =>
      (
        await apiRequest.get<{ connection: TApiVcsConnection | null }>(
          `${projectBase(projectId)}/vcs-connection`
        )
      ).data.connection
  });
  const detailQuery = useQuery({
    queryKey: infraManagerKeys.run(stackRef, detailRunId ?? ""),
    queryFn: () =>
      fetchRunDetail(
        stackRef,
        detailRunId as string,
        queryClient.getQueryData<TRunDetail>(infraManagerKeys.run(stackRef, detailRunId ?? ""))
      ),
    enabled: isStack && Boolean(detailRunId),
    refetchInterval: (query) => {
      const status = query.state.data?.run.status;
      if (!status || isInfraRunActive({ status })) return ACTIVE_POLL_MS;
      // Someone else can confirm or discard a run that waits for confirmation.
      if (status === InfraRunStatus.NeedsConfirmation) return IDLE_POLL_MS;
      // A replica can report the run ended before it has the run's last log lines.
      return query.state.data?.isLogComplete ? false : ACTIVE_POLL_MS;
    }
  });

  // A run that just finished may have written state and released the lock.
  useEffect(() => {
    if (!isStack || hasActiveRun) return undefined;
    // `latestRunMark` reruns this for a run that started and finished between two polls.
    queryClient.invalidateQueries({ queryKey: infraManagerKeys.state(stackRef) });
    queryClient.invalidateQueries({ queryKey: infraManagerKeys.stateVersions(stackRef) });
    queryClient.invalidateQueries({ queryKey: infraManagerKeys.stacks(projectId), exact: true });
    return undefined;
  }, [isStack, hasActiveRun, latestRunMark, projectId, stackRef]);

  const { user: caller } = useUser();
  const { data: members, isError: isMembersUnavailable } = useGetWorkspaceUsers(projectId);
  const { data: gateways } = useQuery(gatewaysQueryKeys.listAll());
  const { data: pools } = useQuery(gatewayPoolsQueryKeys.list());
  const { data: connections } = useInfraAvailableConnections(AppConnection.GitHubIac, projectId);

  const failed = [
    stacksQuery,
    settingsQuery,
    runsQuery,
    projectVariablesQuery,
    stackVariablesQuery,
    stateQuery,
    stateVersionsQuery,
    vcsQuery,
    detailQuery
  ].find((query) => query.isError && !isForbidden(query.error));
  const isStackMissing =
    isStack && Boolean(stacksQuery.data) && !stacksQuery.data?.some(({ id }) => id === stackId);
  let loadError = failed ? errorMessage(failed.error) : null;
  if (isStackMissing) loadError = STACK_NOT_FOUND;
  const failedSettings = [stacksQuery, settingsQuery, vcsQuery].find(
    (query) => query.isLoadingError
  );
  let settingsLoadError = failedSettings ? errorMessage(failedSettings.error) : null;
  if (isStackMissing) settingsLoadError = STACK_NOT_FOUND;
  const { fetchNextPage: fetchMoreRuns, isFetchingNextPage: isLoadingMoreRuns } = runsQuery;
  const hasMoreRuns = runsQuery.hasNextPage;
  const { fetchNextPage: fetchMoreStateVersions, isFetchingNextPage: isLoadingMoreStateVersions } =
    stateVersionsQuery;
  const hasMoreStateVersions = stateVersionsQuery.hasNextPage;

  return useMemo(() => {
    const apiSettings = settingsQuery.data;
    const userName = (userId: string | null, fallback: string) => {
      if (!userId) return fallback;
      const member = members?.find(({ user }) => user.id === userId)?.user;
      // Without permission to list members nobody can be looked up, which says nothing about this user.
      if (!member) return isMembersUnavailable ? "A member" : "A former member";
      return member.email || member.username;
    };

    let executor: TInfraSettings["executor"] = null;
    if (apiSettings?.gatewayPoolId) {
      executor = {
        gatewayId: null,
        gatewayPoolId: apiSettings.gatewayPoolId,
        name: pools?.find((pool) => pool.id === apiSettings.gatewayPoolId)?.name ?? "Gateway pool"
      };
    } else if (apiSettings?.gatewayId) {
      executor = {
        gatewayId: apiSettings.gatewayId,
        gatewayPoolId: null,
        name: gateways?.find((gateway) => gateway.id === apiSettings.gatewayId)?.name ?? "Gateway"
      };
    }

    const toRun = (run: TApiRun): TInfraRun => ({
      id: run.id,
      projectId: run.projectId,
      message: run.message,
      status: run.status,
      isWaitingToApply: run.isWaitingToApply,
      kind: run.kind,
      trigger: run.trigger,
      createdAt: run.createdAt,
      createdBy: userName(run.createdByUserId, "GitHub"),
      branch: run.branch,
      commitSha: run.commitSha.slice(0, 7),
      links: run.links
        ? {
            commit: run.links.commit ?? undefined,
            branch: run.links.branch ?? undefined,
            pullRequest: run.links.pullRequest ?? undefined
          }
        : undefined,
      pullRequestNumber: run.pullRequestNumber ?? undefined,
      durationSeconds: durationSeconds(run),
      executorName: executor?.name ?? "",
      engineLabel: getInfraEngineLabel({ ...DEFAULT_SETTINGS, ...run, customImage: "" }),
      resourceChanges: [],
      planPending: true,
      changeCounts:
        run.resourcesToAdd === null
          ? undefined
          : {
              add: run.resourcesToAdd,
              change: run.resourcesToChange ?? 0,
              destroy: run.resourcesToDestroy ?? 0
            },
      planLog: "",
      errorMessage: run.errorMessage ?? undefined
    });

    const vcs = vcsQuery.data;
    const toStack = (stack: TApiStack): TInfraStack => ({
      id: stack.id,
      name: stack.name,
      description: stack.description,
      engineLabel: getInfraEngineLabel({ ...stack, customImage: stack.customImage ?? "" }),
      workingDirectory: stack.workingDirectory,
      branch: stack.branch ?? vcs?.branch ?? "",
      isBranchInherited: !stack.branch,
      triggerPaths: stack.triggerPaths,
      isLocked: Boolean(stack.lock),
      latestRun: stack.latestRun ? toRun(stack.latestRun) : null,
      createdAt: stack.createdAt
    });
    const apiStack = stacksQuery.data?.find(({ id }) => id === stackId);

    let lock: TInfraSettings["lock"] = null;
    if (apiStack?.lock?.kind === "run") {
      lock = {
        heldBy: "run",
        runId: apiStack.lock.runId,
        lockedBy: `Run ${apiStack.lock.runId.slice(0, 8)}`,
        lockedAt: apiStack.lock.lockedAt,
        reason: "Held while the run is in progress"
      };
    } else if (apiStack?.lock?.kind === "user") {
      lock = {
        heldBy: apiStack.lock.userId === caller?.id ? "caller" : "member",
        lockedBy: userName(apiStack.lock.userId, "A member"),
        lockedAt: apiStack.lock.lockedAt,
        reason: apiStack.lock.reason
      };
    }

    const settings: TInfraSettings = {
      ...DEFAULT_SETTINGS,
      ...(apiStack
        ? {
            engine: apiStack.engine,
            engineVersion: apiStack.engineVersion,
            customImage: apiStack.customImage ?? "",
            customCommand: apiStack.customCommand ?? "",
            workingDirectory: apiStack.workingDirectory,
            branch: apiStack.branch ?? "",
            triggerMode: apiStack.triggerPaths.length
              ? InfraTriggerMode.Paths
              : InfraTriggerMode.Always,
            triggerPaths: apiStack.triggerPaths,
            autoApply: apiStack.autoApply
          }
        : {}),
      executor,
      lock,
      vcs: vcs
        ? {
            provider: InfraVcsProvider.GitHub,
            connectionId: vcs.appConnectionId,
            connectionName:
              connections?.find((connection) => connection.id === vcs.appConnectionId)?.name ??
              "GitHub connection",
            repository: vcs.repository,
            branch: vcs.branch,
            speculativePlansEnabled: vcs.speculativePlansEnabled,
            postPlanComments: vcs.postPlanComments
          }
        : null
    };

    let runs = apiRuns.map(toRun);
    const detail = detailQuery.data;
    if (detail) {
      const [planLog, applyLog] = detail.log.split(APPLY_LOG_MARKER);
      const detailed: TInfraRun = {
        ...toRun(detail.run),
        resourceChanges: detail.changes,
        planOmissions: detail.omissions,
        planPending: false,
        planLog,
        applyLog: applyLog === undefined ? undefined : APPLY_LOG_MARKER + applyLog,
        isLogComplete: detail.isLogComplete
      };
      runs = runs.some((run) => run.id === detailed.id)
        ? runs.map((run) => (run.id === detailed.id ? detailed : run))
        : [detailed, ...runs];
    }

    const stacks = (stacksQuery.data ?? []).map(toStack);
    const projectVariables = (projectVariablesQuery.data ?? []).map(toVariable);
    const stackVariables = (stackVariablesQuery.data ?? []).map(toVariable);
    const state = stateQuery.data;
    return {
      projectId,
      stackId,
      stack: stacks.find(({ id }) => id === stackId) ?? null,
      stacks,
      isPending:
        stacksQuery.isPending ||
        settingsQuery.isPending ||
        vcsQuery.isPending ||
        (isStack && runsQuery.isPending) ||
        (isStack && Boolean(detailRunId) && detailQuery.isPending),
      loadError,
      settingsLoadError,
      runs,
      hasMoreRuns,
      isLoadingMoreRuns,
      loadMoreRuns: () => {
        fetchMoreRuns();
      },
      hasMoreStateVersions,
      isLoadingMoreStateVersions,
      loadMoreStateVersions: () => {
        fetchMoreStateVersions();
      },
      stateVersions: apiStateVersions.map((version) => ({
        id: version.id,
        createdAt: version.createdAt,
        createdBy: userName(version.createdByUserId, version.runId ? "Run" : "Import"),
        runId: version.runId ?? undefined,
        resourceCount: version.resourceCount,
        sizeBytes: version.sizeBytes
      })),
      resources: (state?.resources ?? []).map((resource) => ({
        ...resource,
        updatedAt: state?.version.createdAt ?? ""
      })),
      resourceCount: state?.version.resourceCount,
      outputs: state?.outputs ?? [],
      variables: isStack ? stackVariables : projectVariables,
      inheritedVariables: isStack
        ? projectVariables.map((variable) => ({
            ...variable,
            isOverridden: stackVariables.some(
              (own) => own.category === variable.category && own.key === variable.key
            )
          }))
        : [],
      credentials: [],
      settings
    };
  }, [
    projectId,
    stackId,
    isStack,
    detailRunId,
    stacksQuery.data,
    stacksQuery.isPending,
    settingsQuery.data,
    settingsQuery.isPending,
    apiRuns,
    runsQuery.isPending,
    loadError,
    settingsLoadError,
    hasMoreRuns,
    isLoadingMoreRuns,
    fetchMoreRuns,
    hasMoreStateVersions,
    isLoadingMoreStateVersions,
    fetchMoreStateVersions,
    isMembersUnavailable,
    caller?.id,
    detailQuery.data,
    detailQuery.isPending,
    projectVariablesQuery.data,
    stackVariablesQuery.data,
    stateQuery.data,
    apiStateVersions,
    vcsQuery.data,
    vcsQuery.isPending,
    members,
    gateways,
    pools,
    connections
  ]);
};

const refresh = (projectId: string) =>
  queryClient.invalidateQueries({ queryKey: infraManagerKeys.project(projectId) });

const runAction = async (stack: TInfraStackRef, runId: string, action: string) => {
  await apiRequest.post(`${stackBase(stack)}/runs/${runId}/${action}`, {});
  await refresh(stack.projectId);
};

export const infraManagerActions: TInfraManagerActions = {
  createStack: async (projectId, { name, description }) => {
    const { data } = await apiRequest.post<{ stack: TApiStack }>(
      `${projectBase(projectId)}/stacks`,
      { name, description }
    );
    await refresh(projectId);
    // The list is read from a replica, which may not have the new stack yet. Its page must not report it missing.
    queryClient.setQueryData<TApiStack[]>(infraManagerKeys.stacks(projectId), (stacks) =>
      stacks && !stacks.some(({ id }) => id === data.stack.id)
        ? [...stacks, { ...data.stack, latestRun: null }]
        : stacks
    );
    return { id: data.stack.id };
  },
  updateStack: async (stack, patch) => {
    await apiRequest.patch(stackBase(stack), patch);
    await refresh(stack.projectId);
  },
  deleteStack: async (stack) => {
    await apiRequest.delete(stackBase(stack));
    // The page that deleted the stack is still mounted on it, so refetching its queries would 404.
    await queryClient.invalidateQueries({
      queryKey: infraManagerKeys.stacks(stack.projectId),
      exact: true
    });
    queryClient.removeQueries({ queryKey: infraManagerKeys.stack(stack) });
  },
  startRun: async ({ projectId, stackId, message, kind }) => {
    const { data } = await apiRequest.post<{ run: TApiRun }>(
      `${stackBase({ projectId, stackId })}/runs`,
      { kind, message: message || undefined }
    );
    await refresh(projectId);
    return { id: data.run.id } as TInfraRun;
  },
  confirmRun: (stack, runId) => runAction(stack, runId, "confirm"),
  discardRun: (stack, runId) => runAction(stack, runId, "discard"),
  cancelRun: (stack, runId) => runAction(stack, runId, "cancel"),
  retryRun: async (stack, runId) => {
    const { data } = await apiRequest.post<{ run: TApiRun }>(
      `${stackBase(stack)}/runs/${runId}/retry`,
      {}
    );
    await refresh(stack.projectId);
    return { id: data.run.id } as TInfraRun;
  },
  lock: async (stack, _lockedBy, reason) => {
    await apiRequest.post(`${stackBase(stack)}/state/lock`, { reason });
    await refresh(stack.projectId);
  },
  unlock: async (stack, { force }) => {
    await apiRequest.post(`${stackBase(stack)}/state/unlock`, { force });
    await refresh(stack.projectId);
  },
  importState: async (stack, file) => {
    // Sent as the file's own bytes: the server stores exactly what it receives.
    await apiRequest.post(`${stackBase(stack)}/state-versions`, file, {
      headers: { "Content-Type": "application/json" },
      transformRequest: (data) => data
    });
    await refresh(stack.projectId);
  },
  upsertVariable: async (scope, variable) => {
    const body = {
      key: variable.key,
      category: variable.category,
      isSensitive: variable.sensitive,
      isHcl: variable.hcl,
      description: variable.description
    };
    if (variable.id) {
      // A sensitive value is never sent back to the browser, so an empty one means "keep what is stored".
      const keepsValue = variable.sensitive && variable.value === "";
      await apiRequest.patch(`${scopeBase(scope)}/variables/${variable.id}`, {
        ...body,
        ...(keepsValue ? {} : { value: variable.value })
      });
    } else {
      await apiRequest.post(`${scopeBase(scope)}/variables`, { ...body, value: variable.value });
    }
    await refresh(scope.projectId);
  },
  deleteVariable: async (scope, variableId) => {
    await apiRequest.delete(`${scopeBase(scope)}/variables/${variableId}`);
    await refresh(scope.projectId);
  },
  updateSettings: async ({ projectId, stackId }, patch) => {
    const { vcs, executor } = patch;
    if (vcs === null) await apiRequest.delete(`${projectBase(projectId)}/vcs-connection`);
    if (vcs) {
      await apiRequest.put(`${projectBase(projectId)}/vcs-connection`, {
        appConnectionId: vcs.connectionId,
        repository: vcs.repository,
        branch: vcs.branch,
        speculativePlansEnabled: vcs.speculativePlansEnabled,
        postPlanComments: vcs.postPlanComments
      });
    }
    if (executor !== undefined) {
      await apiRequest.patch(`${projectBase(projectId)}/settings`, {
        gatewayId: executor?.gatewayPoolId ? null : (executor?.gatewayId ?? null),
        gatewayPoolId: executor?.gatewayPoolId ?? null
      });
    }
    const stack = stackPatch(patch);
    if (stackId && Object.keys(stack).length) {
      await apiRequest.patch(stackBase({ projectId, stackId }), stack);
    }
    await refresh(projectId);
  }
};
