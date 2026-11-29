import { MongoAbility, RawRule, subject } from "@casl/ability";

import { PERMISSION_BOUNDARY_ERROR_NAME, PermissionDeniedError } from "@app/domains/lib/errors";
import { permissionBoundsMessage } from "@app/domains/platform/access-control/ce/module";
import {
  ProjectPermission,
  ProjectPermissionIdentityActions,
  ProjectPermissionMemberActions,
  ProjectPermissionSet,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

type TPermissionRule = RawRule & {
  subject?: string | string[];
  action?: string | string[];
};

type TConditionCheck = "unrestricted" | "hasSubjectOrAction" | "hasAction" | "conditionalForbid";

type TPrivilegeAction =
  | typeof ProjectPermissionMemberActions.GrantPrivileges
  | typeof ProjectPermissionMemberActions.AssignAdditionalPrivileges
  | typeof ProjectPermissionIdentityActions.GrantPrivileges
  | typeof ProjectPermissionIdentityActions.AssignAdditionalPrivileges;

type TPrivilegeSubject = ProjectPermissionSub.Member | ProjectPermissionSub.Identity;

type TMissingPermission = { action: unknown; subject: unknown };

const boundaryError = (message: string, missingPermissions: TMissingPermission[]) =>
  new PermissionDeniedError({ name: PERMISSION_BOUNDARY_ERROR_NAME, message, details: { missingPermissions } });

const hasRuleWith = (
  actorAbility: MongoAbility,
  action: string,
  permissionSubject: string,
  check: TConditionCheck
): boolean => {
  const matches = (value: unknown, expected: string) =>
    Array.isArray(value) ? value.some((item) => item === expected) : value === expected;

  const conditionsMatch = (conditions: unknown): boolean => {
    switch (check) {
      case "unrestricted":
        return !conditions || Object.keys(conditions as object).length === 0;
      case "hasSubjectOrAction":
        return (
          Boolean(conditions) &&
          ("assignableSubject" in (conditions as object) || "assignableAction" in (conditions as object))
        );
      case "hasAction":
        return Boolean(conditions) && "assignableAction" in (conditions as object);
      case "conditionalForbid":
        return Boolean(conditions) && Object.keys(conditions as object).length > 0;
      default:
        return false;
    }
  };

  const inverted = check === "conditionalForbid";
  return actorAbility.rules.some(
    (rule) =>
      Boolean(rule.inverted) === inverted &&
      matches(rule.action, action) &&
      matches(rule.subject, permissionSubject) &&
      conditionsMatch(rule.conditions)
  );
};

// AssignAdditionalPrivileges is also satisfied by the older GrantPrivileges action.
const actionsToTry = (action: TPrivilegeAction, permissionSubject: TPrivilegeSubject): ProjectPermissionSet[0][] => {
  const isAssign =
    action === ProjectPermissionMemberActions.AssignAdditionalPrivileges ||
    action === ProjectPermissionIdentityActions.AssignAdditionalPrivileges;
  if (!isAssign) return [action];
  return [
    action,
    permissionSubject === ProjectPermissionSub.Member
      ? ProjectPermissionMemberActions.GrantPrivileges
      : ProjectPermissionIdentityActions.GrantPrivileges
  ];
};

// A can rule with no conditions, and no cannot rule overriding it.
const hasUnrestrictedGrant = (actorAbility: MongoAbility, action: string, permissionSubject: string): boolean =>
  hasRuleWith(actorAbility, action, permissionSubject, "unrestricted") && actorAbility.can(action, permissionSubject);

const checkChange = (
  usesNewPrivilegeSystem: boolean,
  actions: ProjectPermissionSet[0][],
  permissionSubject: TPrivilegeSubject,
  actorPermission: ProjectPermission,
  targetPermission: ProjectPermission,
  fields: Record<string, string | undefined>
): TMissingPermission[] => {
  if (usesNewPrivilegeSystem) {
    const actorAbility = actorPermission.toAbility() as MongoAbility;
    const checked = subject(permissionSubject, fields);
    const isConditionallyForbidden = actions.some((action) => {
      const rule = actorAbility.relevantRuleFor(action, checked);
      return Boolean(rule?.inverted && rule.conditions);
    });
    if (isConditionallyForbidden) return [{ action: actions[0], subject: permissionSubject }];
  }
  return actorPermission.boundsViolations({
    actions,
    subject: permissionSubject,
    fields,
    targets: [{ permission: targetPermission }]
  });
};

// Each subject and subject:action pair the new rules name must be within what the actor may grant.
const assertRulesGrantable = (
  usesNewPrivilegeSystem: boolean,
  action: TPrivilegeAction,
  permissionSubject: TPrivilegeSubject,
  actorPermission: ProjectPermission,
  targetPermission: ProjectPermission,
  targetIdentifier: string | undefined,
  rules: unknown
) => {
  const actorAbility = actorPermission.toAbility() as MongoAbility;
  const tried = actionsToTry(action, permissionSubject);

  const hasConditionalForbid = tried.some((item) =>
    hasRuleWith(actorAbility, item, permissionSubject, "conditionalForbid")
  );
  if (!hasConditionalForbid && tried.some((item) => hasUnrestrictedGrant(actorAbility, item, permissionSubject))) {
    return;
  }

  const actorHasActionConditions =
    hasRuleWith(actorAbility, action, permissionSubject, "hasAction") ||
    (action === ProjectPermissionMemberActions.AssignAdditionalPrivileges &&
      hasRuleWith(actorAbility, ProjectPermissionMemberActions.GrantPrivileges, permissionSubject, "hasAction")) ||
    (action === ProjectPermissionIdentityActions.AssignAdditionalPrivileges &&
      hasRuleWith(actorAbility, ProjectPermissionIdentityActions.GrantPrivileges, permissionSubject, "hasAction"));

  const targetField =
    permissionSubject === ProjectPermissionSub.Member
      ? { userEmail: targetIdentifier }
      : { identityId: targetIdentifier };
  const checkedSubjects = new Set<string>();
  const checkedPairs = new Set<string>();

  for (const rule of rules as TPermissionRule[]) {
    let ruleSubjects: string[] = [];
    if (Array.isArray(rule.subject)) ruleSubjects = rule.subject as string[];
    else if (rule.subject) ruleSubjects = [rule.subject as string];
    const ruleActions = Array.isArray(rule.action) ? rule.action : [rule.action].filter(Boolean);

    for (const ruleSubject of ruleSubjects) {
      if (!actorHasActionConditions && !checkedSubjects.has(ruleSubject)) {
        const missing = checkChange(
          usesNewPrivilegeSystem,
          tried,
          permissionSubject,
          actorPermission,
          targetPermission,
          {
            ...targetField,
            assignableSubject: ruleSubject
          }
        );
        if (missing.length) {
          throw boundaryError(`You do not have permission to grant privileges on "${ruleSubject}" subject`, missing);
        }
        checkedSubjects.add(ruleSubject);
      }

      for (const ruleAction of ruleActions) {
        const pair = `${ruleSubject}:${ruleAction}`;
        if (!checkedPairs.has(pair)) {
          const missing = checkChange(
            usesNewPrivilegeSystem,
            tried,
            permissionSubject,
            actorPermission,
            targetPermission,
            { ...targetField, assignableSubject: ruleSubject, assignableAction: pair }
          );
          if (missing.length) {
            throw boundaryError(
              `You do not have permission to grant "${ruleAction}" action on "${ruleSubject}" subject`,
              missing
            );
          }
          checkedPairs.add(pair);
        }
      }
    }
  }
};

export type TPrivilegeBoundsCheck = {
  targetType: ActorType.USER | ActorType.IDENTITY;
  rules: unknown;
  actorPermission: ProjectPermission;
  targetPermission: ProjectPermission;
  usesNewPrivilegeSystem: boolean;
  // The target's email (user) or id (identity), matched by conditions on the actor's grant rules. Set only under the
  // new privilege system.
  targetIdentifier: string | undefined;
  // What was refused; the reason gets appended.
  message: string;
};

// Whether the actor may give the target these rules: the actor needs AssignAdditionalPrivileges (or the older
// GrantPrivileges) on the target, and under the new privilege system each rule's subject and action must be within
// what the actor's grant conditions allow.
export const assertPrivilegeWithinBounds = ({
  targetType,
  rules,
  actorPermission,
  targetPermission,
  usesNewPrivilegeSystem,
  targetIdentifier,
  message
}: TPrivilegeBoundsCheck): void => {
  const actorAbility = actorPermission.toAbility() as MongoAbility;
  const isUser = targetType === ActorType.USER;
  const action = isUser
    ? ProjectPermissionMemberActions.AssignAdditionalPrivileges
    : ProjectPermissionIdentityActions.AssignAdditionalPrivileges;
  const legacyAction = isUser
    ? ProjectPermissionMemberActions.GrantPrivileges
    : ProjectPermissionIdentityActions.GrantPrivileges;
  const permissionSubject = isUser ? ProjectPermissionSub.Member : ProjectPermissionSub.Identity;

  const hasDetailedConditions =
    usesNewPrivilegeSystem &&
    (hasRuleWith(actorAbility, action, permissionSubject, "hasSubjectOrAction") ||
      hasRuleWith(actorAbility, legacyAction, permissionSubject, "hasSubjectOrAction"));

  const refusal = () =>
    permissionBoundsMessage({ message, usesNewPrivilegeSystem, action, subject: permissionSubject });

  if (!hasDetailedConditions) {
    const missing = checkChange(
      usesNewPrivilegeSystem,
      [action, legacyAction],
      permissionSubject,
      actorPermission,
      targetPermission,
      isUser ? { userEmail: targetIdentifier } : { identityId: targetIdentifier }
    );
    if (missing.length) throw boundaryError(refusal(), missing);
  } else if (!actorAbility.can(action, permissionSubject) && !actorAbility.can(legacyAction, permissionSubject)) {
    // An empty rule list must not get past an actor who can't grant at all.
    throw boundaryError(refusal(), [{ action, subject: permissionSubject }]);
  }

  if (rules) {
    assertRulesGrantable(
      usesNewPrivilegeSystem,
      action,
      permissionSubject,
      actorPermission,
      targetPermission,
      targetIdentifier,
      rules
    );
  }
};
