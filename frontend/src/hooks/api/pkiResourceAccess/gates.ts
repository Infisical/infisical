import { CaType } from "@app/hooks/api/ca/enums";

import type { PickerListCopy } from "./pickerList";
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

const RESOURCE_PLURAL_LABEL: Record<PkiResourceType, string> = {
  [PkiResourceType.CertificateAuthority]: "certificate authorities",
  [PkiResourceType.CertificatePolicy]: "certificate policies",
  [PkiResourceType.CertificateProfile]: "certificate profiles"
};

export const resourcePickerCopy = (resourceType: PkiResourceType): PickerListCopy => ({
  "load-failed": `Could not load ${RESOURCE_PLURAL_LABEL[resourceType]}. Try refreshing.`,
  loading: `Loading ${RESOURCE_PLURAL_LABEL[resourceType]}...`,
  "none-exist": `No ${RESOURCE_PLURAL_LABEL[resourceType]} yet.`,
  "none-usable": `You need Admin or Operator access on a ${RESOURCE_LABEL[resourceType]} to use it here.`,
  ok: `No matching ${RESOURCE_PLURAL_LABEL[resourceType]}.`
});

export const parentCaPickerCopy = (isCompositeCa: boolean): PickerListCopy => {
  const parent = isCompositeCa ? "composite parent CA" : "parent CA";
  const root = isCompositeCa ? "composite root CA" : "root CA";
  return {
    "load-failed": "Could not load parent CAs. Try refreshing.",
    loading: "Loading parent CAs...",
    "none-exist": `No active ${parent} yet. Create a ${root} first.`,
    "none-usable": `You need Admin or Operator access on an active ${parent} to sign this CA.`,
    ok: "No matching parent CAs."
  };
};

export type PkiAccessTarget =
  | { resourceType: PkiResourceType.CertificateAuthority; caType: CaType }
  | {
      resourceType: PkiResourceType.CertificatePolicy | PkiResourceType.CertificateProfile;
      caType?: never;
    };

type PkiRoleScope =
  | "internal-ca"
  | "external-ca"
  | PkiResourceType.CertificatePolicy
  | PkiResourceType.CertificateProfile;

const ROLE_DESCRIPTIONS: Record<PkiRoleScope, Record<PkiResourceRole, string>> = {
  "internal-ca": {
    [PkiResourceRole.Operator]:
      "Edit CA settings and auto-renewal, renew CA certificate, regenerate CRL, sign intermediate CSRs, cross-sign, and select in profiles.",
    [PkiResourceRole.Admin]:
      "Everything in Operator, plus delete CA, toggle deletion protection, and Manage access."
  },
  "external-ca": {
    [PkiResourceRole.Operator]:
      "Edit CA settings, enable or disable the CA, and select in profiles.",
    [PkiResourceRole.Admin]:
      "Everything in Operator, plus delete CA, toggle deletion protection, and Manage access."
  },
  [PkiResourceType.CertificatePolicy]: {
    [PkiResourceRole.Operator]:
      "Edit policy rules, SAN, validity, and key constraints, and select this policy in profile pickers.",
    [PkiResourceRole.Admin]: "Everything in Operator, plus delete policy and Manage access."
  },
  [PkiResourceType.CertificateProfile]: {
    [PkiResourceRole.Operator]: "Edit profile details and defaults, and reveal ACME EAB secrets.",
    [PkiResourceRole.Admin]: "Everything in Operator, plus delete profile and Manage access."
  }
};

const ROLE_ORDER = [PkiResourceRole.Operator, PkiResourceRole.Admin] as const;

const ROLE_LABEL: Record<PkiResourceRole, string> = {
  [PkiResourceRole.Operator]: "Operator",
  [PkiResourceRole.Admin]: "Admin"
};

const roleScopeOf = (target: PkiAccessTarget): PkiRoleScope => {
  if (target.resourceType !== PkiResourceType.CertificateAuthority) return target.resourceType;
  return target.caType === CaType.INTERNAL ? "internal-ca" : "external-ca";
};

export const roleOptionsFor = (target: PkiAccessTarget) => {
  const descriptions = ROLE_DESCRIPTIONS[roleScopeOf(target)];
  return ROLE_ORDER.map((role) => ({
    value: role,
    label: ROLE_LABEL[role],
    description: descriptions[role]
  }));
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

export const memberPickerCopy = (kind: PkiResourceMemberKind): PickerListCopy => ({
  "load-failed": `Could not load ${actorPluralLabel(kind)}. Try again in a moment.`,
  loading: `Loading ${actorPluralLabel(kind)}...`,
  "none-exist": `No ${actorPluralLabel(kind)} in Certificate Manager yet.`,
  "none-usable": `All ${actorPluralLabel(kind)} in Certificate Manager already have a role here.`,
  ok: `No matching ${actorPluralLabel(kind)} found.`
});

export const GROUP_IDENTITIES_PARTIAL_WARNING =
  "Some machine identities in groups could not be loaded, so this list may be incomplete.";

export const INACTIVE_ADMIN_NOTE = "Has no active Certificate Manager role.";

export const soleAdminLockReason = ({
  grant,
  adminCount,
  resourceType
}: {
  grant: Pick<TPkiResourceAccessGrant, "role"> & { countsAsAdmin: boolean };
  adminCount: number;
  resourceType: PkiResourceType;
}): string | undefined =>
  grant.role === PkiResourceRole.Admin && grant.countsAsAdmin && adminCount === 1
    ? `At least one Admin must remain on this ${RESOURCE_LABEL[resourceType]}.`
    : undefined;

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
  isLoading
}: {
  resourceType: PkiResourceType;
  caps?: TPkiResourceCallerCapabilities | null;
  isLoading: boolean;
}): PkiGateResult => {
  if (isLoading) {
    return {
      editReason: "Loading access...",
      deleteReason: "Loading access..."
    };
  }
  if (!caps) {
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
