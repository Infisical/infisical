import { AbilityTuple } from "@casl/ability";

import {
  ActorGrants,
  Grant,
  Membership,
  Permission,
  RuleSet,
  TRuleSource,
  TPermissionRule,
  TRuleLike
} from "@app/domains/platform/access-control/ce/module";
import { OauthScope } from "@app/lib/auth/oauth-scopes";

import { Project } from "./project";

// Role rules for one resource kind in a project (PAM folder/account, cert application, signer, access bundle).
// The product implements it and passes it with each check.
export type TResourceRoles<TSet extends AbilityTuple> = {
  readonly resourceType: string;
  // Throws for a role the product doesn't define.
  rulesFor(grant: Grant): TPermissionRule<TSet>[];
  // What a project admin gets on a resource with no role, and on top of its roles when it has some.
  projectAdminRules(): TPermissionRule<TSet>[];
  // Optional implicit rules for any project member (e.g. default Read on PKI CAs, policies, and profiles).
  // When absent, project members with no direct role on the resource are refused.
  projectMemberRules?: () => TPermissionRule<TSet>[];
  readonly oauthScopeRules?: Partial<Record<OauthScope, { subject: string; actions: string[] }[]>>;
};

// TS can't resolve a CASL raw rule over a generic ability set, so cast to the plain rule type.
const asRules = <T extends AbilityTuple>(rules: TPermissionRule<T>[]) => rules as TRuleLike[];

const narrowToOauthScopes = <T extends AbilityTuple>(
  rules: RuleSet<TRuleLike>,
  roles: TResourceRoles<T>,
  oauthScopes?: string[]
) =>
  oauthScopes
    ? rules.narrowTo(
        RuleSet.allowlistOf(oauthScopes.flatMap((scope) => roles.oauthScopeRules?.[scope as OauthScope] ?? []))
      )
    : rules;

export class ProjectResourcePermission<TSet extends AbilityTuple> extends Permission<TSet> {
  private constructor(
    rules: TRuleSource,
    // Kept for code that still reads membership rows.
    readonly grants: ActorGrants,
    // No role on the resource, only the project-admin rules.
    readonly isImplicitAdmin: boolean,
    readonly isProjectAdmin: boolean,
    // Only set when the actor is a project member.
    readonly project: Project | null = null
  ) {
    super(Permission.abilityOf<TSet>(rules));
  }

  // Merged resource roles, with implicit project-member rules underneath (when defined) and project-admin rules on top.
  static fromGrants<T extends AbilityTuple>({
    grants,
    roles,
    isProjectAdmin,
    project = null,
    oauthScopes
  }: {
    grants: ActorGrants;
    roles: TResourceRoles<T>;
    isProjectAdmin: boolean;
    project?: Project | null;
    oauthScopes?: string[];
  }): ProjectResourcePermission<T> {
    const base =
      project && roles.projectMemberRules ? RuleSet.of(asRules(roles.projectMemberRules())) : RuleSet.empty();
    const held = RuleSet.merge(grants.active().map((grant) => asRules(roles.rulesFor(grant))));
    const withGrants = base.followedBy(held);
    const rules = isProjectAdmin ? withGrants.followedBy(RuleSet.of(asRules(roles.projectAdminRules()))) : withGrants;
    return new ProjectResourcePermission<T>(
      narrowToOauthScopes(rules, roles, oauthScopes),
      grants,
      false,
      isProjectAdmin,
      project
    );
  }

  static implicitAdmin<T extends AbilityTuple>({
    roles,
    project = null,
    oauthScopes
  }: {
    roles: TResourceRoles<T>;
    project?: Project | null;
    oauthScopes?: string[];
  }): ProjectResourcePermission<T> {
    const base =
      project && roles.projectMemberRules ? RuleSet.of(asRules(roles.projectMemberRules())) : RuleSet.empty();
    return new ProjectResourcePermission<T>(
      narrowToOauthScopes(base.followedBy(RuleSet.of(asRules(roles.projectAdminRules()))), roles, oauthScopes),
      ActorGrants.empty(),
      true,
      true,
      project
    );
  }

  static implicitMember<T extends AbilityTuple>({
    roles,
    project,
    oauthScopes
  }: {
    roles: TResourceRoles<T>;
    project: Project;
    oauthScopes?: string[];
  }): ProjectResourcePermission<T> {
    return new ProjectResourcePermission<T>(
      narrowToOauthScopes(
        RuleSet.of(asRules(roles.projectMemberRules ? roles.projectMemberRules() : [])),
        roles,
        oauthScopes
      ),
      ActorGrants.empty(),
      false,
      false,
      project
    );
  }

  // Delegated OAuth tokens get this for a product whose roles have no OAuth scope rules.
  static none<T extends AbilityTuple>(): ProjectResourcePermission<T> {
    return new ProjectResourcePermission<T>(RuleSet.empty(), ActorGrants.empty(), false, false);
  }

  get memberships(): Membership[] {
    return this.grants.memberships;
  }

  hasRole({ slug }: { slug: string }): boolean {
    return this.grants.hasActiveRole(slug);
  }
}
