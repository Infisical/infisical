import type { AxiosAdapter, InternalAxiosRequestConfig } from "axios";

import type { Project } from "@app/hooks/api/projects/types";

// Browser-local members and roles for Infrastructure Management projects, so their Access Control pages
// work without a backend. Delete together with mockProjectApi.ts.

type TMockRole = {
  id: string;
  slug: string;
  name: string;
  description: string;
  projectId: string;
  createdAt: string;
  updatedAt: string;
  permissions: unknown[];
};

type TMockUser = {
  id: string;
  username: string;
  email: string;
  firstName: string;
  lastName: string;
};

type TMockMembership = { id: string; user: TMockUser; roleSlugs: string[]; createdAt: string };

type TMockAccess = { memberships: TMockMembership[]; customRoles: TMockRole[] };

const STORAGE_KEY = "infisical.infra-management.access.v2";

const DIRECTORY: TMockUser[] = [
  { id: "mock-user-maria", firstName: "Maria", lastName: "Alvarez" },
  { id: "mock-user-devon", firstName: "Devon", lastName: "Wright" },
  { id: "mock-user-sam", firstName: "Sam", lastName: "Okafor" },
  { id: "mock-user-priya", firstName: "Priya", lastName: "Nair" },
  { id: "mock-user-jonas", firstName: "Jonas", lastName: "Berg" }
].map((user) => {
  const email = `${user.firstName.toLowerCase()}@acme.dev`;
  return { ...user, email, username: email };
});

const BUILT_IN_ROLES = [
  {
    slug: "admin",
    name: "Admin",
    description: "Full access, including project settings and access control"
  },
  {
    slug: "infra-operator",
    name: "Operator",
    description: "Start runs, confirm or discard applies, edit variables, and lock state"
  },
  {
    slug: "infra-planner",
    name: "Planner",
    description: "Start plans and read their results, without applying changes"
  },
  { slug: "viewer", name: "Viewer", description: "Read runs, state, and outputs" }
];

const readAll = (): Record<string, TMockAccess> => {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as Record<string, TMockAccess>;
  } catch {
    return {};
  }
};

const save = (projectId: string, access: TMockAccess) =>
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...readAll(), [projectId]: access }));

const membership = (user: TMockUser, roleSlugs: string[], createdAt: string): TMockMembership => ({
  id: `membership-${user.id}`,
  user,
  roleSlugs,
  createdAt
});

const currentUser = async (
  config: InternalAxiosRequestConfig,
  real: AxiosAdapter
): Promise<TMockUser | undefined> => {
  try {
    const response = await real({
      ...config,
      url: "/api/v1/user",
      method: "get",
      params: undefined,
      data: undefined
    });
    const payload = typeof response.data === "string" ? JSON.parse(response.data) : response.data;
    const { user } = payload as { user: Partial<TMockUser> & { id: string; username: string } };
    return {
      id: user.id,
      username: user.username,
      email: user.email ?? user.username,
      firstName: user.firstName ?? "",
      lastName: user.lastName ?? ""
    };
  } catch {
    return undefined;
  }
};

const load = async (
  project: Project,
  config: InternalAxiosRequestConfig,
  real: AxiosAdapter
): Promise<TMockAccess> => {
  const existing = readAll()[project.id];
  if (existing) return existing;
  const me = await currentUser(config, real);
  const access: TMockAccess = {
    memberships: [
      ...(me ? [membership(me, ["admin"], project.createdAt)] : []),
      membership(DIRECTORY[0], ["admin"], project.createdAt),
      membership(DIRECTORY[1], ["infra-operator"], project.createdAt),
      membership(DIRECTORY[2], ["infra-planner"], project.createdAt)
    ],
    customRoles: []
  };
  save(project.id, access);
  return access;
};

const rolesFor = (project: Project, access: TMockAccess): TMockRole[] => [
  ...BUILT_IN_ROLES.map((role) => ({
    ...role,
    id: `${project.id}-${role.slug}`,
    projectId: project.id,
    createdAt: project.createdAt,
    updatedAt: project.createdAt,
    permissions: role.slug === "admin" ? [{ action: ["manage"], subject: "all" }] : []
  })),
  ...access.customRoles
];

const toApiMembership = (project: Project, access: TMockAccess, entry: TMockMembership) => {
  const roles = rolesFor(project, access);
  return {
    id: entry.id,
    user: {
      ...entry.user,
      publicKey: "",
      isOrgMembershipActive: true,
      isOrgMembershipPending: false
    },
    createdAt: entry.createdAt,
    projectId: project.id,
    isGroupMember: false,
    project: { id: project.id, name: project.name, type: project.type },
    inviteEmail: entry.user.email,
    organization: project.orgId,
    status: "accepted",
    deniedPermissions: [],
    roles: entry.roleSlugs.map((slug) => {
      const custom = access.customRoles.find((role) => role.slug === slug);
      return {
        id: `${entry.id}-${slug}`,
        role: custom ? "custom" : slug,
        customRoleId: custom?.id ?? "",
        customRoleName: custom?.name ?? roles.find((role) => role.slug === slug)?.name ?? "",
        customRoleSlug: custom?.slug ?? "",
        isTemporary: false,
        temporaryRange: null,
        temporaryMode: null,
        temporaryAccessEndTime: null,
        temporaryAccessStartTime: null
      };
    })
  };
};

const strings = (value: unknown) =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

// Returns the response body, or undefined when the request isn't an access-control one.
export const handleInfraAccessRequest = async ({
  project,
  rest,
  method,
  body,
  config,
  real
}: {
  project: Project;
  rest: string;
  method: string;
  body: Record<string, unknown>;
  config: InternalAxiosRequestConfig;
  real: AxiosAdapter;
}): Promise<unknown> => {
  const isAccessPath = rest === "/users" || /^\/(memberships|roles)(\/|$)/.test(rest);
  if (!isAccessPath) return undefined;

  const access = await load(project, config, real);
  const now = new Date().toISOString();

  if (rest === "/users" && method === "get") {
    return { users: access.memberships.map((entry) => toApiMembership(project, access, entry)) };
  }
  if (rest === "/memberships/available-users") {
    const taken = new Set(access.memberships.map((entry) => entry.user.id));
    return { users: DIRECTORY.filter((user) => !taken.has(user.id)) };
  }
  if (rest === "/memberships/identities") return { identityMemberships: [], totalCount: 0 };
  if (rest === "/memberships/available-identities") return { identities: [] };
  if (rest === "/memberships/groups") return { groupMemberships: [] };

  if (rest === "/memberships" && method === "post") {
    const usernames = strings(body.usernames);
    const roleSlugs = strings(body.roleSlugs);
    const added = DIRECTORY.filter(
      (user) =>
        usernames.includes(user.username) &&
        !access.memberships.some((entry) => entry.user.id === user.id)
    ).map((user) => membership(user, roleSlugs.length ? roleSlugs : ["viewer"], now));
    save(project.id, { ...access, memberships: [...access.memberships, ...added] });
    return { memberships: added.map((entry) => toApiMembership(project, access, entry)) };
  }
  if (rest === "/memberships" && method === "delete") {
    const usernames = strings(body.usernames);
    save(project.id, {
      ...access,
      memberships: access.memberships.filter((entry) => !usernames.includes(entry.user.username))
    });
    return { deletedMembership: {} };
  }

  const membershipId = rest.match(/^\/memberships\/([^/]+)$/)?.[1];
  if (membershipId) {
    const entry = access.memberships.find((candidate) => candidate.id === membershipId);
    if (!entry) return { membership: null };
    if (method === "patch" && Array.isArray(body.roles)) {
      const roleSlugs = (body.roles as { role?: unknown }[])
        .map((role) => role.role)
        .filter((slug): slug is string => typeof slug === "string");
      const next = { ...entry, roleSlugs };
      save(project.id, {
        ...access,
        memberships: access.memberships.map((candidate) =>
          candidate.id === membershipId ? next : candidate
        )
      });
      return { membership: toApiMembership(project, access, next) };
    }
    return { membership: toApiMembership(project, access, entry) };
  }
  if (/^\/memberships\/[^/]+\/permissions\/audit$/.test(rest)) return { permissions: [] };

  const roles = rolesFor(project, access);
  if (rest === "/roles" && method === "get") {
    return { roles: roles.map(({ permissions, ...role }) => role) };
  }
  if (rest === "/roles" && method === "post") {
    const role: TMockRole = {
      id: crypto.randomUUID(),
      slug: String(body.slug),
      name: String(body.name),
      description: typeof body.description === "string" ? body.description : "",
      projectId: project.id,
      createdAt: now,
      updatedAt: now,
      permissions: Array.isArray(body.permissions) ? body.permissions : []
    };
    save(project.id, { ...access, customRoles: [...access.customRoles, role] });
    return { role };
  }
  const roleSlug = rest.match(/^\/roles\/slug\/([^/]+)$/)?.[1];
  if (roleSlug) return { role: roles.find((role) => role.slug === roleSlug) };

  const roleId = rest.match(/^\/roles\/([^/]+)$/)?.[1];
  const target = access.customRoles.find((role) => role.id === roleId);
  if (target && method === "patch") {
    const role: TMockRole = {
      ...target,
      slug: typeof body.slug === "string" ? body.slug : target.slug,
      name: typeof body.name === "string" ? body.name : target.name,
      description: typeof body.description === "string" ? body.description : target.description,
      permissions: Array.isArray(body.permissions) ? body.permissions : target.permissions,
      updatedAt: now
    };
    save(project.id, {
      memberships: access.memberships.map((entry) => ({
        ...entry,
        roleSlugs: entry.roleSlugs.map((slug) => (slug === target.slug ? role.slug : slug))
      })),
      customRoles: access.customRoles.map((candidate) =>
        candidate.id === roleId ? role : candidate
      )
    });
    return { role };
  }
  if (target && method === "delete") {
    save(project.id, {
      ...access,
      customRoles: access.customRoles.filter((candidate) => candidate.id !== roleId)
    });
    return { role: target };
  }
  return {};
};

export const removeInfraAccess = (projectId: string) => {
  const { [projectId]: removed, ...rest } = readAll();
  localStorage.setItem(STORAGE_KEY, JSON.stringify(rest));
};
