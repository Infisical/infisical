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
  TInfraSettings,
  TInfraProject
} from "./types";

type TApiLock =
  | { kind: "run"; runId: string; lockedAt: string }
  | { kind: "user"; userId: string; reason: string; lockedAt: string };

type TApiSettings = {
  projectId: string;
  engine: InfraEngine;
  engineVersion: string;
  customImage: string | null;
  customCommand: string | null;
  workingDirectory: string;
  autoApply: boolean;
  gatewayId: string | null;
  gatewayPoolId: string | null;
  lock: TApiLock | null;
};

type TApiRun = {
  id: string;
  projectId: string;
  status: InfraRunStatus;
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
  triggerPaths: string[];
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

const base = (projectId: string) => `/api/v1/iac/projects/${projectId}`;

export const infraManagerKeys = {
  project: (projectId: string) => ["infra-manager", projectId] as const,
  settings: (projectId: string) => [...infraManagerKeys.project(projectId), "settings"] as const,
  runs: (projectId: string) => [...infraManagerKeys.project(projectId), "runs"] as const,
  run: (projectId: string, runId: string) => [...infraManagerKeys.runs(projectId), runId] as const,
  variables: (projectId: string) => [...infraManagerKeys.project(projectId), "variables"] as const,
  state: (projectId: string) => [...infraManagerKeys.project(projectId), "state"] as const,
  stateVersions: (projectId: string) =>
    [...infraManagerKeys.project(projectId), "state-versions"] as const,
  vcs: (projectId: string) => [...infraManagerKeys.project(projectId), "vcs"] as const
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
      return [{ key, before: beforeValue, after: afterValue, sensitive }];
    });
    return [
      {
        address: resource.address,
        type: resource.type,
        provider: (resource.provider_name ?? "").split("/").slice(-2).join("/"),
        action,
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
  projectId: string,
  runId: string,
  previous?: TRunDetail
): Promise<TRunDetail> => {
  const url = `${base(projectId)}/runs/${runId}`;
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

export const useInfraProject = (projectId: string, detailRunId?: string): TInfraProject => {
  const runsQuery = useInfiniteQuery({
    queryKey: infraManagerKeys.runs(projectId),
    initialPageParam: 0,
    queryFn: async ({ pageParam }) =>
      (
        await apiRequest.get<{ runs: TApiRun[]; totalCount: number }>(`${base(projectId)}/runs`, {
          params: { limit: PAGE_SIZE, offset: pageParam }
        })
      ).data,
    getNextPageParam: (last, pages) => nextOffset(pages.length, last.runs.length, last.totalCount),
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
  const activePoll = hasActiveRun ? ACTIVE_POLL_MS : false;

  const settingsQuery = useQuery({
    queryKey: infraManagerKeys.settings(projectId),
    queryFn: async () =>
      (await apiRequest.get<{ settings: TApiSettings }>(`${base(projectId)}/settings`)).data
        .settings,
    refetchInterval: activePoll
  });
  const variablesQuery = useQuery({
    queryKey: infraManagerKeys.variables(projectId),
    queryFn: async () =>
      (await apiRequest.get<{ variables: TApiVariable[] }>(`${base(projectId)}/variables`)).data
        .variables
  });
  const stateQuery = useQuery({
    queryKey: infraManagerKeys.state(projectId),
    queryFn: async () =>
      (await apiRequest.get<{ state: TApiState | null }>(`${base(projectId)}/state`)).data.state
  });
  const stateVersionsQuery = useInfiniteQuery({
    queryKey: infraManagerKeys.stateVersions(projectId),
    initialPageParam: 0,
    queryFn: async ({ pageParam }) =>
      (
        await apiRequest.get<{ versions: TApiStateVersion[]; totalCount: number }>(
          `${base(projectId)}/state-versions`,
          { params: { limit: PAGE_SIZE, offset: pageParam } }
        )
      ).data,
    getNextPageParam: (last, pages) =>
      nextOffset(pages.length, last.versions.length, last.totalCount)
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
          `${base(projectId)}/vcs-connection`
        )
      ).data.connection
  });
  const detailQuery = useQuery({
    queryKey: infraManagerKeys.run(projectId, detailRunId ?? ""),
    queryFn: () =>
      fetchRunDetail(
        projectId,
        detailRunId as string,
        queryClient.getQueryData<TRunDetail>(infraManagerKeys.run(projectId, detailRunId ?? ""))
      ),
    enabled: Boolean(detailRunId),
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
    if (hasActiveRun) return undefined;
    // `latestRunMark` reruns this for a run that started and finished between two polls.
    queryClient.invalidateQueries({ queryKey: infraManagerKeys.state(projectId) });
    queryClient.invalidateQueries({ queryKey: infraManagerKeys.stateVersions(projectId) });
    queryClient.invalidateQueries({ queryKey: infraManagerKeys.settings(projectId) });
    return undefined;
  }, [hasActiveRun, latestRunMark, projectId]);

  const { user: caller } = useUser();
  const { data: members, isError: isMembersUnavailable } = useGetWorkspaceUsers(projectId);
  const { data: gateways } = useQuery(gatewaysQueryKeys.listAll());
  const { data: pools } = useQuery(gatewayPoolsQueryKeys.list());
  const { data: connections } = useInfraAvailableConnections(AppConnection.GitHubIac, projectId);

  const failed = [
    settingsQuery,
    runsQuery,
    variablesQuery,
    stateQuery,
    stateVersionsQuery,
    vcsQuery,
    detailQuery
  ].find((query) => query.isError && !isForbidden(query.error));
  const loadError = failed ? errorMessage(failed.error) : null;
  const failedSettings = [settingsQuery, vcsQuery].find((query) => query.isLoadingError);
  const settingsLoadError = failedSettings ? errorMessage(failedSettings.error) : null;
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

    let lock: TInfraSettings["lock"] = null;
    if (apiSettings?.lock?.kind === "run") {
      lock = {
        heldBy: "run",
        lockedBy: `Run ${apiSettings.lock.runId.slice(0, 8)}`,
        lockedAt: apiSettings.lock.lockedAt,
        reason: "Held while the run is in progress"
      };
    } else if (apiSettings?.lock?.kind === "user") {
      lock = {
        heldBy: apiSettings.lock.userId === caller?.id ? "caller" : "member",
        lockedBy: userName(apiSettings.lock.userId, "A member"),
        lockedAt: apiSettings.lock.lockedAt,
        reason: apiSettings.lock.reason
      };
    }

    const vcs = vcsQuery.data;
    const settings: TInfraSettings = apiSettings
      ? {
          ...DEFAULT_SETTINGS,
          engine: apiSettings.engine,
          engineVersion: apiSettings.engineVersion,
          customImage: apiSettings.customImage ?? "",
          customCommand: apiSettings.customCommand ?? "",
          workingDirectory: apiSettings.workingDirectory,
          autoApply: apiSettings.autoApply,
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
                triggerMode: vcs.triggerPaths.length
                  ? InfraTriggerMode.Paths
                  : InfraTriggerMode.Always,
                triggerPaths: vcs.triggerPaths,
                tagPattern: "",
                speculativePlansEnabled: vcs.speculativePlansEnabled,
                postPlanComments: vcs.postPlanComments
              }
            : null
        }
      : DEFAULT_SETTINGS;

    const toRun = (run: TApiRun): TInfraRun => ({
      id: run.id,
      projectId: run.projectId,
      message: run.message,
      status: run.status,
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
        applyLog: applyLog === undefined ? undefined : APPLY_LOG_MARKER + applyLog
      };
      runs = runs.some((run) => run.id === detailed.id)
        ? runs.map((run) => (run.id === detailed.id ? detailed : run))
        : [detailed, ...runs];
    }

    const state = stateQuery.data;
    return {
      projectId,
      isPending:
        settingsQuery.isPending ||
        vcsQuery.isPending ||
        runsQuery.isPending ||
        (Boolean(detailRunId) && detailQuery.isPending),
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
      variables: (variablesQuery.data ?? []).map((variable) => ({
        id: variable.id,
        key: variable.key,
        category: variable.category,
        value: variable.value ?? "",
        sensitive: variable.isSensitive,
        hcl: variable.isHcl,
        description: variable.description,
        updatedAt: variable.updatedAt
      })),
      credentials: [],
      settings
    };
  }, [
    projectId,
    detailRunId,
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
    variablesQuery.data,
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

const runAction = async (projectId: string, runId: string, action: string) => {
  await apiRequest.post(`${base(projectId)}/runs/${runId}/${action}`, {});
  await refresh(projectId);
};

export const infraManagerActions: TInfraManagerActions = {
  startRun: async ({ projectId, message, kind }) => {
    const { data } = await apiRequest.post<{ run: TApiRun }>(`${base(projectId)}/runs`, {
      kind,
      message: message || undefined
    });
    await refresh(projectId);
    return { id: data.run.id } as TInfraRun;
  },
  confirmRun: (projectId, runId) => runAction(projectId, runId, "confirm"),
  discardRun: (projectId, runId) => runAction(projectId, runId, "discard"),
  cancelRun: (projectId, runId) => runAction(projectId, runId, "cancel"),
  retryRun: async (projectId, runId) => {
    const { data } = await apiRequest.post<{ run: TApiRun }>(
      `${base(projectId)}/runs/${runId}/retry`,
      {}
    );
    await refresh(projectId);
    return { id: data.run.id } as TInfraRun;
  },
  lock: async (projectId, _lockedBy, reason) => {
    await apiRequest.post(`${base(projectId)}/state/lock`, { reason });
    await refresh(projectId);
  },
  unlock: async (projectId, { force }) => {
    await apiRequest.post(`${base(projectId)}/state/unlock`, { force });
    await refresh(projectId);
  },
  importState: async (projectId, file) => {
    // Sent as the file's own bytes: the server stores exactly what it receives.
    await apiRequest.post(`${base(projectId)}/state-versions`, file, {
      headers: { "Content-Type": "application/json" },
      transformRequest: (data) => data
    });
    await refresh(projectId);
  },
  upsertVariable: async (projectId, variable) => {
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
      await apiRequest.patch(`${base(projectId)}/variables/${variable.id}`, {
        ...body,
        ...(keepsValue ? {} : { value: variable.value })
      });
    } else {
      await apiRequest.post(`${base(projectId)}/variables`, { ...body, value: variable.value });
    }
    await refresh(projectId);
  },
  deleteVariable: async (projectId, variableId) => {
    await apiRequest.delete(`${base(projectId)}/variables/${variableId}`);
    await refresh(projectId);
  },
  updateSettings: async (projectId, patch) => {
    const { vcs, executor, lock: _lock, stateBackend: _backend, ...rest } = patch;
    const settingsPatch: Record<string, unknown> = {};
    if (rest.engine !== undefined) settingsPatch.engine = rest.engine;
    if (rest.engineVersion !== undefined) settingsPatch.engineVersion = rest.engineVersion;
    if (rest.customImage !== undefined) settingsPatch.customImage = rest.customImage || null;
    if (rest.customCommand !== undefined) settingsPatch.customCommand = rest.customCommand || null;
    if (rest.workingDirectory !== undefined) settingsPatch.workingDirectory = rest.workingDirectory;
    if (rest.autoApply !== undefined) settingsPatch.autoApply = rest.autoApply;
    if (executor !== undefined) {
      settingsPatch.gatewayId = executor?.gatewayPoolId ? null : (executor?.gatewayId ?? null);
      settingsPatch.gatewayPoolId = executor?.gatewayPoolId ?? null;
    }
    if (vcs === null) await apiRequest.delete(`${base(projectId)}/vcs-connection`);
    if (vcs) {
      await apiRequest.put(`${base(projectId)}/vcs-connection`, {
        appConnectionId: vcs.connectionId,
        repository: vcs.repository,
        branch: vcs.branch,
        triggerPaths: vcs.triggerMode === InfraTriggerMode.Paths ? vcs.triggerPaths : [],
        speculativePlansEnabled: vcs.speculativePlansEnabled,
        postPlanComments: vcs.postPlanComments
      });
    }
    // The repository is saved first: it is the call a provider can refuse, and a refused save must not leave a new
    // working directory behind with the old repository.
    if (Object.keys(settingsPatch).length) {
      await apiRequest.patch(`${base(projectId)}/settings`, settingsPatch);
    }
    await refresh(projectId);
  }
};
