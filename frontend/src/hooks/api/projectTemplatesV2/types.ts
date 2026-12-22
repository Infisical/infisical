import { TProjectPermission } from "@app/hooks/api/roles/types";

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
  permissions: TProjectPermission[];
};

// username, slug and name are null when the user or group has left the organization.
export type TProjectTemplateV2User = {
  id: string;
  userId: string;
  username: string | null;
  roles: string[];
};

export type TProjectTemplateV2Group = {
  id: string;
  groupId: string;
  slug: string | null;
  name: string | null;
  roles: string[];
};

// identityId points at an organization identity; identityName alone is an identity each project creates.
export type TProjectTemplateV2Identity = {
  id: string;
  identityId: string | null;
  identityName: string | null;
  roles: string[];
};

export type TProjectTemplateV2 = {
  id: string;
  orgId: string;
  name: string;
  description: string | null;
  // Infisical's built-in template: not stored, so it opens read-only.
  isDefault: boolean;
  revision: number;
  lastAppliedRevision: number | null;
  lastAppliedAt: string | null;
  createdAt: string;
  updatedAt: string;
  environments: TProjectTemplateV2Section<TProjectTemplateV2Environment>;
  accessControl: {
    roles: TProjectTemplateV2Section<TProjectTemplateV2Role>;
    users: TProjectTemplateV2Section<TProjectTemplateV2User>;
    groups: TProjectTemplateV2Section<TProjectTemplateV2Group>;
    identities: TProjectTemplateV2Section<TProjectTemplateV2Identity>;
  };
};

// Project templates v2 are for Secrets Management projects only. The list also returns legacy Secrets Management
// templates (version 1), read and edited through the v1 API, and Infisical's built-in default (isDefault), listed
// first; it isn't stored.
export type TProjectTemplateV2Summary = Pick<
  TProjectTemplateV2,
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
> & { version: 1 | 2; linkedProjectCount: number };

type TWithOptionalId<T extends { id: string }> = Omit<T, "id"> & { id?: string };

// Items keep their id across saves; an item without one is new.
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

export type TListProjectTemplatesV2DTO = {
  offset?: number;
  limit?: number;
  search?: string;
};

export type TListProjectTemplatesV2Response = {
  projectTemplates: TProjectTemplateV2Summary[];
  totalCount: number;
};

export type TProjectTemplateV2Response = { projectTemplate: TProjectTemplateV2 };

export type TCreateProjectTemplateV2DTO = {
  name: string;
  description?: string | null;
} & Partial<TProjectTemplateV2Input>;

export type TUpdateProjectTemplateV2DTO = {
  templateId: string;
  revision: number;
  name: string;
  description?: string | null;
} & TProjectTemplateV2Input;

export type TDeleteProjectTemplateV2DTO = {
  templateId: string;
};

export enum ProjectTemplateV2LinkStatus {
  Applied = "applied",
  Pending = "pending",
  Failed = "failed",
  // The template was saved again before the apply reached the project.
  Skipped = "skipped"
}

// What a project's template manages is read-only in the project; null when the project isn't linked to a template.
export type TProjectTemplateLink = {
  templateId: string;
  templateName: string;
  appliedRevision: number | null;
  appliedAt: string;
  status: ProjectTemplateV2LinkStatus;
  lastError: string | null;
  environmentIds: string[];
  roleIds: string[];
  // Includes the memberships of the machine identities the template created.
  membershipIds: string[];
  identityIds: string[];
  // Groups whose project membership the template manages, for lists that don't carry the membership's own ID.
  groupIds: string[];
};

export type TProjectTemplateV2LinkedProject = {
  projectId: string;
  projectName: string;
  status: ProjectTemplateV2LinkStatus;
  appliedRevision: number | null;
  appliedAt: string;
  lastError: string | null;
};

export type TProjectTemplateV2ApplySection =
  | "environments"
  | "roles"
  | "users"
  | "groups"
  | "identities";

export type TProjectTemplateV2ApplyOperation = {
  // manage: the project's own item is taken over by the template. unlink: removed from the template, the project
  // keeps it.
  action: "create" | "update" | "manage" | "unlink";
  section: TProjectTemplateV2ApplySection;
  name: string;
};

export type TProjectTemplateV2ApplyPreview = {
  templateId: string;
  revision: number;
  // error is why the template can't be applied to that project; it's left as it is.
  projects: {
    projectId: string;
    projectName: string;
    error: string | null;
    operations: TProjectTemplateV2ApplyOperation[];
  }[];
};

export type TProjectTemplateV2ApplyRun = {
  templateId: string;
  revision: number;
  projectCount: number;
  startedAt: string;
};

export type TApplyProjectTemplateV2DTO = { templateId: string; revision: number };
