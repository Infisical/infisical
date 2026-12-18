import { TProjectPermission } from "@app/hooks/api/roles/types";

import { ProjectType } from "../projects/types";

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

// Linked projects by the result of their latest apply. A project applied below the current revision is behind.
export type TProjectTemplateV2SyncSummary = {
  upToDate: number;
  behind: number;
  applying: number;
  failed: number;
};

export type TProjectTemplateV2 = {
  id: string;
  orgId: string;
  name: string;
  description: string | null;
  type: ProjectType;
  revision: number;
  lastAppliedRevision: number | null;
  lastAppliedAt: string | null;
  createdAt: string;
  updatedAt: string;
  syncSummary: TProjectTemplateV2SyncSummary;
  environments: TProjectTemplateV2Section<TProjectTemplateV2Environment>;
  accessControl: {
    roles: TProjectTemplateV2Section<TProjectTemplateV2Role>;
    users: TProjectTemplateV2Section<TProjectTemplateV2User>;
    groups: TProjectTemplateV2Section<TProjectTemplateV2Group>;
    identities: TProjectTemplateV2Section<TProjectTemplateV2Identity>;
  };
};

export type TProjectTemplateV2Summary = Pick<
  TProjectTemplateV2,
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
  | "syncSummary"
> & { linkedProjectCount: number };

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
  type?: ProjectType;
};

export type TListProjectTemplatesV2Response = {
  projectTemplates: TProjectTemplateV2Summary[];
  totalCount: number;
};

export type TProjectTemplateV2Response = { projectTemplate: TProjectTemplateV2 };

export type TCreateProjectTemplateV2DTO = {
  name: string;
  description?: string | null;
  type: ProjectType;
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
  Pending = "pending",
  Applied = "applied",
  Failed = "failed",
  Skipped = "skipped"
}

export type TProjectTemplateV2LinkedProject = {
  projectId: string;
  projectName: string;
  projectSlug: string;
  status: ProjectTemplateV2LinkStatus;
  appliedRevision: number | null;
  lastAttemptedRevision: number | null;
  lastError: string | null;
  updatedAt: string;
};

export type TListProjectTemplateV2LinkedProjectsDTO = {
  templateId: string;
  offset?: number;
  limit?: number;
  search?: string;
};

export type TListProjectTemplateV2LinkedProjectsResponse = {
  projects: TProjectTemplateV2LinkedProject[];
  totalCount: number;
};

export type TProjectTemplateV2ApplyChanges = {
  environments: { created: number; updated: number; adopted: number; reordered: boolean };
  roles: { created: number; updated: number; adopted: number };
  members: { added: number; updated: number; adopted: number };
  unlinked: number;
};

export type TProjectTemplateV2ApplyPreviewProject = {
  projectId: string;
  projectName: string;
  projectSlug: string;
  status: ProjectTemplateV2LinkStatus;
  appliedRevision: number | null;
  hasChanges: boolean;
  changes: TProjectTemplateV2ApplyChanges;
  problems: string[];
  warnings: string[];
};

export type TProjectTemplateV2ApplyPreview = {
  revision: number;
  projects: TProjectTemplateV2ApplyPreviewProject[];
};

export type TPreviewProjectTemplateV2ApplyDTO = {
  templateId: string;
  revision: number;
};

// Without projectId every linked project is applied; with it, that one project is retried.
export type TApplyProjectTemplateV2DTO = {
  templateId: string;
  revision: number;
  projectId?: string;
};

export type TProjectTemplateV2ApplyRun = { runId: string; revision: number };

export enum ProjectTemplateV2ManagedResourceType {
  Environment = "environment",
  Role = "role",
  Membership = "membership",
  Identity = "identity"
}

export type TProjectTemplateV2ManagedResource = {
  resourceType: ProjectTemplateV2ManagedResourceType;
  resourceId: string;
  templateId: string;
  templateName: string;
};
