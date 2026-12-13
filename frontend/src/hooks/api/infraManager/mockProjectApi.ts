import type { AxiosAdapter, AxiosInstance, InternalAxiosRequestConfig } from "axios";
import axios from "axios";

import { Project, ProjectType, ProjectVersion } from "@app/hooks/api/projects/types";

import { handleInfraAccessRequest, removeInfraAccess } from "./mockProjectAccessApi";
import { infraManagerActions } from "./store";

// The backend has no Infrastructure Management project type yet. Until it does, these projects live in the
// browser and this adapter answers the project requests the app shell makes for them. Delete this file and its
// install call in config/request.ts once the API can create and return these projects.

const STORAGE_KEY = "infisical.infra-management.projects.v1";

const DEMO_PROJECTS = [
  { name: "prod-core-infrastructure", description: "Production VPC, ECS services and databases" },
  { name: "staging-platform", description: "Staging environment for the platform team" }
];

const read = (): Project[] => {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]") as Project[];
  } catch {
    return [];
  }
};

const write = (projects: Project[]) => localStorage.setItem(STORAGE_KEY, JSON.stringify(projects));

const slugify = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

const buildProject = (orgId: string, name: string, description?: string): Project => {
  const now = new Date().toISOString();
  return {
    __v: 0,
    id: crypto.randomUUID(),
    name,
    description,
    type: ProjectType.InfraManager,
    orgId,
    version: ProjectVersion.V3,
    upgradeStatus: null,
    updatedAt: now,
    createdAt: now,
    autoCapitalization: false,
    environments: [],
    deletedEnvironments: [],
    pitVersionLimit: 10,
    auditLogsRetentionDays: 0,
    slug: slugify(name),
    hasDeleteProtection: false,
    secretSharing: false,
    showSnapshotsLegacy: false,
    secretDetectionIgnoreValues: [],
    enforceEncryptedSecretManagerSecretMetadata: false,
    secretBlindIndexEnabled: false,
    isLegacyAdditionalPrivilegesEnabled: false,
    defaultMembershipRole: "member"
  };
};

const currentOrgId = () => window.location.pathname.match(/\/organizations\/([^/]+)/)?.[1];

const projectsForCurrentOrg = () => {
  const orgId = currentOrgId();
  if (!orgId || orgId === "demo") return [];
  const all = read();
  const mine = all.filter((project) => project.orgId === orgId);
  if (mine.length || localStorage.getItem(`${STORAGE_KEY}.seeded.${orgId}`)) return mine;
  const seeded = DEMO_PROJECTS.map(({ name, description }) =>
    buildProject(orgId, name, description)
  );
  write([...all, ...seeded]);
  localStorage.setItem(`${STORAGE_KEY}.seeded.${orgId}`, "true");
  return seeded;
};

export const isMockInfraProjectId = (projectId: string) =>
  read().some((project) => project.id === projectId);

const parseBody = (config: InternalAxiosRequestConfig) => {
  if (typeof config.data !== "string") return (config.data ?? {}) as Record<string, unknown>;
  try {
    return JSON.parse(config.data) as Record<string, unknown>;
  } catch {
    return {};
  }
};

const respond = (config: InternalAxiosRequestConfig, data: unknown, status = 200) => ({
  data,
  status,
  statusText: "OK",
  headers: {},
  config
});

const matchesType = (type: unknown) => !type || type === "all" || type === ProjectType.InfraManager;

const handle = async (config: InternalAxiosRequestConfig, real: AxiosAdapter) => {
  const method = (config.method ?? "get").toLowerCase();
  const path = (config.url ?? "").split("?")[0];

  if (path === "/api/v1/projects" && method === "get") {
    const params = (config.params ?? {}) as { type?: string };
    if (params.type === ProjectType.InfraManager) {
      return respond(config, { projects: projectsForCurrentOrg() });
    }
    const response = await real(config);
    if (matchesType(params.type)) {
      const payload = typeof response.data === "string" ? JSON.parse(response.data) : response.data;
      response.data = { ...payload, projects: [...payload.projects, ...projectsForCurrentOrg()] };
    }
    return response;
  }

  if (path === "/api/v1/projects" && method === "post") {
    const body = parseBody(config);
    if (body.type !== ProjectType.InfraManager) return real(config);
    const orgId = currentOrgId();
    if (!orgId) return real(config);
    const project = buildProject(
      orgId,
      String(body.projectName),
      body.projectDescription ? String(body.projectDescription) : undefined
    );
    write([...read(), project]);
    infraManagerActions.markBlank(project.id);
    return respond(config, { project });
  }

  if (path === "/api/v1/projects/search" && method === "post") {
    const body = parseBody(config);
    if (body.type !== ProjectType.InfraManager) return real(config);
    const name = typeof body.name === "string" ? body.name.toLowerCase() : "";
    const projects = projectsForCurrentOrg()
      .filter((project) => project.name.toLowerCase().includes(name))
      .map((project) => ({ ...project, isMember: true, isDirectMember: true }));
    return respond(config, { projects, totalCount: projects.length });
  }

  const projectId = path.match(/^\/api\/v\d\/projects\/([0-9a-f-]{36})/)?.[1];
  const project = projectId ? read().find((candidate) => candidate.id === projectId) : undefined;
  if (!project) return real(config);

  const rest = path.slice(path.indexOf(project.id) + project.id.length);
  if (rest === "" && method === "get") return respond(config, { project });
  if (rest === "" && method === "patch") {
    const body = parseBody(config);
    const next: Project = {
      ...project,
      name: typeof body.name === "string" ? body.name : project.name,
      description: typeof body.description === "string" ? body.description : project.description,
      updatedAt: new Date().toISOString()
    };
    write(read().map((candidate) => (candidate.id === project.id ? next : candidate)));
    return respond(config, { project: next });
  }
  if (rest === "" && method === "delete") {
    write(read().filter((candidate) => candidate.id !== project.id));
    infraManagerActions.remove(project.id);
    removeInfraAccess(project.id);
    return respond(config, { project });
  }
  if (rest === "/permissions") {
    return respond(config, {
      data: {
        permissions: [["manage", "all"]],
        memberships: [{ id: `${project.id}-membership`, roles: [{ role: "admin" }] }]
      }
    });
  }
  const access = await handleInfraAccessRequest({
    project,
    rest,
    method,
    body: parseBody(config),
    config,
    real
  });
  if (access !== undefined) return respond(config, access);
  return respond(config, {});
};

export const installInfraManagerMockApi = (instance: AxiosInstance) => {
  const real = axios.getAdapter(instance.defaults.adapter);
  // eslint-disable-next-line no-param-reassign
  instance.defaults.adapter = (config) => handle(config, real);
};
