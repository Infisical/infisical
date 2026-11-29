import { ProjectType, TProjects } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks } from "@app/domains/lib/transactions";
import type { ActorGrants, TGrantActor } from "@app/domains/platform/access-control/ce/module";
import { TIdentityOwnership } from "@app/domains/platform/organizations/ce/module";

import { NewProject } from "../models/new-project";
import { Project } from "../models/project";
import { TSoftDeleteChanges } from "../models/project-deletion";
import { ProjectPermission } from "../models/project-permission";

// Fires on every project access as it resolves (nested checks too) to feed the request's audit context, so the
// domains never touch the request themselves.
export type TProjectAccessListener = (access: { project: Project; grants: ActorGrants }) => void;

// A plain read: names for display, no rules.
export type TProjectName = { id: string; name: string; orgId: string };

export type TOrgProjectPage = { projects: TProjects[]; count: number };

export type TProjectStore = {
  // Live projects of the org by name, any type, whether or not anyone is a member.
  listOrgProjects(
    orgId: string,
    page: { search?: string; limit?: number; offset?: number },
    options?: TReadOptions
  ): Promise<TOrgProjectPage>;
  countWorkspaces(orgId: string, options?: TReadOptions): Promise<number>;
  // Skips projects scheduled for deletion and ids that don't exist.
  findProjectNames(projectIds: string[], options?: TReadOptions): Promise<TProjectName[]>;
  findById(projectId: string, options?: TReadOptions): Promise<Project | null>;
  // Skips projects scheduled for deletion.
  findBySlug(orgId: string, slug: string, options?: TReadOptions): Promise<Project | null>;
  // Changes with any row change and reads "missing" once it's gone, so a cached project gets replaced within the
  // cache's check interval.
  findVersion(projectId: string, options?: TReadOptions): Promise<string>;
  // Any project of the org holding the slug, including one scheduled for deletion.
  findSlugHolder(orgId: string, slug: string, options?: TReadOptions): Promise<{ deleteAfter: Date | null } | null>;
  // Refuses a slug the org already uses and fields longer than their columns. Returns the stored row.
  insert(project: NewProject): Promise<TProjects>;
};

export type TDeletedProjectView = {
  id: string;
  name: string;
  type: string;
  deleteAfter: Date;
  softDeletedAt: Date;
  deletedBy:
    | {
        type: "user";
        id: string;
        email: string | null;
        username: string | null;
        firstName: string | null;
        lastName: string | null;
      }
    | { type: "identity"; id: string; name: string }
    | null;
};

// A project's deletion state. Each write changes nothing and returns null when the project isn't in the state it
// starts from, so concurrent writers can't both succeed.
export type TProjectLifecycleStore = {
  // Deleted projects too. Reads the primary unless told otherwise.
  findIncludingDeleted(projectId: string, options?: TReadOptions): Promise<TProjects | null>;
  // Still in their grace period, soonest to go first.
  listDeleted(orgId: string, type?: string, options?: TReadOptions): Promise<TDeletedProjectView[]>;
  // Only a live project.
  softDelete(projectId: string, changes: TSoftDeleteChanges): Promise<TProjects | null>;
  // Only a deleted project: ends its grace period and sets the slug.
  expire(projectId: string, changes: { slug: string; now: Date }): Promise<TProjects | null>;
  // Only a deleted project still in its grace period.
  restore(projectId: string, now: Date): Promise<TProjects | null>;
  // The row and everything its foreign keys cascade to. Null when it is already gone.
  deleteById(projectId: string): Promise<TProjects | null>;
};

// Tells a project's other admins that an org admin made themself its admin. Called after the grant committed, only
// when it created the membership.
// The project permission Secrets resolves, folder grants included: what member and privilege changes are checked
// against. Secrets is built after Projects, so it registers this from createDomains
// (ProjectsModule.registerFolderGrantPermissions).
export type TProjectFolderGrantPermissions = {
  getProjectPermissionWithFolderGrants(input: { actor: TActorContext; projectId: string }): Promise<ProjectPermission>;
};

export type TProjectAccessNotifier = {
  notifyOrgAdminSelfGrant(input: {
    project: { id: string; name: string; orgId: string };
    orgAdminUserId: string;
  }): Promise<void>;
};

export type TProjectCache = {
  // Cached per actor (like the legacy engine did), so an actor's first request always sees current settings.
  getOrLoad(input: {
    projectId: string;
    actor: TGrantActor;
    fingerprint: () => Promise<string>;
    load: () => Promise<Project>;
  }): Promise<Project>;
};

// Users and identities billed by the product's usage meter. Null orgId means the whole instance.
export type TProjectIdentityStore = {
  countProjectIdentities(projectType: ProjectType, orgId: string | null, options?: TReadOptions): Promise<number>;
  countProjectIdentitiesByKind(
    projectType: ProjectType,
    orgId?: string,
    options?: TReadOptions
  ): Promise<{ users: number; identities: number }>;
  getProjectIdentityOwnershipBreakdown(
    projectType: ProjectType,
    orgId?: string,
    options?: TReadOptions
  ): Promise<TIdentityOwnership[]>;
};

export type TProjectsStores = {
  projectStore: TProjectStore;
  projectLifecycleStore: TProjectLifecycleStore;
  projectIdentityStore: TProjectIdentityStore;
  locks: TStoreLocks;
};
