import {
  PkiResourceMemberKind,
  PkiResourceRole,
  PkiResourceType,
  type TPkiResourceAccessGrant,
  type TPkiResourceCallerCapabilities
} from "./types";

export const RESOURCE_LABEL: Record<PkiResourceType, string> = {
  [PkiResourceType.CertificateAuthority]: "certificate authority",
  [PkiResourceType.CertificatePolicy]: "certificate policy",
  [PkiResourceType.CertificateProfile]: "certificate profile"
};

export const ROLE_OPTIONS: Record<
  PkiResourceType,
  { value: PkiResourceRole; label: string; description: string }[]
> = {
  [PkiResourceType.CertificateAuthority]: [
    {
      value: PkiResourceRole.Operator,
      label: "Operator",
      description:
        "Edit CA settings and auto-renewal, renew CA certificate, regenerate CRL, sign intermediate CSRs, cross-sign, and select in profiles."
    },
    {
      value: PkiResourceRole.Admin,
      label: "Admin",
      description:
        "Everything in Operator, plus delete CA, toggle deletion protection, and Manage access."
    }
  ],
  [PkiResourceType.CertificatePolicy]: [
    {
      value: PkiResourceRole.Operator,
      label: "Operator",
      description:
        "Edit policy rules, SAN, validity, and key constraints, and select this policy in profile pickers."
    },
    {
      value: PkiResourceRole.Admin,
      label: "Admin",
      description: "Everything in Operator, plus delete policy and Manage access."
    }
  ],
  [PkiResourceType.CertificateProfile]: [
    {
      value: PkiResourceRole.Operator,
      label: "Operator",
      description: "Edit profile defaults, enrollment configuration, and reveal ACME EAB secrets."
    },
    {
      value: PkiResourceRole.Admin,
      label: "Admin",
      description: "Everything in Operator, plus delete profile and Manage access."
    }
  ]
};

export const grantTitle = (grant: TPkiResourceAccessGrant): string => {
  if (!grant.details) return grant.actorId;
  if ("email" in grant.details) {
    return grant.details.name || grant.details.email || grant.details.username || grant.actorId;
  }
  return grant.details.name || grant.actorId;
};

export const grantDescription = (grant: TPkiResourceAccessGrant): string | undefined => {
  if (!grant.details) return undefined;
  if ("email" in grant.details) return grant.details.email ?? grant.details.username ?? undefined;
  if ("slug" in grant.details) return grant.details.slug;
  return grant.details.authMethod
    ? `Machine identity (${grant.details.authMethod})`
    : "Machine identity";
};

export const actorSingularLabel = (kind: PkiResourceMemberKind) => {
  if (kind === PkiResourceMemberKind.User) return "user";
  if (kind === PkiResourceMemberKind.Identity) return "machine identity";
  return "group";
};

export const actorPluralLabel = (kind: PkiResourceMemberKind) => {
  if (kind === PkiResourceMemberKind.User) return "users";
  if (kind === PkiResourceMemberKind.Identity) return "machine identities";
  return "groups";
};

export const actorFieldLabel = (kind: PkiResourceMemberKind) => {
  if (kind === PkiResourceMemberKind.User) return "User";
  if (kind === PkiResourceMemberKind.Identity) return "Machine identity";
  return "Group";
};

export const unownedAdminReason = (
  resourceType: PkiResourceType,
  isImplicitAdmin?: boolean
): string =>
  isImplicitAdmin
    ? `Get admin access to change this ${RESOURCE_LABEL[resourceType]}.`
    : `You need Admin or Operator access on this ${RESOURCE_LABEL[resourceType]}.`;

export const fullAccessRequiredReason = (
  resourceType: PkiResourceType,
  isImplicitAdmin?: boolean
): string =>
  isImplicitAdmin
    ? `Get admin access to perform this action on this ${RESOURCE_LABEL[resourceType]}.`
    : `You need Admin access on this ${RESOURCE_LABEL[resourceType]}.`;

export const pkiRowEditBlock = ({
  resourceType,
  role,
  isProjectAdmin
}: {
  resourceType: PkiResourceType;
  role?: "admin" | "operator" | PkiResourceRole;
  isProjectAdmin: boolean;
}): string | undefined => {
  if (role === "admin" || role === "operator") return undefined;
  return unownedAdminReason(resourceType, isProjectAdmin);
};

export const pkiRowDeleteBlock = ({
  resourceType,
  role,
  isProjectAdmin
}: {
  resourceType: PkiResourceType;
  role?: "admin" | "operator" | PkiResourceRole;
  isProjectAdmin: boolean;
}): string | undefined => {
  if (role === "admin") return undefined;
  return fullAccessRequiredReason(resourceType, isProjectAdmin);
};

export type PkiGateResult = {
  editReason?: string;
  deleteReason?: string;
};

export const resolvePkiRowGate = ({
  resourceType,
  role,
  isProjectAdmin,
  isLoading,
  isError,
  hasData
}: {
  resourceType: PkiResourceType;
  role?: "admin" | "operator" | PkiResourceRole;
  isProjectAdmin?: boolean;
  isLoading: boolean;
  isError?: boolean;
  hasData?: boolean;
}): PkiGateResult => {
  if (isLoading) {
    return {
      editReason: "Loading access...",
      deleteReason: "Loading access..."
    };
  }
  const dataAvailable = hasData ?? isProjectAdmin !== undefined;
  if (isError || !dataAvailable) {
    return {
      editReason: "Could not load your access.",
      deleteReason: "Could not load your access."
    };
  }
  return {
    editReason: pkiRowEditBlock({
      resourceType,
      role,
      isProjectAdmin: Boolean(isProjectAdmin)
    }),
    deleteReason: pkiRowDeleteBlock({
      resourceType,
      role,
      isProjectAdmin: Boolean(isProjectAdmin)
    })
  };
};

export const resolvePkiDetailGate = ({
  resourceType,
  caps,
  isLoading,
  isError
}: {
  resourceType: PkiResourceType;
  caps?: TPkiResourceCallerCapabilities | null;
  isLoading: boolean;
  isError?: boolean;
}): PkiGateResult => {
  if (isLoading) {
    return {
      editReason: "Loading access...",
      deleteReason: "Loading access..."
    };
  }
  if (isError || !caps) {
    return {
      editReason: "Could not load your access.",
      deleteReason: "Could not load your access."
    };
  }
  return {
    editReason: caps.canEdit ? undefined : unownedAdminReason(resourceType, caps.isImplicitAdmin),
    deleteReason: caps.canDelete
      ? undefined
      : fullAccessRequiredReason(resourceType, caps.isImplicitAdmin)
  };
};
