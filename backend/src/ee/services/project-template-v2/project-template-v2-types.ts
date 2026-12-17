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

export type TProjectTemplateV2SyncSummary = { upToDate: number; behind: number; applying: number; failed: number };

export type TProjectTemplateV2View = {
  id: string;
  orgId: string;
  name: string;
  description: string | null;
  type: ProjectType;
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
  syncSummary: TProjectTemplateV2SyncSummary;
};

export type TProjectTemplateV2Summary = Pick<
  TProjectTemplateV2View,
  | "id"
  | "orgId"
  | "name"
  | "description"
  | "type"
  | "revision"
  | "lastAppliedRevision"
  | "lastAppliedAt"
  | "createdAt"
  | "updatedAt"
> & { linkedProjectCount: number; syncSummary: TProjectTemplateV2SyncSummary };

export type TListProjectTemplatesV2DTO = {
  actor: TActorContext;
  offset: number;
  limit: number;
  search?: string;
  type?: ProjectType;
};

export type TGetProjectTemplateV2DTO = {
  actor: TActorContext;
  templateId: string;
};

export type TCreateProjectTemplateV2DTO = {
  actor: TActorContext;
  name: string;
  description?: string | null;
  type: ProjectType;
  template: TProjectTemplateV2Input;
};

export type TUpdateProjectTemplateV2DTO = {
  actor: TActorContext;
  templateId: string;
  revision: number;
  name: string;
  description?: string | null;
  template: TProjectTemplateV2Input;
};

export type TDeleteProjectTemplateV2DTO = {
  actor: TActorContext;
  templateId: string;
};

export enum ProjectTemplateV2LinkStatus {
  Pending = "pending",
  Applied = "applied",
  Failed = "failed",
  Skipped = "skipped"
}

export enum ProjectTemplateV2ResourceType {
  Environment = "environment",
  Role = "role",
  // A project-managed identity the template created; its project membership is found through it.
  Identity = "identity",
  // A user's, group's or org identity's project membership.
  Membership = "membership"
}

export type TGetProjectTemplateV2ForProjectDTO = {
  actor: TActorContext;
  templateId: string;
  type: ProjectType;
};

export type TLinkProjectToTemplateV2DTO = {
  templateId: string;
  revision: number;
  projectId: string;
  resources: { resourceType: ProjectTemplateV2ResourceType; resourceId: string; templateItemId: string }[];
};

export type TApplyProjectTemplateV2DTO = {
  actor: TActorContext;
  templateId: string;
  revision: number;
  // Applies to just this linked project, for a retry.
  projectId?: string;
};

export type TPreviewProjectTemplateV2ApplyDTO = {
  actor: TActorContext;
  templateId: string;
  revision: number;
};

export type TListProjectTemplateV2LinkedProjectsDTO = {
  actor: TActorContext;
  templateId: string;
  offset: number;
  limit: number;
  search?: string;
};
