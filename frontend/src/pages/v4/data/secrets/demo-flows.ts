import { useMemo } from "react";
import ms from "ms";

import type { FolderMoveBlockingType } from "@app/hooks/api/dashboard/types";
import type { CreateReminderDTO } from "@app/hooks/api/reminders/types";
import { PendingAction } from "@app/hooks/api/secretFolders/types";
import { type SecretVersions, SecretType } from "@app/hooks/api/secrets/types";

import type { SecretsFlowsAdapter } from "./contract-flows";
import { secretsAccessDemo } from "./demo-access";
import { useDemoSecretAccessList } from "./demo-access-insights";
import { recordDemoCommit, secretsCommitsDemo } from "./demo-commits";
import { fakeLeaseData } from "./demo-leases";
import { secretsManagedDemo } from "./demo-managed";
import {
  deleteReminderAlert,
  saveReminderAlert,
  useReminderAlertStore
} from "./demo-reminder-channels";
import {
  childPath,
  demoMutation,
  type DemoStore,
  now,
  sanitize,
  secretAt,
  updateSecrets,
  useStore,
  within
} from "./demo-store";
import type { DemoImport, DemoSecret, DemoVersion, SecretsFixtures } from "./fixtures";

type Scoped = { projectId: string; environment: string; path: string };

const REPLICATION_FOLDER_PREFIX = "__reserve_replication_";
const reservedPathOf = (entry: { id: string; path: string }) =>
  childPath(entry.path, `${REPLICATION_FOLDER_PREFIX}${entry.id}`);

const versionsOf = (store: DemoStore, secret: DemoSecret): SecretVersions[] => {
  const history = store.get().versionHistory[secret.id] ?? [];
  const current: DemoVersion = {
    version: secret.version,
    value: secret.value ?? "",
    createdAt: secret.updatedAt,
    actor: "Sarah Lin",
    actorType: "user"
  };
  const entries = history.some((entry) => entry.version === secret.version)
    ? history
    : [current, ...history];
  return entries.map((entry) => ({
    id: `${secret.id}:v${entry.version}`,
    secretId: secret.id,
    version: entry.version,
    project: secret.projectId,
    type: SecretType.Shared,
    isDeleted: false,
    envId: secret.env,
    secretKey: secret.key,
    secretValueHidden: false,
    tags: secret.tags ?? [],
    __v: 0,
    createdAt: entry.createdAt,
    updatedAt: entry.createdAt,
    actor: { actorType: entry.actorType, name: entry.actor },
    isRedacted: Boolean(entry.redacted),
    redactedByActor: entry.redacted
      ? { username: "sarah@acme.dev", email: "sarah@acme.dev", projectMembershipId: null }
      : null,
    redactedAt: entry.redacted ? entry.createdAt : null,
    redactedByUserId: entry.redacted ? "u-sarah" : null
  }));
};

const newSecret = (
  store: DemoStore,
  scope: { projectId: string; environment: string; path: string },
  input: {
    secretKey: string;
    secretValue: string;
    secretComment?: string;
    tagIds?: string[];
    skipMultilineEncoding?: boolean | null;
    secretMetadata?: { key: string; value: string; isEncrypted?: boolean }[];
  }
): DemoSecret => {
  const timestamp = now();
  return {
    id: crypto.randomUUID(),
    projectId: scope.projectId,
    env: scope.environment,
    path: scope.path,
    key: input.secretKey,
    value: input.secretValue,
    isEmpty: input.secretValue === "",
    secretValueHidden: false,
    version: 1,
    comment: input.secretComment ?? "",
    tags: store.get().tags.filter((tag) => input.tagIds?.includes(tag.id)),
    secretMetadata: input.secretMetadata ?? [],
    skipMultilineEncoding: input.skipMultilineEncoding,
    createdAt: timestamp,
    updatedAt: timestamp
  };
};

export const upsertSecrets = (
  store: DemoStore,
  scope: { projectId: string; environment: string; path: string },
  inputs: Parameters<typeof newSecret>[2][]
) =>
  store.update((state) => {
    let { secrets } = state;
    inputs.forEach((input) => {
      const match = secretAt(scope.projectId, scope.environment, scope.path, input.secretKey);
      secrets = secrets.some(match)
        ? secrets.map((secret) =>
            match(secret)
              ? {
                  ...secret,
                  value: input.secretValue,
                  isEmpty: input.secretValue === "",
                  version: secret.version + 1,
                  updatedAt: now()
                }
              : secret
          )
        : [...secrets, newSecret(store, scope, input)];
    });
    return { ...state, secrets };
  });

const moveScoped = <T extends Scoped>(
  items: T[],
  projectId: string,
  environment: string,
  from: string,
  to: { environment: string; path: string }
) =>
  items.map((item) =>
    item.projectId === projectId && item.environment === environment && within(item.path, from)
      ? { ...item, environment: to.environment, path: to.path + item.path.slice(from.length) }
      : item
  );

const removeEnvironment = (state: SecretsFixtures, projectId: string, slug: string) => {
  const keep = (entry: { projectId: string; environment: string }) =>
    entry.projectId !== projectId || entry.environment !== slug;
  return {
    ...state,
    projects: state.projects.map((project) =>
      project.id === projectId
        ? {
            ...project,
            environments: project.environments.filter((environment) => environment.slug !== slug)
          }
        : project
    ),
    secrets: state.secrets.filter(
      (secret) => secret.projectId !== projectId || secret.env !== slug
    ),
    folders: state.folders.filter(keep),
    imports: state.imports.filter(keep),
    dynamicSecrets: state.dynamicSecrets.filter(keep),
    rotations: state.rotations.filter(
      (entry) => entry.projectId !== projectId || entry.environment.slug !== slug
    ),
    honeyTokens: state.honeyTokens.filter(
      (entry) => entry.projectId !== projectId || entry.environment.slug !== slug
    ),
    proxiedServices: state.proxiedServices.filter(
      (entry) => entry.projectId !== projectId || entry.environment.slug !== slug
    )
  };
};

const dynamicAt =
  (projectSlug: string, environmentSlug: string, path: string, name: string) =>
  (entry: SecretsFixtures["dynamicSecrets"][number]) =>
    entry.projectId === projectSlug &&
    entry.environment === environmentSlug &&
    entry.path === path &&
    entry.name === name;

const folderMoveBlocker = (
  state: SecretsFixtures,
  folder: SecretsFixtures["folders"][number]
): { blockingType: FolderMoveBlockingType; blockingPath: string } | undefined => {
  const root = childPath(folder.path, folder.name);
  const inside = (projectId: string, environment: string, path: string) =>
    projectId === folder.projectId && environment === folder.environment && within(path, root);
  const candidates: [FolderMoveBlockingType, string | undefined][] = [
    [
      "secret_rotation",
      state.rotations.find((entry) =>
        inside(entry.projectId, entry.environment.slug, entry.folder.path)
      )?.folder.path
    ],
    [
      "dynamic_secret",
      state.dynamicSecrets.find((entry) => inside(entry.projectId, entry.environment, entry.path))
        ?.path
    ],
    [
      "honey_token",
      state.honeyTokens.find((entry) =>
        inside(entry.projectId, entry.environment.slug, entry.folder.path)
      )?.folder.path
    ],
    [
      "secret_import",
      state.imports.find((entry) => inside(entry.projectId, entry.environment, entry.path))?.path
    ]
  ];
  const found = candidates.find(([, path]) => path !== undefined);
  return found ? { blockingType: found[0], blockingPath: found[1] ?? root } : undefined;
};

const DEMO_ACCESS_TOKEN = "demo-token";

const useDemoReminderSave = () => {
  const store = useStore();
  const alertStore = useReminderAlertStore();
  return async (dto: CreateReminderDTO) => {
    const { secretId } = dto;
    const reminder = {
      id: crypto.randomUUID(),
      secretId,
      message: dto.message,
      repeatDays: dto.repeatDays,
      nextReminderDate: dto.nextReminderDate,
      fromDate: dto.fromDate,
      recipients: dto.recipients
    };
    updateSecrets(
      store,
      (secret) => secret.id === secretId,
      (secret) => ({ ...secret, reminder })
    );
    const projectId = store.get().secrets.find((secret) => secret.id === secretId)?.projectId;
    if (projectId && dto.channels) saveReminderAlert(alertStore, secretId, projectId, dto.channels);
    return reminder;
  };
};

export const secretsFlowsDemo: SecretsFlowsAdapter = {
  ...secretsManagedDemo,
  ...secretsCommitsDemo,
  ...secretsAccessDemo,
  useDynamicSecretDetails: ({ projectSlug, environmentSlug, path, name }) => {
    const entry = useStore()
      .use()
      .dynamicSecrets.find(dynamicAt(projectSlug, environmentSlug, path, name));
    return {
      data: entry ? { ...entry, inputs: entry.inputs ?? {} } : undefined,
      isPending: !entry,
      error: null
    };
  },
  useCreateDynamicSecret: demoMutation((store, dto) => {
    const timestamp = now();
    store.update((state) => ({
      ...state,
      dynamicSecrets: [
        ...state.dynamicSecrets,
        {
          id: crypto.randomUUID(),
          name: dto.name,
          type: dto.provider.type,
          defaultTTL: dto.defaultTTL,
          maxTTL: dto.maxTTL,
          usernameTemplate: dto.usernameTemplate,
          metadata: dto.metadata,
          tags: dto.tags,
          inputs: dto.provider.inputs,
          createdAt: timestamp,
          updatedAt: timestamp,
          projectId: dto.projectSlug,
          environment: dto.environmentSlug,
          path: dto.path
        }
      ]
    }));
    return {};
  }),
  useUpdateDynamicSecret: demoMutation((store, dto) => {
    store.update((state) => ({
      ...state,
      dynamicSecrets: state.dynamicSecrets.map((entry) =>
        dynamicAt(dto.projectSlug, dto.environmentSlug, dto.path, dto.name)(entry)
          ? {
              ...entry,
              name: dto.data.newName ?? entry.name,
              defaultTTL: dto.data.defaultTTL ?? entry.defaultTTL,
              maxTTL: dto.data.maxTTL ?? undefined,
              inputs: dto.data.inputs ?? entry.inputs,
              usernameTemplate: dto.data.usernameTemplate ?? entry.usernameTemplate,
              metadata: dto.data.metadata ?? entry.metadata,
              updatedAt: now()
            }
          : entry
      )
    }));
    return {};
  }),
  useDeleteDynamicSecret: demoMutation((store, dto) => {
    store.update((state) => ({
      ...state,
      dynamicSecrets: state.dynamicSecrets.filter(
        (entry) => !dynamicAt(dto.projectSlug, dto.environmentSlug, dto.path, dto.name)(entry)
      )
    }));
    return {};
  }),
  useSshCaPublicKey: ({ dynamicSecretId, enabled = true }) => {
    if (!dynamicSecretId || !enabled) return { data: undefined, isPending: true, error: null };
    return {
      data: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeDemoCaKeyForPreviewOnly0000000000000 infisical-demo-ca",
      isPending: false,
      error: null
    };
  },
  useSshCaSetupCommand: (dynamicSecretId) =>
    `curl -H "Authorization: Bearer ${DEMO_ACCESS_TOKEN}" "${window.location.origin}/api/v1/dynamic-secrets/ssh-ca-setup/${dynamicSecretId}" | sudo bash`,
  useDynamicSecretLeases: ({ projectSlug, environmentSlug, path, dynamicSecretName, enabled }) => {
    const state = useStore().use();
    const entry = state.dynamicSecrets.find(
      dynamicAt(projectSlug, environmentSlug, path, dynamicSecretName)
    );
    if (enabled === false || !entry) return { data: undefined, isPending: true, error: null };
    return { data: state.leases[entry.id] ?? [], isPending: false, error: null };
  },
  useCreateDynamicSecretLease: demoMutation((store, dto) => {
    const entry = store
      .get()
      .dynamicSecrets.find(
        dynamicAt(dto.projectSlug, dto.environmentSlug, dto.path, dto.dynamicSecretName)
      );
    if (!entry) throw new Error("Dynamic secret not found");
    const expireAt = new Date(
      Date.now() + (ms(dto.ttl ?? entry.defaultTTL) || 3600000)
    ).toISOString();
    const lease = {
      id: crypto.randomUUID(),
      version: 1,
      expireAt,
      dynamicSecretId: entry.id,
      createdAt: now(),
      updatedAt: now()
    };
    store.update((state) => ({
      ...state,
      leases: { ...state.leases, [entry.id]: [...(state.leases[entry.id] ?? []), lease] }
    }));
    return { lease, data: fakeLeaseData(dto.provider, entry.name, expireAt, dto.config) };
  }),
  useRenewDynamicSecretLease: demoMutation((store, dto) => {
    store.update((state) => ({
      ...state,
      leases: Object.fromEntries(
        Object.entries(state.leases).map(([key, leases]) => [
          key,
          leases.map((lease) =>
            lease.id === dto.leaseId
              ? {
                  ...lease,
                  expireAt: new Date(
                    new Date(lease.expireAt).getTime() + (ms(dto.ttl ?? "1h") || 0)
                  ).toISOString()
                }
              : lease
          )
        ])
      )
    }));
    return {};
  }),
  useRevokeDynamicSecretLease: demoMutation((store, dto) => {
    store.update((state) => ({
      ...state,
      leases: Object.fromEntries(
        Object.entries(state.leases).map(([key, leases]) => [
          key,
          leases.filter((lease) => lease.id !== dto.leaseId)
        ])
      )
    }));
    return {};
  }),
  useSecretVersions: ({ secretId }) => {
    const store = useStore();
    const state = store.use();
    const secret = state.secrets.find((entry) => entry.id === secretId);
    return {
      data: secret ? versionsOf(store, secret) : undefined,
      isPending: !secret,
      error: null
    };
  },
  useSecretVersionValue: ({ secretId, version }, options) => {
    const state = useStore().use();
    if (options?.enabled === false)
      return { data: undefined, isPending: true, error: null, refetch: async () => undefined };
    const secret = state.secrets.find((entry) => entry.id === secretId);
    const entry = state.versionHistory[secretId]?.find((item) => item.version === version);
    let value = entry?.value;
    if (entry?.redacted) value = "";
    else if (value === undefined && secret?.version === version) value = secret.value;
    return { data: value, isPending: false, error: null, refetch: async () => undefined };
  },
  useRedactSecretVersion: demoMutation((store, { versionId, secretId }) => {
    const version = Number(versionId.split(":v").at(-1));
    const secret = store.get().secrets.find((entry) => entry.id === secretId);
    if (!secret) return {};
    store.update((state) => ({
      ...state,
      versionHistory: {
        ...state.versionHistory,
        [secretId]: versionsOf(store, secret).map((entry) => ({
          version: entry.version,
          value:
            state.versionHistory[secretId]?.find((item) => item.version === entry.version)?.value ??
            (entry.version === secret.version ? (secret.value ?? "") : ""),
          createdAt: entry.createdAt,
          actor: entry.actor?.name ?? "Sarah Lin",
          actorType: entry.actor?.actorType ?? "user",
          redacted: entry.isRedacted || entry.version === version
        }))
      }
    }));
    return {};
  }),
  useSecretAccessList: useDemoSecretAccessList,
  useCreateSharedSecret: demoMutation(() => ({ id: crypto.randomUUID() })),
  useCreateReminder: (secretId) => {
    const save = useDemoReminderSave();
    return { isPending: false, mutateAsync: (dto) => save({ ...dto, secretId }) };
  },
  useAddReminderIfAbsent: () => {
    const store = useStore();
    const save = useDemoReminderSave();
    return async (dto) => {
      if (store.get().secrets.find((secret) => secret.id === dto.secretId)?.reminder)
        return "exists";
      await save(dto);
      return "created";
    };
  },
  useDeleteReminder: (secretId) => {
    const store = useStore();
    const alertStore = useReminderAlertStore();
    return {
      isPending: false,
      mutateAsync: async ({ reminderId }) => {
        updateSecrets(
          store,
          (secret) => secret.id === secretId,
          (secret) => ({
            ...secret,
            reminder: undefined,
            reminderRepeatDays: undefined,
            reminderNote: undefined
          })
        );
        deleteReminderAlert(alertStore, secretId);
        return { id: reminderId, secretId };
      }
    };
  },
  useProjectFolders: (projectId) => {
    const state = useStore().use();
    const project = state.projects.find((entry) => entry.id === projectId);
    return {
      data: Object.fromEntries(
        (project?.environments ?? []).map((environment) => [
          environment.id,
          {
            ...environment,
            folders: [
              { id: `${projectId}:${environment.slug}:root`, name: "root", path: "/" },
              ...state.folders
                .filter(
                  (folder) =>
                    folder.projectId === projectId && folder.environment === environment.slug
                )
                .map((folder) => ({
                  id: folder.id,
                  name: folder.name,
                  description: folder.description,
                  path: childPath(folder.path, folder.name)
                }))
            ]
          }
        ])
      ),
      isPending: false,
      error: null
    };
  },
  useSecretsAt: ({ projectId, environment, secretPath = "/", viewSecretValue, options }) => {
    const state = useStore().use();
    if (options?.enabled === false) return { data: undefined, isPending: true, error: null };
    return {
      data: state.secrets
        .filter(
          (secret) =>
            secret.projectId === projectId &&
            secret.env === environment &&
            secret.path === secretPath
        )
        .map((secret) => ({
          ...sanitize(secret),
          ...(viewSecretValue ? { value: secret.value } : {})
        })),
      isPending: false,
      error: null
    };
  },
  useSecretsBelow: ({ projectId, environment, enabled = true }) => {
    const { secrets } = useStore().use();
    const data = useMemo(() => {
      const byPath: Record<string, ReturnType<typeof sanitize>[]> = {};
      secrets
        .filter((secret) => secret.projectId === projectId && secret.env === environment)
        .forEach((secret) => {
          (byPath[secret.path] ??= []).push(sanitize(secret));
        });
      return byPath;
    }, [secrets, projectId, environment]);
    if (!enabled) return { data: undefined, isPending: true, error: null };
    return { data, isPending: false, error: null };
  },
  useFetchSecretsAt: () => {
    const store = useStore();
    return ({ projectId, environment, secretPath = "/" }) =>
      Promise.resolve(
        store
          .get()
          .secrets.filter(
            (secret) =>
              secret.projectId === projectId &&
              secret.env === environment &&
              secret.path === secretPath
          )
          .map(sanitize)
      );
  },
  useCreateSecretBatch: demoMutation((store, dto) => {
    upsertSecrets(
      store,
      { projectId: dto.projectId, environment: dto.environment, path: dto.secretPath },
      dto.secrets
    );
    return {};
  }),
  useUpdateSecretBatch: demoMutation((store, dto) => {
    const { tags } = store.get();
    dto.secrets.forEach((input) =>
      updateSecrets(
        store,
        secretAt(dto.projectId, dto.environment, dto.secretPath, input.secretKey),
        (secret) =>
          input.type === SecretType.Personal
            ? { ...secret, idOverride: `${secret.id}:override`, valueOverride: input.secretValue }
            : {
                ...secret,
                value: input.secretValue ?? secret.value,
                isEmpty: (input.secretValue ?? secret.value) === "",
                comment: input.secretComment ?? secret.comment,
                tags: input.tagIds
                  ? tags.filter((tag) => input.tagIds?.includes(tag.id))
                  : secret.tags,
                secretMetadata: input.secretMetadata ?? secret.secretMetadata,
                skipMultilineEncoding: input.skipMultilineEncoding ?? secret.skipMultilineEncoding,
                version:
                  input.secretValue !== undefined && input.secretValue !== secret.value
                    ? secret.version + 1
                    : secret.version,
                updatedAt: now()
              }
      )
    );
    return {};
  }),
  useMoveSecrets: demoMutation((store, dto) => {
    store.update((state) => {
      const moving = state.secrets.filter((secret) => dto.secretIds.includes(secret.id));
      const keys = moving.map((secret) => secret.key);
      const conflicts = state.secrets.filter(
        (secret) =>
          secret.projectId === dto.projectId &&
          secret.env === dto.destinationEnvironment &&
          secret.path === dto.destinationSecretPath &&
          keys.includes(secret.key)
      );
      const blocked = dto.shouldOverwrite ? [] : conflicts.map((secret) => secret.key);
      return {
        ...state,
        secrets: state.secrets
          .filter((secret) => !dto.shouldOverwrite || !conflicts.includes(secret))
          .map((secret) =>
            dto.secretIds.includes(secret.id) && !blocked.includes(secret.key)
              ? {
                  ...secret,
                  env: dto.destinationEnvironment,
                  path: dto.destinationSecretPath,
                  updatedAt: now()
                }
              : secret
          )
      };
    });
    return { isSourceUpdated: true, isDestinationUpdated: true };
  }),
  useFoldersMoveEligibility: (folderIds, enabled = true) => {
    const state = useStore().use();
    if (!enabled || !folderIds.length)
      return { isChecking: false, canMove: false, blockedFolders: [], foldersWithRbacPolicies: [] };
    const seen = new Set<string>();
    const blockedFolders = folderIds.flatMap((folderId) => {
      const folder = state.folders.find((entry) => entry.id === folderId);
      if (!folder || seen.has(folder.name)) return [];
      const blocker = folderMoveBlocker(state, folder);
      if (!blocker) return [];
      seen.add(folder.name);
      return [{ folderName: folder.name, ...blocker }];
    });
    return {
      isChecking: false,
      canMove: blockedFolders.length === 0,
      blockedFolders,
      foldersWithRbacPolicies: []
    };
  },
  useFoldersMoveDestinationEligibility: () => ({
    isChecking: false,
    isDestinationBlocked: false,
    blockedDestinations: [],
    hasError: false
  }),
  useMoveFolder: demoMutation((store, dto) => {
    const folder = store.get().folders.find((entry) => entry.id === dto.folderId);
    if (!folder) throw new Error("Folder not found");
    const from = childPath(folder.path, folder.name);
    const to = {
      environment: dto.destinationEnvironment,
      path: childPath(dto.destinationPath, folder.name)
    };
    store.update((state) => ({
      ...state,
      folders: moveScoped(
        state.folders.map((entry) =>
          entry.id === folder.id
            ? { ...entry, environment: dto.destinationEnvironment, path: dto.destinationPath }
            : entry
        ),
        folder.projectId,
        folder.environment,
        from,
        to
      ),
      imports: moveScoped(state.imports, folder.projectId, folder.environment, from, to),
      dynamicSecrets: moveScoped(
        state.dynamicSecrets,
        folder.projectId,
        folder.environment,
        from,
        to
      ),
      secrets: state.secrets.map((secret) =>
        secret.projectId === folder.projectId &&
        secret.env === folder.environment &&
        within(secret.path, from)
          ? { ...secret, env: to.environment, path: to.path + secret.path.slice(from.length) }
          : secret
      )
    }));
    return {
      folderId: folder.id,
      sourceEnvironment: folder.environment,
      sourcePath: folder.path,
      destinationEnvironment: dto.destinationEnvironment,
      destinationPath: dto.destinationPath,
      hasApprovalRequests: false
    };
  }),
  useCreateCommit: demoMutation((store, dto) => {
    const scope = { projectId: dto.projectId, environment: dto.environment, path: dto.secretPath };
    const snapshotOf = (key: string) => {
      const secret = store
        .get()
        .secrets.find(secretAt(dto.projectId, dto.environment, dto.secretPath, key));
      return secret && { name: secret.key, value: secret.value, comment: secret.comment };
    };
    const secretChanges = dto.pendingChanges.secrets.map((change) => ({
      key: ("newSecretName" in change && change.newSecretName) || change.secretKey,
      type: "secret" as const,
      before: change.type === PendingAction.Create ? undefined : snapshotOf(change.secretKey)
    }));
    dto.pendingChanges.secrets.forEach((change) => {
      const match = secretAt(dto.projectId, dto.environment, dto.secretPath, change.secretKey);
      if (change.type === PendingAction.Create) {
        upsertSecrets(store, scope, [{ ...change, tagIds: change.tags?.map((tag) => tag.id) }]);
        return;
      }
      if (change.type === PendingAction.Delete) {
        updateSecrets(store, match, () => null);
        return;
      }
      const { tags } = store.get();
      updateSecrets(store, match, (secret) => ({
        ...secret,
        key: change.newSecretName ?? secret.key,
        value: change.secretValue ?? secret.value,
        isEmpty: (change.secretValue ?? secret.value) === "",
        comment: change.secretComment ?? secret.comment,
        tags: change.tags
          ? tags.filter((tag) => change.tags?.some((entry) => entry.id === tag.id))
          : secret.tags,
        secretMetadata: change.secretMetadata ?? secret.secretMetadata,
        skipMultilineEncoding: change.skipMultilineEncoding ?? secret.skipMultilineEncoding,
        version: change.secretValue !== undefined ? secret.version + 1 : secret.version,
        updatedAt: now()
      }));
    });
    store.update((state) => {
      let { folders } = state;
      dto.pendingChanges.folders.forEach((change) => {
        if (change.type === PendingAction.Create)
          folders = [
            ...folders,
            {
              id: crypto.randomUUID(),
              name: change.folderName,
              description: change.description ?? "",
              ...scope
            }
          ];
        else if (change.type === PendingAction.Update)
          folders = folders.map((folder) =>
            folder.id === change.id
              ? { ...folder, name: change.folderName, description: change.description ?? "" }
              : folder
          );
        else folders = folders.filter((folder) => folder.id !== change.id);
      });
      return { ...state, folders };
    });
    recordDemoCommit(store, {
      projectId: dto.projectId,
      environment: dto.environment,
      path: dto.secretPath,
      message: dto.message,
      actor: "Sarah Lin",
      changes: [
        ...secretChanges.map(({ key, ...change }) => ({ ...change, after: snapshotOf(key) })),
        ...dto.pendingChanges.folders.map((change) => ({
          type: "folder" as const,
          before: change.type === PendingAction.Create ? undefined : { name: change.folderName },
          after:
            change.type === PendingAction.Delete
              ? undefined
              : { name: change.folderName, description: change.description ?? "" }
        }))
      ]
    });
    return {
      commitId: crypto.randomUUID(),
      approval: null,
      secrets: { created: [], updated: [], deleted: [] },
      folders: { created: [], updated: [], deleted: [] }
    };
  }),
  useDeleteEnvironment: demoMutation((store, dto) => {
    const project = store.get().projects.find((entry) => entry.id === dto.projectId);
    const environment = project?.environments.find((entry) => entry.id === dto.id);
    if (environment)
      store.update((state) => removeEnvironment(state, dto.projectId, environment.slug));
    return {};
  }),
  useCreateSecretImport: demoMutation((store, dto) => {
    const project = store.get().projects.find((entry) => entry.id === dto.projectId);
    const { sourceProjectId } = dto.import;
    const source = sourceProjectId
      ? {
          id: `${sourceProjectId}-${dto.import.environment}`,
          slug: dto.import.environment,
          name: dto.import.environment,
          projectId: sourceProjectId
        }
      : project?.environments.find((entry) => entry.slug === dto.import.environment);
    const destination = project?.environments.find((entry) => entry.slug === dto.environment);
    if (!source || !destination) throw new Error("Source environment not found");
    const timestamp = now();
    const id = crypto.randomUUID();
    const folderId = `${dto.projectId}:${dto.environment}:${dto.path ?? "/"}`;
    store.update((state) => {
      const last = Math.max(
        0,
        ...state.imports
          .filter((entry) => entry.folderId === folderId)
          .map((entry) => Number(entry.position))
      );
      const reserved = dto.isReplication
        ? [
            {
              id: crypto.randomUUID(),
              folderId,
              importPath: reservedPathOf({ id, path: dto.path ?? "/" }),
              importEnv: destination,
              position: String(last + 2),
              createdAt: timestamp,
              updatedAt: timestamp,
              isReserved: true,
              projectId: dto.projectId,
              environment: dto.environment,
              path: dto.path ?? "/"
            }
          ]
        : [];
      return {
        ...state,
        imports: [
          ...state.imports,
          {
            id,
            folderId,
            importPath: dto.import.path,
            importEnv: source,
            sourceProjectName: sourceProjectId,
            position: String(last + 1),
            createdAt: timestamp,
            updatedAt: timestamp,
            isReplication: dto.isReplication,
            isReplicationSuccess: dto.isReplication ? true : undefined,
            replicationStatus: dto.isReplication ? "succeeded" : undefined,
            lastReplicated: dto.isReplication ? timestamp : undefined,
            projectId: dto.projectId,
            environment: dto.environment,
            path: dto.path ?? "/"
          },
          ...reserved
        ]
      };
    });
    return {};
  }),
  useUpdateSecretImport: demoMutation((store, dto) => {
    const target = dto.import.position;
    const moving = store.get().imports.find((entry) => entry.id === dto.id);
    if (!moving) throw new Error("Secret import not found");
    if (!target) return {};
    const from = Number(moving.position);
    const folder = store
      .get()
      .imports.filter((entry) => entry.folderId === moving.folderId)
      .sort((a, b) => Number(a.position) - Number(b.position));
    const positions = new Map<string, number>([[moving.id, target]]);
    if (moving.isReplication) {
      const reserved = folder.find(
        (entry) => entry.isReserved && entry.importPath === reservedPathOf(moving)
      );
      const others = folder.filter((entry) => entry.id !== moving.id && entry.id !== reserved?.id);
      const displaced = others.findIndex((entry) => Number(entry.position) === target);
      const insert = displaced === -1 ? others.length : displaced + (target > from ? 1 : 0);
      others.forEach((entry, index) =>
        positions.set(entry.id, index + 1 + (index >= insert ? 2 : 0))
      );
      positions.set(moving.id, insert + 1);
      if (reserved) positions.set(reserved.id, insert + 2);
    } else {
      folder.forEach((entry) => {
        const position = Number(entry.position);
        if (entry.id === moving.id) return;
        if (target > from && position > from && position <= target)
          positions.set(entry.id, position - 1);
        if (target < from && position >= target && position < from)
          positions.set(entry.id, position + 1);
      });
    }
    store.update((state) => ({
      ...state,
      imports: state.imports.map((entry) => {
        const position = positions.get(entry.id);
        return position === undefined ? entry : { ...entry, position: String(position) };
      })
    }));
    return {};
  }),
  useDeleteSecretImport: demoMutation((store, dto) => {
    const removing = store.get().imports.find((entry) => entry.id === dto.id);
    if (!removing) return {};
    const isPair = (entry: DemoImport) =>
      entry.id === removing.id ||
      Boolean(
        removing.isReplication &&
        entry.isReserved &&
        entry.folderId === removing.folderId &&
        entry.importPath === reservedPathOf(removing)
      );
    const shift = removing.isReplication ? 2 : 1;
    store.update((state) => ({
      ...state,
      imports: state.imports
        .filter((entry) => !isPair(entry))
        .map((entry) =>
          entry.folderId === removing.folderId && Number(entry.position) > Number(removing.position)
            ? { ...entry, position: String(Number(entry.position) - shift) }
            : entry
        )
    }));
    return {};
  }),
  useResyncSecretImport: demoMutation((store, dto) => {
    store.update((state) => ({
      ...state,
      imports: state.imports.map((entry) =>
        entry.id === dto.id
          ? {
              ...entry,
              isReplicationSuccess: true,
              replicationStatus: "succeeded",
              lastReplicated: now()
            }
          : entry
      )
    }));
    return {};
  })
};
