import { useMemo } from "react";
import { AxiosError } from "axios";

import {
  type DashboardProjectSecretsOverview,
  DashboardSecretsOrderBy,
  type TGetDashboardProjectSecretsOverviewDTO
} from "@app/hooks/api/dashboard/types";
import { OrderByDirection } from "@app/hooks/api/generic/types";
import { ProjectVersion } from "@app/hooks/api/projects/types";
import {
  type SecretV3Raw,
  type SecretV3RawResponse,
  type TGetProjectSecretsDTO,
  type TSecretDependencyTreeNode,
  type TSecretReferenceTraceNode,
  SecretType
} from "@app/hooks/api/secrets/types";

import type { SecretsAdapter } from "./contract";
import { secretsAccessInsightsDemo } from "./demo-access-insights";
import { secretsActivationDemo } from "./demo-activation";
import { secretsChangeRequestsDemo } from "./demo-change-requests";
import { secretsExternalImportDemo } from "./demo-external-import";
import { secretsFlowsDemo } from "./demo-flows";
import { secretsPlanDemo } from "./demo-plan";
import { secretsQuickSearchDemo } from "./demo-quick-search";
import { secretsReminderChannelsDemo } from "./demo-reminder-channels";
import {
  childPath,
  demoMutation,
  now,
  recordVersion,
  recovered,
  upgraded,
  sanitize,
  secretAt,
  updateSecrets,
  useScenario,
  useStore,
  within
} from "./demo-store";
import { secretsUpgradeDemo } from "./demo-upgrade";
import type { DemoImport, DemoSecret, SecretsFixtures } from "./fixtures";

const foreignImportKeys = (entry: DemoImport) => {
  const base = (entry.importPath.split("/").filter(Boolean).pop() ?? "shared")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "_");
  return [`${base}_API_KEY`, `${base}_URL`];
};

type DemoImportedSecret = { id: string; key: string; version: number; value: string };

const importsAt = (state: SecretsFixtures, projectId: string, environment: string, path: string) =>
  state.imports
    .filter(
      (entry) =>
        entry.projectId === projectId &&
        entry.environment === environment &&
        entry.path === path &&
        !entry.isReserved
    )
    .sort((a, b) => Number(a.position) - Number(b.position));

const isForeign = (projectId: string, entry: DemoImport) =>
  Boolean(entry.importEnv.projectId) && entry.importEnv.projectId !== projectId;

const sourceKey = (entry: DemoImport) => `${entry.importEnv.slug}:${entry.importPath}`;

const importedGroupsAt = (
  state: SecretsFixtures,
  projectId: string,
  environment: string,
  path: string
) => {
  const secretsAt = (sourceEnvironment: string, sourcePath: string): DemoImportedSecret[] =>
    state.secrets
      .filter(
        (secret) =>
          secret.projectId === projectId &&
          secret.env === sourceEnvironment &&
          secret.path === sourcePath
      )
      .map((secret) => ({
        id: secret.id,
        key: secret.key,
        version: secret.version,
        value: secret.value ?? ""
      }));
  const secretsOf = (entry: DemoImport): DemoImportedSecret[] => {
    if (isForeign(projectId, entry))
      return foreignImportKeys(entry).map((key) => ({
        id: `${entry.id}:${key}`,
        key,
        version: 1,
        value: `fake-${key.toLowerCase().replaceAll("_", "-")}`
      }));
    const secrets = secretsAt(entry.importEnv.slug, entry.importPath);
    // Demo replication is approved on creation, so the source's secrets are already replicated.
    return entry.isReplication
      ? secrets.map((secret) => ({ ...secret, id: `${entry.id}:${secret.key}` }))
      : secrets;
  };
  // Walks imports like the backend resolver: one level at a time from a stack, so the last import's nested
  // sources resolve first, and a source already resolved anywhere adds nothing again.
  const groups: {
    importId: string;
    environment: string;
    secretPath: string;
    secrets: DemoImportedSecret[];
  }[] = [];
  const resolved = new Set<string>();
  const stack: { imports: DemoImport[]; parent?: DemoImportedSecret[] }[] = [
    { imports: importsAt(state, projectId, environment, path) }
  ];
  while (stack.length) {
    const { imports, parent } = stack.pop()!;
    const batch = imports.filter(
      (entry, index) =>
        !resolved.has(sourceKey(entry)) &&
        imports.findIndex((other) => sourceKey(other) === sourceKey(entry)) === index
    );
    batch.forEach((entry) => resolved.add(sourceKey(entry)));
    batch.forEach((entry) => {
      const secrets = secretsOf(entry);
      if (!isForeign(projectId, entry) && !entry.isReplication)
        stack.push({
          imports: importsAt(state, projectId, entry.importEnv.slug, entry.importPath),
          parent: secrets
        });
      if (parent) parent.push(...secrets);
      else
        groups.push({
          importId: entry.id,
          environment: entry.importEnv.slug,
          secretPath: entry.importPath,
          secrets
        });
    });
  }
  return groups;
};

const overviewOf = (
  state: SecretsFixtures,
  dto: TGetDashboardProjectSecretsOverviewDTO,
  hiddenKeys: string[]
): DashboardProjectSecretsOverview => {
  const needle = (dto.search ?? "").trim().toLowerCase();
  const activeTags = Object.entries(dto.tags ?? {})
    .filter(([, enabled]) => enabled)
    .map(([slug]) => slug);
  const at = (projectId: string, environment: string, path: string) =>
    projectId === dto.projectId &&
    path === dto.secretPath &&
    dto.environments.includes(environment);
  const matches = (name: string) => !needle || name.toLowerCase().includes(needle);
  const allow = (flag: boolean | undefined) => flag !== false && !activeTags.length;

  const imports = allow(dto.includeImports)
    ? state.imports.filter(
        (entry) => at(entry.projectId, entry.environment, entry.path) && matches(entry.importPath)
      )
    : [];
  const folders = allow(dto.includeFolders)
    ? state.folders.filter(
        (entry) => at(entry.projectId, entry.environment, entry.path) && matches(entry.name)
      )
    : [];
  const dynamicSecrets = allow(dto.includeDynamicSecrets)
    ? state.dynamicSecrets.filter(
        (entry) => at(entry.projectId, entry.environment, entry.path) && matches(entry.name)
      )
    : [];
  const rotations = allow(dto.includeSecretRotations)
    ? state.rotations.filter(
        (entry) =>
          at(entry.projectId, entry.environment.slug, entry.folder.path) &&
          [entry.name, ...Object.values(entry.secretsMapping)].some(matches)
      )
    : [];
  const honeyTokens = allow(dto.includeHoneyTokens)
    ? state.honeyTokens.filter(
        (entry) =>
          at(entry.projectId, entry.environment.slug, entry.folder.path) &&
          [entry.name, ...Object.values(entry.secretsMapping)].some(matches)
      )
    : [];
  const proxiedServices = allow(dto.includeProxiedServices)
    ? state.proxiedServices.filter(
        (entry) =>
          at(entry.projectId, entry.environment.slug, entry.folder.path) && matches(entry.name)
      )
    : [];
  const secrets =
    dto.includeSecrets !== false
      ? state.secrets.filter(
          (entry) =>
            at(entry.projectId, entry.env, entry.path) &&
            matches(entry.key) &&
            (!activeTags.length || entry.tags?.some((tag) => activeTags.includes(tag.slug)))
        )
      : [];

  const direction = dto.orderDirection === OrderByDirection.DESC ? -1 : 1;
  const field = dto.orderBy ?? DashboardSecretsOrderBy.Name;
  const ordered = <T>(
    items: T[],
    name: (item: T) => string,
    environment: (item: T) => string,
    stamps: (item: T) => { createdAt: string; updatedAt: string }
  ) => {
    const groups = new Map<string, T[]>();
    items.forEach((item) => groups.set(name(item), [...(groups.get(name(item)) ?? []), item]));
    const sortValue = (key: string) => {
      if (field === DashboardSecretsOrderBy.Name) return key;
      const entries = groups.get(key)!;
      const pick =
        entries.find((entry) => environment(entry) === dto.sortEnvironment) ?? entries[0];
      return stamps(pick)[field];
    };
    return [...groups.keys()].sort((a, b) => sortValue(a).localeCompare(sortValue(b)) * direction);
  };
  const kinds = [
    ordered(
      imports,
      (entry) => `${entry.importEnv.slug}:${entry.importPath}`,
      (entry) => entry.environment,
      (entry) => entry
    ),
    ordered(
      folders,
      (entry) => entry.name,
      (entry) => entry.environment,
      () => ({
        createdAt: "",
        updatedAt: ""
      })
    ),
    ordered(
      dynamicSecrets,
      (entry) => entry.name,
      (entry) => entry.environment,
      (entry) => entry
    ),
    ordered(
      rotations,
      (entry) => entry.name,
      (entry) => entry.environment.slug,
      (entry) => entry
    ),
    ordered(
      honeyTokens,
      (entry) => entry.name,
      (entry) => entry.environment.slug,
      (entry) => entry
    ),
    ordered(
      proxiedServices,
      (entry) => entry.name,
      (entry) => entry.environment.slug,
      (entry) => entry
    ),
    ordered(
      secrets,
      (entry) => entry.key,
      (entry) => entry.env,
      (entry) => entry
    )
  ];
  const keys = kinds.flatMap((names, kind) => names.map((name) => `${kind}:${name}`));
  const offset = dto.offset ?? 0;
  const page = new Set(keys.slice(offset, offset + (dto.limit ?? 100)));
  const onPage = (kind: number, name: string) => page.has(`${kind}:${name}`);
  const findSecret = (environment: string, path: string, key: string) =>
    state.secrets.find(
      (entry) =>
        entry.projectId === dto.projectId &&
        entry.env === environment &&
        entry.path === path &&
        entry.key === key
    );
  const unique = (kind: number) => kinds[kind].filter((name) => onPage(kind, name)).length;
  const paged = <T>(items: T[], kind: number, name: (item: T) => string) =>
    items
      .filter((item) => onPage(kind, name(item)))
      .sort((a, b) => kinds[kind].indexOf(name(a)) - kinds[kind].indexOf(name(b)));

  return {
    imports: paged(imports, 0, (entry) => `${entry.importEnv.slug}:${entry.importPath}`),
    folders: paged(folders, 1, (entry) => entry.name),
    dynamicSecrets: paged(dynamicSecrets, 2, (entry) => entry.name),
    secretRotations: paged(rotations, 3, (entry) => entry.name).map((entry) => ({
      ...entry,
      secrets: Object.values(entry.secretsMapping).map((key) => {
        const secret = findSecret(entry.environment.slug, entry.folder.path, key);
        return secret ? sanitize(secret) : null;
      })
    })),
    honeyTokens: paged(honeyTokens, 4, (entry) => entry.name),
    proxiedServices: paged(proxiedServices, 5, (entry) => entry.name),
    secrets: paged(secrets, 6, (entry) => entry.key).map((entry) => ({
      ...sanitize(entry),
      secretValueHidden: hiddenKeys.includes(entry.key)
    })),
    totalImportCount: kinds[0].length,
    totalFolderCount: kinds[1].length,
    totalDynamicSecretCount: kinds[2].length,
    totalSecretRotationCount: kinds[3].length,
    totalHoneyTokenCount: kinds[4].length,
    totalProxiedServiceCount: kinds[5].length,
    totalSecretCount: kinds[6].length,
    totalCount: keys.length,
    totalUniqueSecretImportsInPage: unique(0),
    totalUniqueFoldersInPage: unique(1),
    totalUniqueDynamicSecretsInPage: unique(2),
    totalUniqueSecretRotationsInPage: unique(3),
    totalUniqueSecretsInPage: unique(6)
  };
};

type DemoTarget = { env: string; path: string; key: string };

const referencesOf = (secret: DemoSecret): DemoTarget[] =>
  [...(secret.value ?? "").matchAll(/\$\{([^}]+)\}/g)].map((match) => {
    const segments = match[1].trim().split(".");
    if (segments.length === 1) return { env: secret.env, path: secret.path, key: segments[0] };
    return {
      env: segments[0],
      path: `/${segments.slice(1, -1).join("/")}`,
      key: segments.at(-1) ?? ""
    };
  });

const traceOf = (
  state: SecretsFixtures,
  projectId: string,
  target: DemoTarget,
  seen: string[]
): TSecretReferenceTraceNode => {
  const id = `${target.env} ${target.path} ${target.key}`;
  const secret = state.secrets.find(secretAt(projectId, target.env, target.path, target.key));
  return {
    key: target.key,
    value: secret?.value,
    environment: target.env,
    secretPath: target.path,
    children:
      secret && !seen.includes(id)
        ? referencesOf(secret).map((child) => traceOf(state, projectId, child, [...seen, id]))
        : []
  };
};

const expandedOf = (node: TSecretReferenceTraceNode): string =>
  node.children.reduce(
    (value, child) =>
      value.replace(
        /\$\{([^}]+)\}/,
        child.children.length ? expandedOf(child) : (child.value ?? "")
      ),
    node.value ?? ""
  );

const dependentsOf = (
  state: SecretsFixtures,
  projectId: string,
  target: DemoTarget,
  seen: string[]
): TSecretDependencyTreeNode => {
  const id = `${target.env} ${target.path} ${target.key}`;
  return {
    key: target.key,
    environment: target.env,
    secretPath: target.path,
    children: seen.includes(id)
      ? []
      : state.secrets
          .filter(
            (secret) =>
              secret.projectId === projectId &&
              referencesOf(secret).some(
                (reference) =>
                  reference.env === target.env &&
                  reference.path === target.path &&
                  reference.key === target.key
              )
          )
          .map((secret) =>
            dependentsOf(
              state,
              projectId,
              { env: secret.env, path: secret.path, key: secret.key },
              [...seen, id]
            )
          )
  };
};

const rawOf = (
  state: SecretsFixtures,
  secret: DemoSecret,
  { expandSecretReferences, viewSecretValue = true }: TGetProjectSecretsDTO
): SecretV3Raw => {
  let secretValue: string | undefined;
  if (viewSecretValue)
    secretValue = expandSecretReferences
      ? expandedOf(
          traceOf(
            state,
            secret.projectId,
            { env: secret.env, path: secret.path, key: secret.key },
            []
          )
        )
      : (secret.value ?? "");
  return {
    id: secret.id,
    _id: secret.id,
    project: secret.projectId,
    environment: secret.env,
    version: secret.version,
    type: SecretType.Shared,
    secretValueHidden: !viewSecretValue,
    secretKey: secret.key,
    secretPath: secret.path,
    secretValue,
    secretComment: secret.comment,
    tags: secret.tags,
    createdAt: secret.createdAt,
    updatedAt: secret.updatedAt
  };
};

const exportOf = (state: SecretsFixtures, dto: TGetProjectSecretsDTO): SecretV3RawResponse => {
  const secretPath = dto.secretPath ?? "/";
  const at = (environment: string, path: string) =>
    state.secrets
      .filter(
        (secret) =>
          secret.projectId === dto.projectId && secret.env === environment && secret.path === path
      )
      .map((secret) => rawOf(state, secret, dto));
  const foreignOf = (entry: DemoImport): SecretV3Raw[] =>
    foreignImportKeys(entry).map((key) => ({
      id: `${entry.id}:${key}`,
      _id: `${entry.id}:${key}`,
      project: entry.importEnv.projectId ?? dto.projectId,
      environment: entry.importEnv.slug,
      version: 1,
      type: SecretType.Shared,
      secretValueHidden: dto.viewSecretValue === false,
      secretKey: key,
      secretPath: entry.importPath,
      secretValue:
        dto.viewSecretValue === false
          ? undefined
          : `fake-${key.toLowerCase().replaceAll("_", "-")}`,
      createdAt: now(),
      updatedAt: now()
    }));
  return {
    secrets: at(dto.environment, secretPath),
    imports: dto.includeImports
      ? state.imports
          .filter(
            (entry) =>
              entry.projectId === dto.projectId &&
              entry.environment === dto.environment &&
              entry.path === secretPath &&
              !entry.isReserved
          )
          .map((entry) => ({
            secretPath: entry.importPath,
            environment: entry.importEnv.slug,
            folderId: entry.folderId,
            secrets: isForeign(dto.projectId, entry)
              ? foreignOf(entry)
              : at(entry.importEnv.slug, entry.importPath)
          }))
      : []
  };
};

export const secretsDemo: SecretsAdapter = {
  ...secretsFlowsDemo,
  ...secretsChangeRequestsDemo,
  ...secretsUpgradeDemo,
  ...secretsAccessInsightsDemo,
  ...secretsReminderChannelsDemo,
  ...secretsQuickSearchDemo,
  ...secretsExternalImportDemo,
  ...secretsPlanDemo,
  ...secretsActivationDemo,
  useProject: (projectId) => {
    const scenario = useScenario();
    const isUpgraded = upgraded.use();
    const project = useStore()
      .use()
      .projects.find((entry) => entry.id === projectId);
    if (!project)
      return { data: undefined, isPending: false, error: new Error("Project not found") };
    return {
      data: {
        ...project,
        environments: scenario === "no-environments" ? [] : project.environments,
        version: scenario === "legacy" && !isUpgraded ? ProjectVersion.V2 : project.version
      },
      isPending: false,
      error: null
    };
  },
  useCreateEnvironment: demoMutation((store, dto) => {
    const project = store.get().projects.find((entry) => entry.id === dto.projectId);
    if (!project) throw new Error("Project not found");
    if (project.environments.some((entry) => entry.slug === dto.slug))
      throw new Error("An environment with this slug already exists");
    const environment = {
      id: crypto.randomUUID(),
      name: dto.name,
      slug: dto.slug,
      position: project.environments.length + 1
    };
    store.update((state) => ({
      ...state,
      projects: state.projects.map((entry) =>
        entry.id === dto.projectId
          ? { ...entry, environments: [...entry.environments, environment] }
          : entry
      )
    }));
    return environment;
  }),
  useTags: (projectId) => ({
    data: useStore()
      .use()
      .tags.filter((tag) => tag.projectId === projectId),
    isPending: false,
    error: null
  }),
  useCreateTag: () => {
    const store = useStore();
    return {
      isPending: false,
      mutateAsync: async ({ projectId, tagSlug, tagColor }) => {
        const timestamp = new Date().toISOString();
        const tag = {
          id: crypto.randomUUID(),
          slug: tagSlug,
          color: tagColor || "",
          projectId,
          createdAt: timestamp,
          updatedAt: timestamp,
          __v: 0
        };
        store.update((state) => ({ ...state, tags: [...state.tags, tag] }));
        return tag;
      }
    };
  },
  useOverview: (dto, options) => {
    const scenario = useScenario();
    const state = useStore().use();
    const isRecovered = recovered.use();
    const key = JSON.stringify(dto);
    const data = useMemo(
      () => overviewOf(state, dto, scenario === "permissions" ? ["STRIPE_SECRET_KEY"] : []),
      [state, key, scenario]
    );
    const refetch = () => recovered.update(() => true);
    if (options?.enabled === false)
      return { data: undefined, isPending: true, error: null, refetch };
    if (scenario === "loading") return { data: undefined, isPending: true, error: null, refetch };
    if (scenario === "error" && !isRecovered)
      return {
        data: undefined,
        isPending: false,
        error: new Error("The demo scenario simulates a timeout."),
        refetch
      };
    return { data, isPending: false, error: null, refetch };
  },
  useImportedSecrets: ({ projectId, environments, path }) => {
    const state = useStore().use();
    return Object.fromEntries(
      environments.map((environment) => [
        environment,
        {
          status: "loaded" as const,
          groups: importedGroupsAt(state, projectId, environment, path).map((group) => ({
            ...group,
            secrets: group.secrets.map(({ value: _value, ...secret }) => ({
              ...secret,
              secretValueHidden: false
            }))
          }))
        }
      ])
    );
  },
  useSecretKeyCheck: () => {
    const store = useStore();
    return async (dto) =>
      dto.environments.filter((environment) =>
        store
          .get()
          .secrets.some(secretAt(dto.projectId, environment, dto.secretPath, dto.secretKey))
      );
  },
  useSecretValue: (dto, options) => {
    const scenario = useScenario();
    const state = useStore().use();
    if (options?.enabled === false) return { data: undefined, isPending: true, error: null };
    const secret = state.secrets.find(
      secretAt(dto.projectId, dto.environment, dto.secretPath, dto.secretKey)
    );
    const imported =
      !secret && !dto.isOverride
        ? importedGroupsAt(state, dto.projectId, dto.environment, dto.secretPath)
            .flatMap((group) => group.secrets)
            .find((entry) => entry.key === dto.secretKey)
        : undefined;
    if (imported && !(scenario === "permissions" && imported.key === "STRIPE_SECRET_KEY"))
      return {
        data: { value: imported.value, valueOverride: undefined },
        isPending: false,
        error: null
      };
    if (!secret || (scenario === "permissions" && secret.key === "STRIPE_SECRET_KEY"))
      return { data: undefined, isPending: false, error: new Error("You cannot read this value") };
    return {
      data: dto.isOverride
        ? { value: undefined, valueOverride: secret.valueOverride ?? "" }
        : { value: secret.value ?? "", valueOverride: undefined },
      isPending: false,
      error: null
    };
  },
  useSecretReferenceTree: (dto) => {
    const state = useStore().use();
    const tree = traceOf(
      state,
      dto.projectId,
      { env: dto.environmentSlug, path: dto.secretPath, key: dto.secretKey },
      []
    );
    return { data: { tree, value: expandedOf(tree) }, isPending: false, error: null };
  },
  useExpandedSecretValue: (dto) => {
    const scenario = useScenario();
    const state = useStore().use();
    const target = { env: dto.environment, path: dto.secretPath, key: dto.secretKey };
    if (!state.secrets.some(secretAt(dto.projectId, target.env, target.path, target.key)))
      return {
        data: undefined,
        isPending: false,
        error: Object.assign(new AxiosError("Secret not found"), { status: 404 })
      };
    if (scenario === "permissions" && dto.secretKey === "STRIPE_SECRET_KEY")
      return { data: { secretValue: "", secretValueHidden: true }, isPending: false, error: null };
    return {
      data: {
        secretValue: expandedOf(traceOf(state, dto.projectId, target, [])),
        secretValueHidden: false
      },
      isPending: false,
      error: null
    };
  },
  useSecretsExportPreflight: ({ projectId, environments, secretPath }) => {
    const state = useStore().use();
    return Object.fromEntries(
      environments.map((environment) => [
        environment,
        {
          data: exportOf(state, {
            projectId,
            environment,
            secretPath,
            includeImports: true,
            viewSecretValue: false
          }),
          isPending: false,
          error: null
        }
      ])
    );
  },
  useFetchSecretsExport: () => {
    const store = useStore();
    return (dto) => Promise.resolve(exportOf(store.get(), dto));
  },
  useSecretReferences: (dto) => {
    const state = useStore().use();
    return {
      data: {
        tree: dependentsOf(
          state,
          dto.projectId,
          { env: dto.environment, path: dto.secretPath, key: dto.secretKey },
          []
        )
      },
      isPending: false,
      error: null
    };
  },
  useCreateSecret: () => {
    const store = useStore();
    return {
      isPending: false,
      mutateAsync: async (dto) => {
        if (dto.type === SecretType.Personal) {
          updateSecrets(
            store,
            secretAt(dto.projectId, dto.environment, dto.secretPath, dto.secretKey),
            (secret) => ({
              ...secret,
              idOverride: `${secret.id}:override`,
              valueOverride: dto.secretValue
            })
          );
          return {};
        }
        const timestamp = now();
        const { tags } = store.get();
        const secret: DemoSecret = {
          id: crypto.randomUUID(),
          projectId: dto.projectId,
          env: dto.environment,
          path: dto.secretPath,
          key: dto.secretKey,
          value: dto.secretValue,
          isEmpty: dto.secretValue === "",
          secretValueHidden: false,
          version: 1,
          comment: dto.secretComment,
          tags: tags.filter((tag) => dto.tagIds?.includes(tag.id)),
          secretMetadata: dto.secretMetadata ?? [],
          skipMultilineEncoding: dto.skipMultilineEncoding,
          createdAt: timestamp,
          updatedAt: timestamp
        };
        store.update((state) => ({ ...state, secrets: [...state.secrets, secret] }));
        return {};
      }
    };
  },
  useUpdateSecret: () => {
    const store = useStore();
    return {
      isPending: false,
      mutateAsync: async (dto) => {
        const { tags } = store.get();
        const existing = store
          .get()
          .secrets.find(secretAt(dto.projectId, dto.environment, dto.secretPath, dto.secretKey));
        if (
          existing &&
          dto.type !== SecretType.Personal &&
          dto.secretValue !== undefined &&
          dto.secretValue !== existing.value
        )
          recordVersion(store, existing);
        updateSecrets(
          store,
          secretAt(dto.projectId, dto.environment, dto.secretPath, dto.secretKey),
          (secret) => {
            if (dto.type === SecretType.Personal)
              return {
                ...secret,
                idOverride: secret.idOverride ?? `${secret.id}:override`,
                valueOverride: dto.secretValue ?? secret.valueOverride
              };
            const valueChanged = dto.secretValue !== undefined && dto.secretValue !== secret.value;
            return {
              ...secret,
              key: dto.newSecretName ?? secret.key,
              value: dto.secretValue ?? secret.value,
              isEmpty: (dto.secretValue ?? secret.value) === "",
              comment: dto.secretComment ?? secret.comment,
              tags: dto.tagIds ? tags.filter((tag) => dto.tagIds?.includes(tag.id)) : secret.tags,
              secretMetadata: dto.secretMetadata ?? secret.secretMetadata,
              skipMultilineEncoding: dto.skipMultilineEncoding ?? secret.skipMultilineEncoding,
              version: valueChanged ? secret.version + 1 : secret.version,
              updatedAt: now()
            };
          }
        );
        return {};
      }
    };
  },
  useDeleteSecret: () => {
    const store = useStore();
    return {
      isPending: false,
      mutateAsync: async (dto) => {
        updateSecrets(
          store,
          secretAt(dto.projectId, dto.environment, dto.secretPath, dto.secretKey),
          (secret) =>
            dto.type === SecretType.Personal
              ? { ...secret, idOverride: undefined, valueOverride: undefined }
              : null
        );
        return {};
      }
    };
  },
  useDeleteSecretBatch: () => {
    const store = useStore();
    return {
      isPending: false,
      mutateAsync: async (dto) => {
        const keys = dto.secrets.map((secret) => secret.secretKey);
        updateSecrets(
          store,
          (secret) =>
            secret.projectId === dto.projectId &&
            secret.env === dto.environment &&
            secret.path === dto.secretPath &&
            keys.includes(secret.key),
          () => null
        );
        return {};
      }
    };
  },
  useCreateFolder: () => {
    const store = useStore();
    return {
      isPending: false,
      mutateAsync: async (dto) => {
        store.update((state) => ({
          ...state,
          folders: [
            ...state.folders,
            {
              id: crypto.randomUUID(),
              name: dto.name,
              description: dto.description ?? "",
              projectId: dto.projectId,
              environment: dto.environment,
              path: dto.path ?? "/"
            }
          ]
        }));
        return {};
      }
    };
  },
  useUpdateFolder: () => {
    const store = useStore();
    return {
      isPending: false,
      mutateAsync: async (dto) => {
        store.update((state) => {
          const folder = state.folders.find((entry) => entry.id === dto.folderId);
          if (!folder) return state;
          const from = childPath(folder.path, folder.name);
          const to = childPath(folder.path, dto.name);
          const moved = <T extends { projectId: string; environment: string; path: string }>(
            entry: T
          ) =>
            entry.projectId === folder.projectId &&
            entry.environment === folder.environment &&
            within(entry.path, from)
              ? { ...entry, path: to + entry.path.slice(from.length) }
              : entry;
          return {
            ...state,
            folders: state.folders.map((entry) =>
              entry.id === folder.id
                ? { ...entry, name: dto.name, description: dto.description ?? "" }
                : moved(entry)
            ),
            imports: state.imports.map(moved),
            dynamicSecrets: state.dynamicSecrets.map(moved),
            secrets: state.secrets.map((secret) =>
              secret.projectId === folder.projectId &&
              secret.env === folder.environment &&
              within(secret.path, from)
                ? { ...secret, path: to + secret.path.slice(from.length) }
                : secret
            )
          };
        });
        return {};
      }
    };
  },
  useDeleteFolder: () => {
    const store = useStore();
    return {
      isPending: false,
      mutateAsync: async (dto) => {
        store.update((state) => {
          const folder = state.folders.find((entry) => entry.id === dto.folderId);
          if (!folder) return state;
          const root = childPath(folder.path, folder.name);
          const keep = (projectId: string, environment: string, path: string) =>
            projectId !== folder.projectId ||
            environment !== folder.environment ||
            !within(path, root);
          return {
            ...state,
            folders: state.folders.filter(
              (entry) =>
                entry.id !== folder.id && keep(entry.projectId, entry.environment, entry.path)
            ),
            imports: state.imports.filter((entry) =>
              keep(entry.projectId, entry.environment, entry.path)
            ),
            dynamicSecrets: state.dynamicSecrets.filter((entry) =>
              keep(entry.projectId, entry.environment, entry.path)
            ),
            secrets: state.secrets.filter((entry) => keep(entry.projectId, entry.env, entry.path))
          };
        });
        return {};
      }
    };
  }
};
