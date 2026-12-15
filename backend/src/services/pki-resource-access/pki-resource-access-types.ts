import { ResourceType } from "@app/db/schemas";
import type {
  TPkiManagedResourceType,
  TPkiResourceRole
} from "@app/domains/certificates/cert-manager/ce/module";
import type { TActorContext } from "@app/domains/lib/actor-context";

export enum PkiResourceMemberKind {
  User = "user",
  Identity = "identity",
  Group = "group"
}

export type TPkiResourceMemberDetails =
  | { name: string | null; email: string | null; username: string | null }
  | { name: string; authMethod: string | null }
  | { name: string; slug: string };

export type TPkiResourceAccessGrant = {
  id: string;
  actorType: PkiResourceMemberKind;
  actorId: string;
  role: TPkiResourceRole;
  details: TPkiResourceMemberDetails | null;
  createdAt: Date;
  updatedAt: Date;
};

export type TPkiResourceAccessSummary = {
  adminCount: number;
  operatorCount: number;
  callerCapabilities: {
    canRead: boolean;
    canEdit: boolean;
    canDelete: boolean;
    canRevoke: boolean;
    canManageDeleteProtection: boolean;
    canManageAccess: boolean;
    isProjectAdmin: boolean;
    isImplicitAdmin: boolean;
    role: "read" | "operator" | "admin";
  };
  grants: TPkiResourceAccessGrant[];
};

export type TListPkiResourceAccessDTO = {
  actor: TActorContext;
  projectId: string;
  resourceType: TPkiManagedResourceType;
  resourceId: string;
};

export type TGrantPkiResourceAccessDTO = {
  actor: TActorContext;
  projectId: string;
  resourceType: TPkiManagedResourceType;
  resourceId: string;
  actorType: PkiResourceMemberKind;
  actorId: string;
  role: TPkiResourceRole;
};

export type TUpdatePkiResourceAccessDTO = {
  actor: TActorContext;
  projectId: string;
  resourceType: TPkiManagedResourceType;
  resourceId: string;
  membershipId: string;
  role: TPkiResourceRole;
};

export type TRevokePkiResourceAccessDTO = {
  actor: TActorContext;
  projectId: string;
  resourceType: TPkiManagedResourceType;
  resourceId: string;
  membershipId: string;
};

export type TGrantCreatorFullAccessDTO = {
  orgId: string;
  projectId: string;
  resourceType: TPkiManagedResourceType;
  resourceId: string;
  actor: TActorContext;
};

export const PKI_RESOURCE_LABELS: Record<TPkiManagedResourceType, { singular: string; plural: string }> = {
  [ResourceType.CertificateAuthority]: { singular: "certificate authority", plural: "certificate authorities" },
  [ResourceType.CertificatePolicy]: { singular: "certificate policy", plural: "certificate policies" },
  [ResourceType.CertificateProfile]: { singular: "certificate profile", plural: "certificate profiles" }
};
