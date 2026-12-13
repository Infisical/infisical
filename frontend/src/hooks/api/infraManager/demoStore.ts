import { useSyncExternalStore } from "react";

import {
  buildApplyLog,
  buildPlanLog,
  demoInfraRunLinks,
  getInfraEngineLabel,
  SAMPLE_CHANGE_SETS,
  seedInfraWorkspace
} from "./seed";
import {
  InfraChangeAction,
  InfraRunKind,
  InfraRunStatus,
  InfraRunTrigger,
  TInfraDynamicCredential,
  TInfraResource,
  TInfraResourceChange,
  TInfraRun,
  TInfraSettings,
  TInfraVariable,
  TInfraWorkspace,
  TStartInfraRunDTO,
  TUpsertInfraCredentialDTO,
  TUpsertInfraVariableDTO
} from "./types";

// Browser-local fixture data behind the v4 demo adapter. Live pages read the API through ./live.

const STORAGE_KEY = "infisical.infra-management.workspaces.v3";
const PHASE_MS = 2500;

type Workspaces = Record<string, TInfraWorkspace>;

const load = (): Workspaces => {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as Workspaces;
  } catch {
    return {};
  }
};

let workspaces: Workspaces = load();
const listeners = new Set<() => void>();

const commit = (next: Workspaces) => {
  workspaces = next;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage can be full or disabled; the in-memory copy still serves the session.
  }
  listeners.forEach((listener) => listener());
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const ensure = (projectId: string) => {
  if (!workspaces[projectId]) {
    workspaces = {
      ...workspaces,
      [projectId]: seedInfraWorkspace(projectId)
    };
  }
  return workspaces[projectId];
};

const update = (projectId: string, change: (workspace: TInfraWorkspace) => TInfraWorkspace) =>
  commit({ ...workspaces, [projectId]: change(ensure(projectId)) });

const updateRun = (projectId: string, runId: string, patch: Partial<TInfraRun>) =>
  update(projectId, (workspace) => ({
    ...workspace,
    runs: workspace.runs.map((run) => (run.id === runId ? { ...run, ...patch } : run))
  }));

const id = (prefix: string) => `${prefix}-${Math.random().toString(36).slice(2, 10)}`;

const applyChangesToResources = (
  resources: TInfraResource[],
  changes: TInfraResourceChange[]
): TInfraResource[] => {
  let next = resources;
  const now = new Date().toISOString();
  changes.forEach((change) => {
    if (change.action === InfraChangeAction.Delete) {
      next = next.filter((resource) => resource.address !== change.address);
      return;
    }
    const attributes = Object.fromEntries(
      change.attributes.filter((a) => a.after !== null).map((a) => [a.key, a.after as string])
    );
    const existing = next.find((resource) => resource.address === change.address);
    if (existing) {
      next = next.map((resource) =>
        resource === existing
          ? { ...resource, updatedAt: now, attributes: { ...resource.attributes, ...attributes } }
          : resource
      );
      return;
    }
    const parts = change.address.split(".");
    next = [
      ...next,
      {
        address: change.address,
        type: change.type,
        name: parts[parts.length - 1],
        provider: change.provider,
        module: parts[0] === "module" ? `module.${parts[1]}` : "root",
        updatedAt: now,
        attributes
      }
    ];
  });
  return next;
};

const finishApply = (projectId: string, runId: string) =>
  update(projectId, (workspace) => {
    const run = workspace.runs.find((r) => r.id === runId);
    if (!run || run.status !== InfraRunStatus.Applying) return workspace;
    const resources = applyChangesToResources(workspace.resources, run.resourceChanges);
    return {
      ...workspace,
      resources,
      outputs: resources.length ? workspace.outputs : [],
      runs: workspace.runs.map((r) =>
        r.id === runId
          ? {
              ...r,
              status: InfraRunStatus.Applied,
              applyLog: buildApplyLog(r.resourceChanges),
              durationSeconds: r.durationSeconds + 21
            }
          : r
      ),
      stateVersions: [
        {
          id: id("sv"),
          createdAt: new Date().toISOString(),
          createdBy: run.createdBy,
          runId,
          resourceCount: resources.length,
          sizeBytes: 4_100 * Math.max(resources.length, 1),
          engineLabel: getInfraEngineLabel(workspace.settings)
        },
        ...workspace.stateVersions
      ]
    };
  });

const beginApply = (projectId: string, runId: string) => {
  updateRun(projectId, runId, { status: InfraRunStatus.Applying });
  setTimeout(() => finishApply(projectId, runId), PHASE_MS);
};

const finishPlan = (projectId: string, runId: string) => {
  const workspace = ensure(projectId);
  const run = workspace.runs.find((r) => r.id === runId);
  if (!run || run.status !== InfraRunStatus.Planning) return;

  const changes: TInfraResourceChange[] =
    run.kind === InfraRunKind.Destroy
      ? workspace.resources.map((resource) => ({
          address: resource.address,
          type: resource.type,
          provider: resource.provider,
          action: InfraChangeAction.Delete,
          attributes: Object.entries(resource.attributes).map(([key, before]) => ({
            key,
            before,
            after: null
          }))
        }))
      : SAMPLE_CHANGE_SETS[workspace.runs.length % SAMPLE_CHANGE_SETS.length];

  const isFinished = run.kind === InfraRunKind.Speculative || changes.length === 0;
  updateRun(projectId, runId, {
    resourceChanges: changes,
    planLog: buildPlanLog(changes, workspace.settings, run.kind === InfraRunKind.Destroy),
    durationSeconds: 34,
    status: isFinished ? InfraRunStatus.PlannedAndFinished : InfraRunStatus.NeedsConfirmation
  });

  if (!isFinished && workspace.settings.autoApply && run.kind !== InfraRunKind.Destroy) {
    beginApply(projectId, runId);
  }
};

export const demoInfraManagerActions = {
  startRun: ({ projectId, message, kind, createdBy }: TStartInfraRunDTO) => {
    const workspace = ensure(projectId);
    const branch = workspace.settings.vcs?.branch ?? "main";
    const commitSha = Math.random().toString(16).slice(2, 9);
    const run: TInfraRun = {
      id: id("run"),
      projectId,
      message,
      status: InfraRunStatus.Pending,
      kind,
      trigger: InfraRunTrigger.Manual,
      createdAt: new Date().toISOString(),
      createdBy,
      branch,
      commitSha,
      links: demoInfraRunLinks(workspace.settings.vcs?.repository, { branch, commitSha }),
      durationSeconds: 0,
      executorName: workspace.settings.executor?.name ?? "",
      engineLabel: getInfraEngineLabel(workspace.settings),
      resourceChanges: [],
      planLog: `Waiting for gateway ${workspace.settings.executor?.name ?? ""} to pick up the run...`
    };
    update(projectId, (current) => ({ ...current, runs: [run, ...current.runs] }));
    setTimeout(() => {
      updateRun(projectId, run.id, { status: InfraRunStatus.Planning });
      setTimeout(() => finishPlan(projectId, run.id), PHASE_MS);
    }, PHASE_MS / 2);
    return run;
  },
  retryRun: (projectId: string, runId: string): TInfraRun => {
    const original = ensure(projectId).runs.find((entry) => entry.id === runId);
    if (!original) throw new Error("Run not found");
    const run: TInfraRun = {
      ...original,
      id: id("run"),
      status: InfraRunStatus.Pending,
      createdAt: new Date().toISOString(),
      durationSeconds: 0,
      resourceChanges: [],
      errorMessage: undefined
    };
    update(projectId, (current) => ({ ...current, runs: [run, ...current.runs] }));
    setTimeout(() => {
      updateRun(projectId, run.id, { status: InfraRunStatus.Planning });
      setTimeout(() => finishPlan(projectId, run.id), PHASE_MS);
    }, PHASE_MS / 2);
    return run;
  },
  confirmRun: (projectId: string, runId: string) => beginApply(projectId, runId),
  discardRun: (projectId: string, runId: string) =>
    updateRun(projectId, runId, { status: InfraRunStatus.Discarded }),
  cancelRun: (projectId: string, runId: string) =>
    updateRun(projectId, runId, { status: InfraRunStatus.Canceled }),
  lock: (projectId: string, lockedBy: string, reason: string) =>
    update(projectId, (workspace) => ({
      ...workspace,
      settings: {
        ...workspace.settings,
        lock: { lockedBy, reason, lockedAt: new Date().toISOString() }
      }
    })),
  unlock: (projectId: string) =>
    update(projectId, (workspace) => ({
      ...workspace,
      settings: { ...workspace.settings, lock: null }
    })),
  rollbackState: (projectId: string, stateVersionId: string, createdBy: string) =>
    update(projectId, (workspace) => {
      const target = workspace.stateVersions.find((version) => version.id === stateVersionId);
      if (!target) return workspace;
      return {
        ...workspace,
        stateVersions: [
          {
            ...target,
            id: id("sv"),
            createdAt: new Date().toISOString(),
            createdBy,
            runId: undefined
          },
          ...workspace.stateVersions
        ]
      };
    }),
  upsertVariable: (projectId: string, variable: TUpsertInfraVariableDTO) =>
    update(projectId, (workspace) => {
      const next: TInfraVariable = {
        ...variable,
        id: variable.id ?? id("var"),
        updatedAt: new Date().toISOString()
      };
      return {
        ...workspace,
        variables: variable.id
          ? workspace.variables.map((v) => (v.id === variable.id ? next : v))
          : [...workspace.variables, next]
      };
    }),
  deleteVariable: (projectId: string, variableId: string) =>
    update(projectId, (workspace) => ({
      ...workspace,
      variables: workspace.variables.filter((v) => v.id !== variableId)
    })),
  upsertCredential: (projectId: string, credential: TUpsertInfraCredentialDTO) =>
    update(projectId, (workspace) => {
      const existing = workspace.credentials.find((c) => c.id === credential.id);
      const next: TInfraDynamicCredential = {
        ...credential,
        id: credential.id ?? id("cred"),
        lastIssuedAt: existing?.lastIssuedAt ?? null
      };
      return {
        ...workspace,
        credentials: existing
          ? workspace.credentials.map((c) => (c.id === existing.id ? next : c))
          : [...workspace.credentials, next]
      };
    }),
  deleteCredential: (projectId: string, credentialId: string) =>
    update(projectId, (workspace) => ({
      ...workspace,
      credentials: workspace.credentials.filter((c) => c.id !== credentialId)
    })),
  updateSettings: (projectId: string, patch: Partial<TInfraSettings>) =>
    update(projectId, (workspace) => ({
      ...workspace,
      settings: { ...workspace.settings, ...patch }
    }))
};

export const useDemoInfraWorkspace = (projectId: string): TInfraWorkspace =>
  useSyncExternalStore(subscribe, () => ensure(projectId));
