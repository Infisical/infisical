import { useRouterState } from "@tanstack/react-router";

import { AgentVaultSessionLogStorageType } from "@app/hooks/api/agentVault/enums";
import type {
  TAgentVaultAccess,
  TAgentVaultSessionLogReadCheck,
  TAgentVaultSessionLogSettingsState
} from "@app/hooks/api/agentVault/types";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import type { TAppConnection } from "@app/hooks/api/appConnections/types";
import { AwsConnectionMethod } from "@app/hooks/api/appConnections/types/aws-connection";

import { V4_DEMO_ORG_ID } from "../../mode";
import {
  agentVaultDemoStore,
  demoAllowedApps,
  demoProject,
  updateDemoAllowedApps
} from "../agent-vault-demo-store";
import { createFixtureStore, fixtureMutation } from "../fixture-store";
import { demoConnectionStore, useDemoConnections } from "../integrations/demo";
import type { AgentVaultSettingsAdapter, TSessionLogPlan } from "./contract";

const PLATFORM = "agent-platform";
const ORG_CONNECTION_ID = "8f2c6a1e-4b7d-4e3a-9c51-2d6e8f0a1b37";
const PLATFORM_CONNECTION_ID = "4d9e1b6c-7a2f-4c8e-b3d5-6f0a2c4e8b19";

const plan: TSessionLogPlan = {
  agentVaultManagedStorage: true,
  agentVaultByoS3: true,
  agentVaultSessionLogRetentionDays: 30
};

const FREE_LIMIT = 5000;
const FREE_USAGE: Record<string, { used: number; warn: boolean }> = {
  under: { used: 1240, warn: false },
  near: { used: 4210, warn: true },
  over: { used: FREE_LIMIT, warn: true }
};

const accessFor = (scenario: unknown): TAgentVaultAccess => {
  const usage = typeof scenario === "string" ? FREE_USAGE[scenario] : undefined;
  if (!usage) return { state: "plan", allowed: true, freeUsage: null, warn: false };
  const now = new Date();
  const isLimitReached = usage.used >= FREE_LIMIT;
  return {
    state: isLimitReached ? "limit-reached" : "free",
    allowed: !isLimitReached,
    freeUsage: {
      used: usage.used,
      limit: FREE_LIMIT,
      resetsAt: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString()
    },
    warn: usage.warn
  };
};

const connection = (
  id: string,
  name: string,
  method: AwsConnectionMethod,
  createdAt: string,
  projectId: string | null,
  description: string | null = null
) =>
  ({
    id,
    app: AppConnection.AWS,
    name,
    method,
    credentials: {},
    description,
    version: 1,
    orgId: V4_DEMO_ORG_ID,
    projectId,
    createdAt,
    updatedAt: createdAt
  }) as TAppConnection;

const connections = createFixtureStore<TAppConnection[]>([
  connection(
    ORG_CONNECTION_ID,
    "aws-production",
    AwsConnectionMethod.AssumeRole,
    "2025-09-14T10:20:00Z",
    null,
    "Production account 4417"
  ),
  connection(
    PLATFORM_CONNECTION_ID,
    "aws-agent-logs",
    AwsConnectionMethod.AssumeRole,
    "2026-10-31T09:12:00Z",
    PLATFORM,
    "Writes agent session logs to the platform bucket"
  ),
  connection(
    "b5a3e7c1-0d2f-4a6b-8e9c-1f3d5b7a9c20",
    "aws-agent-logs-legacy",
    AwsConnectionMethod.AccessKey,
    "2026-11-01T16:40:00Z",
    PLATFORM
  )
]);

const settings = createFixtureStore<Record<string, TAgentVaultSessionLogSettingsState>>({
  [PLATFORM]: {
    settings: {
      enabled: true,
      storage: {
        type: AgentVaultSessionLogStorageType.External,
        appConnectionId: PLATFORM_CONNECTION_ID,
        bucket: "acme-agent-session-logs",
        region: "us-east-1",
        keyPrefix: "agent-platform"
      }
    },
    defaultStorage: { configured: true }
  }
});

const emptyState: TAgentVaultSessionLogSettingsState = {
  settings: { enabled: false, storage: { type: AgentVaultSessionLogStorageType.Default } },
  defaultStorage: { configured: true }
};

// Prototype: the demo bucket already allows reads, so no CORS warning shows while presenting.
const readableBuckets = createFixtureStore<string[]>(["acme-agent-session-logs"]);

const stateOf = (all: Record<string, TAgentVaultSessionLogSettingsState>, projectId: string) =>
  all[projectId] ?? emptyState;

const readCheckOf = (projectId: string): TAgentVaultSessionLogReadCheck | null => {
  const saved = stateOf(settings.get(), projectId).settings;
  if (!saved?.enabled || saved.storage.type !== AgentVaultSessionLogStorageType.External)
    return null;
  const { bucket, region } = saved.storage;
  return {
    status: readableBuckets.get().includes(bucket) ? "readable" : "cors-missing",
    host: `${bucket}.s3.${region}.amazonaws.com`
  };
};

const storeOf = (connectionId: string) =>
  connections.get().some((entry) => entry.id === connectionId) ? connections : demoConnectionStore;

const useAwsConnections = () => {
  const own = connections.use();
  const created = useDemoConnections(AppConnection.AWS);
  return [...own, ...created.filter((entry) => !own.some(({ id }) => id === entry.id))];
};

export const agentVaultSettingsDemo: AgentVaultSettingsAdapter = {
  useAccess: () => {
    const scenario = useRouterState({
      select: (state) => (state.location.search as { freeUsage?: unknown }).freeUsage
    });
    return { data: accessFor(scenario), isPending: false, error: null };
  },
  useSessionLogPlan: () => ({ data: plan, isPending: false, error: null }),
  useSessionLogSettings: (_, projectId) => ({
    data: stateOf(settings.use(), projectId),
    isPending: false,
    error: null
  }),
  useSessionLogHealth: () => ({ data: { connectionError: null }, isPending: false, error: null }),
  useSessionLogReadCheck: (_, projectId, enabled = true) => {
    settings.use();
    readableBuckets.use();
    return { data: enabled ? readCheckOf(projectId) : undefined, isPending: false, error: null };
  },
  useSessionLogReadCheckActions: (_, projectId) => ({
    fetch: async () => readCheckOf(projectId),
    recheck: () => {
      const saved = stateOf(settings.get(), projectId).settings;
      if (saved?.storage.type !== AgentVaultSessionLogStorageType.External) return;
      const { bucket } = saved.storage;
      readableBuckets.update((current) => [...new Set([...current, bucket])]);
    }
  }),
  useUpdateSessionLogSettings: (_, projectId) => ({
    isPending: false,
    mutateAsync: async (request) => {
      const current = stateOf(settings.get(), projectId);
      const next: TAgentVaultSessionLogSettingsState = {
        ...current,
        settings: request.enabled
          ? {
              enabled: true,
              storage:
                request.storage.type === AgentVaultSessionLogStorageType.Default
                  ? request.storage
                  : { ...request.storage, keyPrefix: request.storage.keyPrefix || null }
            }
          : {
              enabled: false,
              storage: { type: AgentVaultSessionLogStorageType.Default }
            }
      };
      settings.update((all) => ({ ...all, [projectId]: next }));
      return next;
    }
  }),
  useAllowedApps: (_, projectId) => ({
    data: demoAllowedApps(demoProject(agentVaultDemoStore.use(), projectId)),
    isPending: false,
    error: null
  }),
  useUpdateAllowedApps: (_, projectId) => ({
    isPending: false,
    mutateAsync: async (request) => updateDemoAllowedApps(projectId, request)
  }),
  useProjectConnections: (projectId, options) => {
    const all = useAwsConnections();
    return {
      data:
        options?.enabled === false
          ? undefined
          : all.filter((entry) => entry.projectId === projectId),
      isPending: false,
      error: null
    };
  },
  useAvailableConnections: (app, projectId, options) => {
    const all = useAwsConnections();
    return {
      data:
        options?.enabled === false
          ? undefined
          : all
              .filter(
                (entry) => entry.app === app && (!entry.projectId || entry.projectId === projectId)
              )
              .map(({ id, name, projectId: owner }) => ({ id, name, projectId: owner })),
      isPending: false,
      error: null
    };
  },
  useUpdateConnection: fixtureMutation(({ connectionId, name, description }) => {
    const owner = storeOf(connectionId);
    owner.update((entries) =>
      entries.map((entry) =>
        entry.id === connectionId
          ? {
              ...entry,
              name: name ?? entry.name,
              description: description === undefined ? entry.description : description,
              updatedAt: new Date().toISOString()
            }
          : entry
      )
    );
    return owner.get().find((entry) => entry.id === connectionId) as TAppConnection;
  }),
  useDeleteConnection: fixtureMutation(({ connectionId }) => {
    const owner = storeOf(connectionId);
    const removed = owner.get().find((entry) => entry.id === connectionId) as TAppConnection;
    owner.update((entries) => entries.filter((entry) => entry.id !== connectionId));
    return removed;
  })
};
