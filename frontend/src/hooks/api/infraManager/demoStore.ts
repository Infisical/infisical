import { useSyncExternalStore } from "react";

import {
  buildApplyLog,
  buildPlanLog,
  demoInfraRunLinks,
  getInfraEngineLabel,
  SAMPLE_CHANGE_SETS,
  seedInfraProject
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
  TInfraProject,
  TStartInfraRunDTO,
  TUpsertInfraCredentialDTO,
  TUpsertInfraVariableDTO
} from "./types";

// Browser-local fixture data behind the v4 demo adapter. Live pages read the API through ./live.

const STORAGE_KEY = "infisical.infra-management.projects.v3";
const PHASE_MS = 2500;

type InfraProjects = Record<string, TInfraProject>;

const load = (): InfraProjects => {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as InfraProjects;
  } catch {
    return {};
  }
};

let infraProjects: InfraProjects = load();
const listeners = new Set<() => void>();

const commit = (next: InfraProjects) => {
  infraProjects = next;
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
  if (!infraProjects[projectId]) {
    infraProjects = {
      ...infraProjects,
      [projectId]: seedInfraProject(projectId)
    };
  }
  return infraProjects[projectId];
};

const update = (projectId: string, change: (infraProject: TInfraProject) => TInfraProject) =>
  commit({ ...infraProjects, [projectId]: change(ensure(projectId)) });

const updateRun = (projectId: string, runId: string, patch: Partial<TInfraRun>) =>
  update(projectId, (infraProject) => ({
    ...infraProject,
    runs: infraProject.runs.map((run) => (run.id === runId ? { ...run, ...patch } : run))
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
  update(projectId, (infraProject) => {
    const run = infraProject.runs.find((r) => r.id === runId);
    if (!run || run.status !== InfraRunStatus.Applying) return infraProject;
    const resources = applyChangesToResources(infraProject.resources, run.resourceChanges);
    return {
      ...infraProject,
      resources,
      outputs: resources.length ? infraProject.outputs : [],
      runs: infraProject.runs.map((r) =>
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
          engineLabel: getInfraEngineLabel(infraProject.settings)
        },
        ...infraProject.stateVersions
      ]
    };
  });

const beginApply = (projectId: string, runId: string) => {
  updateRun(projectId, runId, { status: InfraRunStatus.Applying });
  setTimeout(() => finishApply(projectId, runId), PHASE_MS);
};

const finishPlan = (projectId: string, runId: string) => {
  const infraProject = ensure(projectId);
  const run = infraProject.runs.find((r) => r.id === runId);
  if (!run || run.status !== InfraRunStatus.Planning) return;

  const changes: TInfraResourceChange[] =
    run.kind === InfraRunKind.Destroy
      ? infraProject.resources.map((resource) => ({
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
      : SAMPLE_CHANGE_SETS[infraProject.runs.length % SAMPLE_CHANGE_SETS.length];

  const isFinished = run.kind === InfraRunKind.Speculative || changes.length === 0;
  updateRun(projectId, runId, {
    resourceChanges: changes,
    planLog: buildPlanLog(changes, infraProject.settings, run.kind === InfraRunKind.Destroy),
    durationSeconds: 34,
    status: isFinished ? InfraRunStatus.PlannedAndFinished : InfraRunStatus.NeedsConfirmation
  });

  if (!isFinished && infraProject.settings.autoApply && run.kind !== InfraRunKind.Destroy) {
    beginApply(projectId, runId);
  }
};

export const demoInfraManagerActions = {
  startRun: ({ projectId, message, kind, createdBy }: TStartInfraRunDTO) => {
    const infraProject = ensure(projectId);
    const branch = infraProject.settings.vcs?.branch ?? "main";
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
      links: demoInfraRunLinks(infraProject.settings.vcs?.repository, { branch, commitSha }),
      durationSeconds: 0,
      executorName: infraProject.settings.executor?.name ?? "",
      engineLabel: getInfraEngineLabel(infraProject.settings),
      resourceChanges: [],
      planLog: `Waiting for gateway ${infraProject.settings.executor?.name ?? ""} to pick up the run...`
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
    update(projectId, (infraProject) => ({
      ...infraProject,
      settings: {
        ...infraProject.settings,
        lock: { lockedBy, reason, lockedAt: new Date().toISOString() }
      }
    })),
  unlock: (projectId: string) =>
    update(projectId, (infraProject) => ({
      ...infraProject,
      settings: { ...infraProject.settings, lock: null }
    })),
  importState: async (projectId: string, file: File, importedBy: string) => {
    type TRawResource = {
      type?: string;
      name?: string;
      provider?: string;
      module?: string;
      instances?: unknown[];
    };
    let state: {
      resources?: TRawResource[];
      outputs?: Record<string, { value?: unknown; sensitive?: boolean }>;
    };
    try {
      state = JSON.parse(await file.text());
    } catch {
      throw new Error("The state is not valid JSON");
    }
    const now = new Date().toISOString();
    const resources = state.resources ?? [];
    update(projectId, (infraProject) => ({
      ...infraProject,
      resources: resources.map(({ type = "", name = "", provider = "", module = "" }) => ({
        address: [module, type, name].filter(Boolean).join("."),
        type,
        name,
        provider,
        module,
        updatedAt: now,
        attributes: {}
      })),
      outputs: Object.entries(state.outputs ?? {}).map(([name, output]) => ({
        name,
        type: typeof output.value,
        value: output.sensitive ? "(sensitive)" : String(output.value),
        sensitive: Boolean(output.sensitive)
      })),
      stateVersions: [
        {
          id: id("sv"),
          createdAt: now,
          createdBy: importedBy,
          resourceCount: resources.reduce((sum, r) => sum + (r.instances?.length ?? 0), 0),
          sizeBytes: file.size
        },
        ...infraProject.stateVersions
      ]
    }));
  },
  upsertVariable: (projectId: string, variable: TUpsertInfraVariableDTO) =>
    update(projectId, (infraProject) => {
      const next: TInfraVariable = {
        ...variable,
        id: variable.id ?? id("var"),
        updatedAt: new Date().toISOString()
      };
      return {
        ...infraProject,
        variables: variable.id
          ? infraProject.variables.map((v) => (v.id === variable.id ? next : v))
          : [...infraProject.variables, next]
      };
    }),
  deleteVariable: (projectId: string, variableId: string) =>
    update(projectId, (infraProject) => ({
      ...infraProject,
      variables: infraProject.variables.filter((v) => v.id !== variableId)
    })),
  upsertCredential: (projectId: string, credential: TUpsertInfraCredentialDTO) =>
    update(projectId, (infraProject) => {
      const existing = infraProject.credentials.find((c) => c.id === credential.id);
      const next: TInfraDynamicCredential = {
        ...credential,
        id: credential.id ?? id("cred"),
        lastIssuedAt: existing?.lastIssuedAt ?? null
      };
      return {
        ...infraProject,
        credentials: existing
          ? infraProject.credentials.map((c) => (c.id === existing.id ? next : c))
          : [...infraProject.credentials, next]
      };
    }),
  deleteCredential: (projectId: string, credentialId: string) =>
    update(projectId, (infraProject) => ({
      ...infraProject,
      credentials: infraProject.credentials.filter((c) => c.id !== credentialId)
    })),
  updateSettings: (projectId: string, patch: Partial<TInfraSettings>) =>
    update(projectId, (infraProject) => ({
      ...infraProject,
      settings: { ...infraProject.settings, ...patch }
    }))
};

export const useDemoInfraProject = (projectId: string): TInfraProject =>
  useSyncExternalStore(subscribe, () => ensure(projectId));
