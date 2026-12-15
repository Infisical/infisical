export enum PkiResourceType {
  CertificateAuthority = "certificate-authority",
  CertificatePolicy = "certificate-policy",
  CertificateProfile = "certificate-profile"
}

export enum PkiResourceRole {
  Edit = "edit",
  FullAccess = "full-access"
}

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
  temporaryAccessStartTime: string | null;
  temporaryAccessEndTime: string | null;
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
  tier: "read" | "edit" | "full-access";
};

export type TPkiResourceAccessSummary = {
  fullAccessCount: number;
  editCount: number;
  callerCapabilities: TPkiResourceCallerCapabilities;
  grants: TPkiResourceAccessGrant[];
};

export type TGrantPkiResourceAccessDTO = {
  resourceType: PkiResourceType;
  resourceId: string;
  actorType: PkiResourceMemberKind;
  actorId: string;
  role: PkiResourceRole;
  isTemporary?: boolean;
  temporaryRange?: string;
  temporaryAccessStartTime?: string;
};

export type TUpdatePkiResourceAccessDTO = {
  resourceType: PkiResourceType;
  resourceId: string;
  membershipId: string;
  role: PkiResourceRole;
  isTemporary?: boolean;
  temporaryRange?: string;
  temporaryAccessStartTime?: string;
};

export type TRevokePkiResourceAccessDTO = {
  resourceType: PkiResourceType;
  resourceId: string;
  membershipId: string;
};
