import { useMemo, useSyncExternalStore } from "react";

import { isInfraRunActive } from "./display";
import {
  buildApplyLog,
  buildPlanLog,
  demoInfraRunLinks,
  getInfraEngineLabel,
  SAMPLE_CHANGE_SETS,
  seedInfraProject,
  TInfraStackSeed
} from "./seed";
import {
  InfraChangeAction,
  InfraRunKind,
  InfraRunStatus,
  InfraRunTrigger,
  TInfraResource,
  TInfraResourceChange,
  TInfraRun,
  TInfraSettings,
  TInfraVariable,
  TCreateInfraStackDTO,
  TInfraProject,
  TInfraScope,
  TInfraStack,
  TInfraStackRef,
  TStartInfraRunDTO,
  TUpsertInfraVariableDTO
} from "./types";

// Browser-local fixture data behind the v4 demo adapter. Live pages read the API through ./live.

const STORAGE_KEY = "infisical.infra-management.projects.v4";
const PHASE_MS = 2500;

type DemoStack = {
  id: string;
  name: string;
  description: string;
  createdAt: string;
  data: TInfraStackSeed;
};
type DemoShared = Pick<TInfraSettings, "executor" | "vcs">;
// `shared` is absent from projects stored before it existed, whose stacks all carry the same copy.
type DemoProject = { stacks: DemoStack[]; variables: TInfraVariable[]; shared?: DemoShared };

const sharedOf = (project: DemoProject): DemoShared => {
  const source = project.shared ?? project.stacks[0]?.data.settings;
  return { executor: source?.executor ?? null, vcs: source?.vcs ?? null };
};
type InfraProjects = Record<string, DemoProject>;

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

const SEED_STACKS = [
  { name: "prod", description: "Production", directory: "infra/environments/prod", runs: 99 },
  { name: "staging", description: "Staging", directory: "infra/environments/staging", runs: 3 },
  { name: "dev", description: "Shared development", directory: "infra/environments/dev", runs: 0 }
];

const seedProject = (projectId: string): DemoProject => {
  const seeded = seedInfraProject(projectId);
  const stacks = SEED_STACKS.map(({ name, description, directory, runs }, index): DemoStack => {
    const kept = seeded.runs.slice(0, runs).map((run) => ({ ...run, id: `${run.id}-${name}` }));
    const hasState = kept.length > 0;
    return {
      id: `stack-${name}`,
      name,
      description,
      createdAt: new Date(Date.now() - (30 - index) * 86_400_000).toISOString(),
      data: {
        ...seeded,
        runs: kept,
        stateVersions: hasState
          ? seeded.stateVersions.map((version) => ({
              ...version,
              id: `${version.id}-${name}`,
              runId: version.runId && `${version.runId}-${name}`
            }))
          : [],
        resources: hasState ? seeded.resources : [],
        outputs: hasState ? seeded.outputs : [],
        // Only the first variable is a stack's own; the rest are the project's.
        variables: seeded.variables
          .slice(0, 1)
          .map((variable) => ({ ...variable, id: `${variable.id}-${name}`, value: name })),
        settings: {
          ...seeded.settings,
          workingDirectory: directory,
          triggerPaths: [directory, "infra/modules"]
        }
      }
    };
  });
  return { stacks, variables: seeded.variables };
};

const ensure = (projectId: string) => {
  if (!infraProjects[projectId]) {
    infraProjects = { ...infraProjects, [projectId]: seedProject(projectId) };
  }
  return infraProjects[projectId];
};

const stackOf = ({ projectId, stackId }: TInfraStackRef) => {
  const stack = ensure(projectId).stacks.find((entry) => entry.id === stackId);
  if (!stack) throw new Error("Stack not found");
  return stack;
};

const updateProject = (projectId: string, change: (project: DemoProject) => DemoProject) =>
  commit({ ...infraProjects, [projectId]: change(ensure(projectId)) });

const update = (ref: TInfraStackRef, change: (stack: TInfraStackSeed) => TInfraStackSeed) =>
  updateProject(ref.projectId, (project) => ({
    ...project,
    stacks: project.stacks.map((stack) =>
      stack.id === ref.stackId ? { ...stack, data: change(stack.data) } : stack
    )
  }));

const updateRun = (ref: TInfraStackRef, runId: string, patch: Partial<TInfraRun>) =>
  update(ref, (infraProject) => ({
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

const finishApply = (ref: TInfraStackRef, runId: string) =>
  update(ref, (infraProject) => {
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

const beginApply = (ref: TInfraStackRef, runId: string) => {
  updateRun(ref, runId, { status: InfraRunStatus.Applying });
  setTimeout(() => finishApply(ref, runId), PHASE_MS);
};

const finishPlan = (ref: TInfraStackRef, runId: string) => {
  const infraProject = stackOf(ref).data;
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
  updateRun(ref, runId, {
    resourceChanges: changes,
    planLog: buildPlanLog(changes, infraProject.settings, run.kind === InfraRunKind.Destroy),
    durationSeconds: 34,
    status: isFinished ? InfraRunStatus.PlannedAndFinished : InfraRunStatus.NeedsConfirmation
  });

  if (!isFinished && infraProject.settings.autoApply && run.kind !== InfraRunKind.Destroy) {
    beginApply(ref, runId);
  }
};

const queue = (ref: TInfraStackRef, run: TInfraRun) => {
  update(ref, (current) => ({ ...current, runs: [run, ...current.runs] }));
  setTimeout(() => {
    updateRun(ref, run.id, { status: InfraRunStatus.Planning });
    setTimeout(() => finishPlan(ref, run.id), PHASE_MS);
  }, PHASE_MS / 2);
  return run;
};

const updateVariables = (
  { projectId, stackId }: TInfraScope,
  change: (variables: TInfraVariable[]) => TInfraVariable[]
) =>
  stackId
    ? update({ projectId, stackId }, (stack) => ({ ...stack, variables: change(stack.variables) }))
    : updateProject(projectId, (project) => ({
        ...project,
        variables: change(project.variables)
      }));

export const demoInfraManagerActions = {
  createStack: (projectId: string, { name, description }: TCreateInfraStackDTO) => {
    const project = ensure(projectId);
    if (project.stacks.some((stack) => stack.name === name)) {
      throw new Error(`This project already has a stack named '${name}'`);
    }
    const blank = seedInfraProject(projectId, true);
    const stack: DemoStack = {
      id: id("stack"),
      name,
      description,
      createdAt: new Date().toISOString(),
      data: {
        ...blank,
        settings: {
          ...blank.settings,
          ...sharedOf(project)
        }
      }
    };
    updateProject(projectId, (current) => ({ ...current, stacks: [...current.stacks, stack] }));
    return { id: stack.id };
  },
  updateStack: (
    { projectId, stackId }: TInfraStackRef,
    patch: Partial<Pick<TInfraStack, "name" | "description">>
  ) => {
    if (
      ensure(projectId).stacks.some((stack) => stack.id !== stackId && stack.name === patch.name)
    ) {
      throw new Error(`This project already has a stack named '${patch.name}'`);
    }
    updateProject(projectId, (project) => ({
      ...project,
      stacks: project.stacks.map((stack) => (stack.id === stackId ? { ...stack, ...patch } : stack))
    }));
  },
  deleteStack: ({ projectId, stackId }: TInfraStackRef) => {
    if (stackOf({ projectId, stackId }).data.runs.some(isInfraRunActive)) {
      throw new Error(
        "The stack has runs that have not finished. Wait for them, or cancel them, before deleting the stack."
      );
    }
    updateProject(projectId, (project) => ({
      ...project,
      stacks: project.stacks.filter((stack) => stack.id !== stackId)
    }));
  },
  startRun: ({ projectId, stackId, message, kind, createdBy }: TStartInfraRunDTO) => {
    const ref = { projectId, stackId };
    const { settings } = stackOf(ref).data;
    const branch = settings.branch || settings.vcs?.branch || "main";
    const commitSha = Math.random().toString(16).slice(2, 9);
    return queue(ref, {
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
      links: demoInfraRunLinks(settings.vcs?.repository, { branch, commitSha }),
      durationSeconds: 0,
      executorName: settings.executor?.name ?? "",
      engineLabel: getInfraEngineLabel(settings),
      resourceChanges: [],
      planLog: `Waiting for gateway ${settings.executor?.name ?? ""} to pick up the run...`
    });
  },
  retryRun: (ref: TInfraStackRef, runId: string): TInfraRun => {
    const original = stackOf(ref).data.runs.find((entry) => entry.id === runId);
    if (!original) throw new Error("Run not found");
    return queue(ref, {
      ...original,
      id: id("run"),
      status: InfraRunStatus.Pending,
      createdAt: new Date().toISOString(),
      durationSeconds: 0,
      resourceChanges: [],
      errorMessage: undefined
    });
  },
  confirmRun: (ref: TInfraStackRef, runId: string) => beginApply(ref, runId),
  discardRun: (ref: TInfraStackRef, runId: string) =>
    updateRun(ref, runId, { status: InfraRunStatus.Discarded }),
  cancelRun: (ref: TInfraStackRef, runId: string) =>
    updateRun(ref, runId, { status: InfraRunStatus.Canceled }),
  lock: (ref: TInfraStackRef, lockedBy: string, reason: string) =>
    update(ref, (infraProject) => ({
      ...infraProject,
      settings: {
        ...infraProject.settings,
        lock: { lockedBy, reason, lockedAt: new Date().toISOString() }
      }
    })),
  unlock: (ref: TInfraStackRef) =>
    update(ref, (infraProject) => ({
      ...infraProject,
      settings: { ...infraProject.settings, lock: null }
    })),
  importState: async (ref: TInfraStackRef, file: File, importedBy: string) => {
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
    update(ref, (infraProject) => ({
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
  upsertVariable: (scope: TInfraScope, variable: TUpsertInfraVariableDTO) =>
    updateVariables(scope, (variables) => {
      const next: TInfraVariable = {
        ...variable,
        id: variable.id ?? id("var"),
        updatedAt: new Date().toISOString()
      };
      return variable.id
        ? variables.map((v) => (v.id === variable.id ? next : v))
        : [...variables, next];
    }),
  deleteVariable: (scope: TInfraScope, variableId: string) =>
    updateVariables(scope, (variables) => variables.filter((v) => v.id !== variableId)),
  updateSettings: ({ projectId, stackId }: TInfraScope, patch: Partial<TInfraSettings>) => {
    const { executor, vcs, ...own } = patch;
    const shared = {
      ...(executor === undefined ? {} : { executor }),
      ...(vcs === undefined ? {} : { vcs })
    };
    updateProject(projectId, (project) => ({
      ...project,
      shared: { ...sharedOf(project), ...shared },
      stacks: project.stacks.map((stack) => ({
        ...stack,
        data: {
          ...stack.data,
          settings: {
            ...stack.data.settings,
            ...shared,
            ...(stack.id === stackId ? own : {})
          }
        }
      }))
    }));
  }
};

const toStack = ({ id: stackId, name, description, createdAt, data }: DemoStack): TInfraStack => ({
  id: stackId,
  name,
  description,
  engineLabel: getInfraEngineLabel(data.settings),
  workingDirectory: data.settings.workingDirectory,
  branch: data.settings.branch || data.settings.vcs?.branch || "",
  isBranchInherited: !data.settings.branch,
  triggerPaths: data.settings.triggerPaths,
  isLocked: Boolean(data.settings.lock),
  latestRun: data.runs[0] ?? null,
  createdAt
});

export const useDemoInfraStackName = (projectId: string, stackId: string | null) =>
  useSyncExternalStore(subscribe, () =>
    stackId ? ensure(projectId).stacks.find((stack) => stack.id === stackId)?.name : undefined
  );

export const useDemoInfraProject = (projectId: string, stackId: string | null): TInfraProject => {
  const project = useSyncExternalStore(subscribe, () => ensure(projectId));
  return useMemo(() => {
    const stacks = project.stacks.map(toStack);
    const own = project.stacks.find((stack) => stack.id === stackId);
    if (own) {
      return {
        ...own.data,
        stackId,
        stack: toStack(own),
        stacks,
        inheritedVariables: project.variables.map((variable) => ({
          ...variable,
          isOverridden: own.data.variables.some(
            (entry) => entry.category === variable.category && entry.key === variable.key
          )
        }))
      };
    }
    const blank = seedInfraProject(projectId, true);
    return {
      ...blank,
      stackId,
      stack: null,
      stacks,
      inheritedVariables: [],
      variables: project.variables,
      loadError: stackId ? "This stack doesn't exist. It may have been deleted." : undefined,
      settings: {
        ...blank.settings,
        ...sharedOf(project)
      }
    };
  }, [project, projectId, stackId]);
};
