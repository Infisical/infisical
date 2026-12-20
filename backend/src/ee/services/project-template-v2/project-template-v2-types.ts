import { ProjectType } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { TProjectPermissionV2Schema } from "@app/domains/platform/projects/ce/module";

export type TProjectTemplateV2Section<T> = {
  strict: boolean;
  items: T[];
};

export type TProjectTemplateV2Environment = {
  id: string;
  name: string;
  slug: string;
  position: number;
};

export type TProjectTemplateV2Role = {
  id: string;
  name: string;
  slug: string;
  permissions: TProjectPermissionV2Schema[];
};

export type TProjectTemplateV2User = {
  id: string;
  userId: string;
  roles: string[];
};

export type TProjectTemplateV2Group = {
  id: string;
  groupId: string;
  roles: string[];
};

// identityId points at an existing org identity; identityName alone means apply creates a project-scoped identity.
export type TProjectTemplateV2Identity = {
  id: string;
  identityId: string | null;
  identityName: string | null;
  roles: string[];
};

// Stored as project_templates_v2.definition. Item ids are permanent: resource links store them as templateItemId.
export type TProjectTemplateV2Definition = {
  environments: TProjectTemplateV2Section<TProjectTemplateV2Environment>;
  roles: TProjectTemplateV2Section<TProjectTemplateV2Role>;
  users: TProjectTemplateV2Section<TProjectTemplateV2User>;
  groups: TProjectTemplateV2Section<TProjectTemplateV2Group>;
  identities: TProjectTemplateV2Section<TProjectTemplateV2Identity>;
};

type TWithOptionalId<T extends { id: string }> = Omit<T, "id"> & { id?: string };

export type TProjectTemplateV2Input = {
  environments: TProjectTemplateV2Section<TWithOptionalId<TProjectTemplateV2Environment>>;
  accessControl: {
    roles: TProjectTemplateV2Section<TWithOptionalId<TProjectTemplateV2Role>>;
    users: TProjectTemplateV2Section<{ id?: string; username: string; roles: string[] }>;
    groups: TProjectTemplateV2Section<{ id?: string; slug: string; roles: string[] }>;
    identities: TProjectTemplateV2Section<{
      id?: string;
      identityId?: string;
      identityName?: string;
      roles: string[];
    }>;
  };
};

// What the API accepts. A template read back from GET can name a user or group that has since left with null, and an
// identity the template creates has a null identityId; normalizeProjectTemplateV2Request turns it into the input.
export type TProjectTemplateV2Request = {
  environments: TProjectTemplateV2Input["environments"];
  accessControl: {
    roles: TProjectTemplateV2Input["accessControl"]["roles"];
    users: TProjectTemplateV2Section<{ id?: string; username?: string | null; roles: string[] }>;
    groups: TProjectTemplateV2Section<{ id?: string; slug?: string | null; roles: string[] }>;
    identities: TProjectTemplateV2Section<{
      id?: string;
      identityId?: string | null;
      identityName?: string | null;
      roles: string[];
    }>;
  };
};

export type TProjectTemplateV2View = {
  id: string;
  orgId: string;
  name: string;
  description: string | null;
  // Infisical's built-in template, which isn't stored and can't be changed or deleted.
  isDefault: boolean;
  revision: number;
  lastAppliedRevision: number | null;
  lastAppliedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  environments: TProjectTemplateV2Section<TProjectTemplateV2Environment>;
  accessControl: {
    roles: TProjectTemplateV2Section<TProjectTemplateV2Role>;
    // username, slug and the identity's name are null when the user, group or identity no longer exists.
    users: TProjectTemplateV2Section<TProjectTemplateV2User & { username: string | null }>;
    groups: TProjectTemplateV2Section<TProjectTemplateV2Group & { slug: string | null; name: string | null }>;
    identities: TProjectTemplateV2Section<TProjectTemplateV2Identity>;
  };
};

// Lists v1 templates too (version 1), which are read and edited through the v1 API, and Infisical's built-in default
// (isDefault), which isn't stored.
export type TProjectTemplateV2Summary = Pick<
  TProjectTemplateV2View,
  | "id"
  | "orgId"
  | "name"
  | "description"
  | "revision"
  | "lastAppliedRevision"
  | "lastAppliedAt"
  | "createdAt"
  | "isDefault"
  | "updatedAt"
> & { version: number; linkedProjectCount: number };

export type TListProjectTemplatesV2DTO = {
  actor: TActorContext;
  offset: number;
  limit: number;
  search?: string;
};

export type TGetProjectTemplateV2DTO = {
  actor: TActorContext;
  templateId: string;
};

export type TCreateProjectTemplateV2DTO = {
  actor: TActorContext;
  name: string;
  description?: string | null;
  template: TProjectTemplateV2Request;
};

export type TUpdateProjectTemplateV2DTO = {
  actor: TActorContext;
  templateId: string;
  revision: number;
  name: string;
  description?: string | null;
  template: TProjectTemplateV2Request;
};

export type TDeleteProjectTemplateV2DTO = {
  actor: TActorContext;
  templateId: string;
};

export enum ProjectTemplateV2LinkStatus {
  Applied = "applied",
  // Waiting to be applied by the latest run.
  Pending = "pending",
  Failed = "failed",
  // The template was saved again before the run reached the project.
  Skipped = "skipped"
}

export enum ProjectTemplateV2ResourceType {
  Environment = "environment",
  Role = "role",
  // A project membership (memberships.id) of a user, group or org identity the template added.
  Membership = "membership",
  // A project-managed identity the template created; its own project membership is managed with it.
  Identity = "identity"
}

export type TGetProjectTemplateV2ForProjectDTO = {
  actor: TActorContext;
  templateId: string;
  // The type of the project being created; only Secrets Management projects can use a template.
  type: ProjectType;
};

export type TGetProjectTemplateV2LinkDTO = {
  actor: TActorContext;
  projectId: string;
};

export type TProjectTemplateV2Link = {
  templateId: string;
  templateName: string;
  appliedRevision: number | null;
  appliedAt: Date;
  status: ProjectTemplateV2LinkStatus;
  lastError: string | null;
  environmentIds: string[];
  roleIds: string[];
  membershipIds: string[];
  identityIds: string[];
  groupIds: string[];
};

export type TLinkProjectToTemplateV2DTO = {
  templateId: string;
  revision: number;
  projectId: string;
  resources: { resourceType: ProjectTemplateV2ResourceType; resourceId: string; templateItemId: string }[];
  // The users, groups and org identities the template added; their memberships are linked once they exist.
  members: { templateItemId: string; userId?: string; groupId?: string; identityId?: string }[];
};
