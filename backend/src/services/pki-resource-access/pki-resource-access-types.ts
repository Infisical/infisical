import { PkiResourceRole, ResourceType } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { TPkiManagedResourceType } from "@app/domains/certificates/cert-manager/ce/module";

export enum PkiResourceMemberKind {
  User = "user",
  Identity = "identity"
}

export type TPkiResourceMemberDetails =
  | { name: string | null; email: string | null; username: string | null }
  | { name: string; authMethod: string | null };

export type TPkiResourceAccessGrant = {
  id: string;
  actorType: PkiResourceMemberKind;
  actorId: string;
  role: PkiResourceRole;
  isTemporary: boolean;
  temporaryMode: string | null;
  temporaryRange: string | null;
  temporaryAccessStartTime: Date | null;
  temporaryAccessEndTime: Date | null;
  details: TPkiResourceMemberDetails | null;
  createdAt: Date;
  updatedAt: Date;
};

export type TPkiResourceAccessSummary = {
  fullAccessCount: number;
  editCount: number;
  callerCapabilities: {
    canRead: boolean;
    canEdit: boolean;
    canDelete: boolean;
    canRevoke: boolean;
    canManageDeleteProtection: boolean;
    canManageAccess: boolean;
    isProjectAdmin: boolean;
    isImplicitAdmin: boolean;
    tier: "read" | "edit" | "full-access";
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
  role: PkiResourceRole;
  isTemporary?: boolean;
  temporaryRange?: string;
  temporaryAccessStartTime?: string;
};

export type TUpdatePkiResourceAccessDTO = {
  actor: TActorContext;
  projectId: string;
  resourceType: TPkiManagedResourceType;
  resourceId: string;
  membershipId: string;
  role: PkiResourceRole;
  isTemporary?: boolean;
  temporaryRange?: string;
  temporaryAccessStartTime?: string;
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
