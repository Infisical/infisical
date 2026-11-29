import { OrgMembershipRole } from "@app/db/schemas";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { Grant, TPermissionRule } from "@app/domains/platform/access-control/ce/module";

import {
  orgAdminPermissions,
  orgMemberPermissions,
  orgNoAccessPermissions,
  OrgPermissionSet,
  OrgPermissionSubjects
} from "./permissions/org-permission-set";

type TOrgRule = TPermissionRule<OrgPermissionSet>;

const BUILT_IN_ROLES: Record<string, TOrgRule[]> = {
  [OrgMembershipRole.Admin]: orgAdminPermissions,
  [OrgMembershipRole.Member]: orgMemberPermissions,
  [OrgMembershipRole.NoAccess]: orgNoAccessPermissions
};

// A built-in role as the role endpoints list it. The ids are fixed placeholders: built-ins aren't stored.
export type TBuiltInOrgRole = {
  id: string;
  name: string;
  slug: string;
  orgId: string;
  description: string;
  permissions: TOrgRule[];
  createdAt: Date;
  updatedAt: Date;
};

const BUILT_IN_ROLE_DETAILS = [
  {
    id: "b11b49a9-09a9-4443-916a-4246f9ff2c69",
    name: "Admin",
    slug: OrgMembershipRole.Admin,
    description: "Complete administration access over the organization"
  },
  {
    id: "b11b49a9-09a9-4443-916a-4246f9ff2c70",
    name: "Member",
    slug: OrgMembershipRole.Member,
    description: "Non-administrative role in an organization"
  },
  {
    id: "b10d49a9-09a9-4443-916a-4246f9ff2c72",
    name: "No Access",
    slug: OrgMembershipRole.NoAccess,
    description: "No access to any resources in the organization"
  }
];

// A sub-org inherits these from its root org, so its custom roles can't grant them.
const ROOT_ONLY_SUBJECTS: string[] = [
  OrgPermissionSubjects.Sso,
  OrgPermissionSubjects.Ldap,
  OrgPermissionSubjects.Scim,
  OrgPermissionSubjects.GithubOrgSync,
  OrgPermissionSubjects.GithubOrgSyncManual,
  OrgPermissionSubjects.Billing,
  OrgPermissionSubjects.SubOrganization
];

export class OrgRoles {
  // Throws on a slug that's neither built-in nor custom.
  static rulesFor(grant: Grant): TOrgRule[] {
    if (grant.isCustom()) return grant.customRules<TOrgRule>();
    const slug = grant.builtInSlug() as string;
    const rules = BUILT_IN_ROLES[slug];
    if (!rules)
      throw new EntityNotFoundError({ name: "OrgRoleInvalid", message: `Organization role '${slug}' not found` });
    return rules;
  }

  // A built-in role's slug, which no custom role can take.
  static isReservedSlug(slug: string): boolean {
    return slug !== OrgMembershipRole.Custom && Object.values<string>(OrgMembershipRole).includes(slug);
  }

  static builtInRoles(orgId: string, now: Date = new Date()): TBuiltInOrgRole[] {
    return BUILT_IN_ROLE_DETAILS.map((role) => ({
      ...role,
      orgId,
      permissions: BUILT_IN_ROLES[role.slug],
      createdAt: now,
      updatedAt: now
    }));
  }

  static assertAllowedInSubOrg(rules: { subject?: unknown }[]): void {
    const refused = [
      ...new Set(rules.map((rule) => rule.subject as string).filter((subject) => ROOT_ONLY_SUBJECTS.includes(subject)))
    ];
    if (refused.length) {
      throw new RuleViolationError({
        message: `Suborganization contains invalid permission subjects: ${refused.join(",")}`
      });
    }
  }
}
