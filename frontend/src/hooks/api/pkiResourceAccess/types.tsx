export enum PkiResourceType {
  CertificateAuthority = "certificate-authority",
  CertificatePolicy = "certificate-policy",
  CertificateProfile = "certificate-profile"
}

export enum PkiResourceRole {
  Admin = "admin",
  Operator = "operator"
}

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
  role: PkiResourceRole;
  details: TPkiResourceMemberDetails | null;
  createdAt: string;
  updatedAt: string;
};

export type TPkiResourceCallerCapabilities = {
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

export type TPkiResourceAccessSummary = {
  adminCount: number;
  operatorCount: number;
  callerCapabilities: TPkiResourceCallerCapabilities;
  grants: TPkiResourceAccessGrant[];
};

export type TGrantPkiResourceAccessDTO = {
  resourceType: PkiResourceType;
  resourceId: string;
  actorType: PkiResourceMemberKind;
  actorId: string;
  role: PkiResourceRole;
};

export type TUpdatePkiResourceAccessDTO = {
  resourceType: PkiResourceType;
  resourceId: string;
  membershipId: string;
  role: PkiResourceRole;
};

export type TRevokePkiResourceAccessDTO = {
  resourceType: PkiResourceType;
  resourceId: string;
  membershipId: string;
};

export type TMyPkiResourceRoles = {
  isProjectAdmin: boolean;
  rolesByResourceId: Record<string, "admin" | "operator">;
};
