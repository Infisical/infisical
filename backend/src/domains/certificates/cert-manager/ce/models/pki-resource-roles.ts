import { AbilityBuilder, createMongoAbility, MongoAbility } from "@casl/ability";

import { ResourceMembershipRole, ResourceType } from "@app/db/schemas";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { Grant, TPermissionRule } from "@app/domains/platform/access-control/ce/module";
import { TResourceRoles } from "@app/domains/platform/projects/ce/module";
import { OauthScope } from "@app/lib/auth/oauth-scopes";

export enum PkiResourcePermissionSub {
  CertificateAuthority = "certificate-authority",
  CertificatePolicy = "certificate-policy",
  CertificateProfile = "certificate-profile"
}

export enum PkiResourcePermissionActions {
  Read = "read",
  Edit = "edit",
  Delete = "delete",
  ManageDeleteProtection = "manage-delete-protection",
  ManageAccess = "manage-access"
}

export type PkiResourcePermissionSet = [PkiResourcePermissionActions, PkiResourcePermissionSub];

type TPkiResourceRule = TPermissionRule<PkiResourcePermissionSet>;

export type TPkiManagedResourceType =
  | ResourceType.CertificateAuthority
  | ResourceType.CertificatePolicy
  | ResourceType.CertificateProfile;

export type TPkiResourceRole = ResourceMembershipRole.Admin | ResourceMembershipRole.Operator;

export const PKI_RESOURCE_PERMISSION_SUB: Record<TPkiManagedResourceType, PkiResourcePermissionSub> = {
  [ResourceType.CertificateAuthority]: PkiResourcePermissionSub.CertificateAuthority,
  [ResourceType.CertificatePolicy]: PkiResourcePermissionSub.CertificatePolicy,
  [ResourceType.CertificateProfile]: PkiResourcePermissionSub.CertificateProfile
};

const buildMemberReadRules = (subject: PkiResourcePermissionSub): TPkiResourceRule[] => {
  const { can, rules } = new AbilityBuilder<MongoAbility<PkiResourcePermissionSet>>(createMongoAbility);
  can(PkiResourcePermissionActions.Read, subject);
  return rules;
};

const buildOperatorRules = (subject: PkiResourcePermissionSub): TPkiResourceRule[] => {
  const { can, rules } = new AbilityBuilder<MongoAbility<PkiResourcePermissionSet>>(createMongoAbility);
  can([PkiResourcePermissionActions.Read, PkiResourcePermissionActions.Edit], subject);
  return rules;
};

const buildAdminRules = (resourceType: TPkiManagedResourceType): TPkiResourceRule[] => {
  const subject = PKI_RESOURCE_PERMISSION_SUB[resourceType];
  const { can, rules } = new AbilityBuilder<MongoAbility<PkiResourcePermissionSet>>(createMongoAbility);
  const actions: PkiResourcePermissionActions[] = [
    PkiResourcePermissionActions.Read,
    PkiResourcePermissionActions.Edit,
    PkiResourcePermissionActions.Delete,
    PkiResourcePermissionActions.ManageAccess
  ];
  if (resourceType === ResourceType.CertificateAuthority) {
    actions.push(PkiResourcePermissionActions.ManageDeleteProtection);
  }
  can(actions, subject);
  return rules;
};

// Product Admins can always view and open Manage Access (so they can add themselves as Admin or Operator),
// but do not receive implicit Edit/Delete on items they hold no grant on.
const buildProjectAdminFallbackRules = (subject: PkiResourcePermissionSub): TPkiResourceRule[] => {
  const { can, rules } = new AbilityBuilder<MongoAbility<PkiResourcePermissionSet>>(createMongoAbility);
  can([PkiResourcePermissionActions.Read, PkiResourcePermissionActions.ManageAccess], subject);
  return rules;
};

export class PkiResourceRoles implements TResourceRoles<PkiResourcePermissionSet> {
  private readonly builtInRoles: Map<string, TPkiResourceRule[]>;

  private readonly adminRules: TPkiResourceRule[];

  private readonly memberRules: TPkiResourceRule[];

  readonly oauthScopeRules: NonNullable<TResourceRoles<PkiResourcePermissionSet>["oauthScopeRules"]>;

  constructor(readonly resourceType: TPkiManagedResourceType) {
    const subject = PKI_RESOURCE_PERMISSION_SUB[resourceType];
    // Edit also covers signing an intermediate and using a CA or policy in a new profile, which the MCP tools do. No
    // tool changes an existing item, and these tokens are refused outside the MCP endpoint.
    this.oauthScopeRules = {
      [OauthScope.CertificateManagerRead]: [{ subject, actions: [PkiResourcePermissionActions.Read] }],
      [OauthScope.CertificateManagerWrite]: [
        { subject, actions: [PkiResourcePermissionActions.Edit, PkiResourcePermissionActions.Delete] }
      ]
    };
    this.builtInRoles = new Map<string, TPkiResourceRule[]>([
      [ResourceMembershipRole.Operator, buildOperatorRules(subject)],
      [ResourceMembershipRole.Admin, buildAdminRules(resourceType)]
    ]);
    this.adminRules = buildProjectAdminFallbackRules(subject);
    this.memberRules = buildMemberReadRules(subject);
  }

  rulesFor(grant: Grant): TPkiResourceRule[] {
    if (grant.isCustom()) {
      throw new RuleViolationError({ message: "Custom resource-level roles are not supported." });
    }
    const slug = grant.builtInSlug() as string;
    const rules = this.builtInRoles.get(slug);
    if (!rules) {
      throw new EntityNotFoundError({
        name: "PkiResourceRoleInvalid",
        message: `Certificate Manager resource role '${slug}' not found.`
      });
    }
    return rules;
  }

  projectAdminRules(): TPkiResourceRule[] {
    return this.adminRules;
  }

  projectMemberRules(): TPkiResourceRule[] {
    return this.memberRules;
  }
}
