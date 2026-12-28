import { MCP_APP_MAP } from "@app/helpers/agentVaultMcpApps";
import { isManagedMcpGateway } from "@app/helpers/agentVaultMcpGateways";
import {
  AgentVaultMcpGatewayHosting,
  AgentVaultServiceType,
  AgentVaultSessionSource,
  AgentVaultSessionStatus,
  isNativeServiceType
} from "@app/hooks/api/agentVault/enums";
import type {
  TAgentVaultAccessBundleListItem,
  TAgentVaultAllowedApps,
  TAgentVaultGitHubInstallation,
  TAgentVaultGrantTarget,
  TAgentVaultHook,
  TAgentVaultManagedMcpGateway,
  TAgentVaultMcpGateway,
  TAgentVaultMember,
  TAgentVaultProxy,
  TAgentVaultService,
  TAgentVaultSession,
  TAgentVaultSkill,
  TAgentVaultSkillFile,
  TAgentVaultSkillVersion,
  TAgentVaultVariable,
  TUpdateAgentVaultAllowedAppsDTO
} from "@app/hooks/api/agentVault/types";
import type { TAvailableAppConnection } from "@app/hooks/api/appConnections/types";

import { createFixtureStore } from "./fixture-store";

export type TDemoBundle = {
  id: string;
  name: string;
  description: string | null;
  createdAt: string;
  updatedAt: string;
  serviceIds: string[];
  skillIds: string[];
  members: TAgentVaultMember[];
};

export type TDemoSkill = {
  skill: Omit<TAgentVaultSkill, "accessBundles" | "isGranted">;
  versions: (TAgentVaultSkillVersion & { files: TAgentVaultSkillFile[] })[];
};

export type TDemoHook = Omit<TAgentVaultHook, "projectId" | "usedBy">;

// The stored allowed-apps row: null until an admin first saves, which lets every app connect.
export type TDemoAllowedApps = { apps: Record<string, boolean>; allowOtherApps: boolean };

export type TDemoProject = {
  bundles: TDemoBundle[];
  services: TAgentVaultService[];
  githubConnections: (TAvailableAppConnection & { installation: TAgentVaultGitHubInstallation })[];
  hooks: TDemoHook[];
  variables: TAgentVaultVariable[];
  skills: TDemoSkill[];
  proxies: TAgentVaultProxy[];
  mcpGateways: TAgentVaultMcpGateway[];
  sessions: TAgentVaultSession[];
  allowedApps: TDemoAllowedApps | null;
  // The members of each service and skill granted on its own, by demoGrantKey.
  directGrants: Record<string, TAgentVaultMember[]>;
};

export const demoGrantKey = ({ type, id }: TAgentVaultGrantTarget) => `${type}:${id}`;

type TDemoState = { projects: Record<string, TDemoProject>; counter: number };

const EMPTY_PROJECT: TDemoProject = {
  bundles: [],
  services: [],
  githubConnections: [],
  hooks: [],
  variables: [],
  skills: [],
  proxies: [],
  mcpGateways: [],
  sessions: [],
  allowedApps: null,
  directGrants: {}
};

export const agentVaultDemoStore = createFixtureStore<TDemoState>({ projects: {}, counter: 100 });

export const demoProject = (state: TDemoState, projectId: string) =>
  state.projects[projectId] ?? EMPTY_PROJECT;

export const updateDemoProject = (
  projectId: string,
  change: (project: TDemoProject) => TDemoProject
) =>
  agentVaultDemoStore.update((state) => ({
    ...state,
    projects: { ...state.projects, [projectId]: change(demoProject(state, projectId)) }
  }));

export const seedDemoProject = (projectId: string, seed: Partial<TDemoProject>) =>
  updateDemoProject(projectId, (project) => ({ ...project, ...seed }));

const MANAGED_MCP_GATEWAY_CREATED_AT = new Date(Date.now() - 40 * 24 * 60 * 60_000).toISOString();

export const demoManagedMcpUrl = (projectId: string) =>
  `${window.location.origin}/api/agent-vault/projects/${projectId}/mcp`;

const demoManagedMcpGateway = (projectId: string, isOff: boolean): TAgentVaultManagedMcpGateway => {
  const id = `managed-mcp-gateway-${projectId}`;
  return {
    id,
    projectId,
    name: "Managed by Infisical",
    description: null,
    hosting: AgentVaultMcpGatewayHosting.Managed,
    enabled: !isOff,
    isAvailable: true,
    unavailableReason: null,
    mcpUrl: demoManagedMcpUrl(projectId),
    publicUrl: null,
    heartbeat: null,
    isHealthy: !isOff,
    pollInterval: 60,
    createdAt: MANAGED_MCP_GATEWAY_CREATED_AT,
    updatedAt: MANAGED_MCP_GATEWAY_CREATED_AT
  };
};

// The server gives every Agent Vault project a managed MCP gateway, first in its list, so a demo project that hasn't
// stored one lists it as it was created. isOff (?managedMcpGateway=off) shows it turned off until someone turns it on.
export const withDemoManagedMcpGateway = (
  project: TDemoProject,
  projectId: string,
  isOff = false
): TAgentVaultMcpGateway[] =>
  project.mcpGateways.some(isManagedMcpGateway)
    ? project.mcpGateways
    : [demoManagedMcpGateway(projectId, isOff), ...project.mcpGateways];

export const demoManagedMcpGatewayOf = (project: TDemoProject, projectId: string) =>
  project.mcpGateways.find(isManagedMcpGateway) ?? demoManagedMcpGateway(projectId, false);

const hostPatternsOf = (service: TAgentVaultService) =>
  service.type === AgentVaultServiceType.Http || service.type === AgentVaultServiceType.Mcp
    ? service.hostPattern.split(",").map((host) => host.trim())
    : [];

export const demoBundleServices = (project: TDemoProject, bundle: TDemoBundle) =>
  bundle.serviceIds
    .map((id) => project.services.find((service) => service.id === id))
    .filter((service): service is TAgentVaultService => Boolean(service));

export const demoBundleListItem = (
  project: TDemoProject,
  bundle: TDemoBundle
): TAgentVaultAccessBundleListItem => {
  const services = demoBundleServices(project, bundle);
  return {
    id: bundle.id,
    name: bundle.name,
    description: bundle.description,
    createdAt: bundle.createdAt,
    updatedAt: bundle.updatedAt,
    serviceCount: services.length,
    memberCount: bundle.members.length,
    hostPatterns: [...new Set(services.flatMap(hostPatternsOf))],
    nativeServices: services
      .filter((service) => isNativeServiceType(service.type))
      .map((service) => ({ name: service.name, type: service.type })),
    servicesRequiringSetup: services
      .filter((service) => Boolean(service.personalValues && !service.personalValues.isConfigured))
      .map((service) => ({ id: service.id, name: service.name }))
  };
};

const DEMO_KNOWN_APPS = Object.entries(MCP_APP_MAP).map(([key, { name }]) => ({ key, name }));

// The server's rule: an app with no switch of its own, including one recognized after the row was saved, follows
// Other apps.
export const isDemoAppAllowed = (config: TDemoAllowedApps | null, key: string | null) => {
  if (!config) return true;
  if (key !== null && key in config.apps) return config.apps[key];
  return config.allowOtherApps;
};

export const demoAllowedApps = (project: TDemoProject): TAgentVaultAllowedApps => ({
  apps: DEMO_KNOWN_APPS.map(({ key, name }) => ({
    key,
    name,
    allowed: isDemoAppAllowed(project.allowedApps, key)
  })),
  allowOtherApps: project.allowedApps?.allowOtherApps ?? true
});

// The first save stores every known app, so turning Other apps off later never blocks one of them. A save revokes the
// active app sessions of every app it blocks.
export const updateDemoAllowedApps = (
  projectId: string,
  { apps, allowOtherApps }: TUpdateAgentVaultAllowedAppsDTO
) => {
  const revokedAt = new Date().toISOString();
  updateDemoProject(projectId, (project) => {
    const current = project.allowedApps ?? {
      apps: Object.fromEntries(DEMO_KNOWN_APPS.map(({ key }) => [key, true])),
      allowOtherApps: true
    };
    const next = {
      apps: { ...current.apps, ...apps },
      allowOtherApps: allowOtherApps ?? current.allowOtherApps
    };
    return {
      ...project,
      allowedApps: next,
      sessions: project.sessions.map((session) =>
        session.source === AgentVaultSessionSource.App &&
        session.status === AgentVaultSessionStatus.Active &&
        session.client &&
        !isDemoAppAllowed(next, session.client.key)
          ? { ...session, status: AgentVaultSessionStatus.Revoked, revokedAt }
          : session
      )
    };
  });
  return demoAllowedApps(demoProject(agentVaultDemoStore.get(), projectId));
};
