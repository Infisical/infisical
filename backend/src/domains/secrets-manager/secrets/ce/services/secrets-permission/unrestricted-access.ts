import { PureAbility } from "@casl/ability";

import { PermissionDeniedError } from "@app/domains/lib/errors";
import { Permission, TPermissionCheck } from "@app/domains/platform/access-control/ce/module";
import { ProjectPermissionSet } from "@app/domains/platform/projects/ce/module";

// For a read that returns every object of the subject at once: a grant limited by conditions, or narrowed by a
// deny rule, would expose the objects it does not cover.
export const assertUnrestrictedAccess = (
  permission: Permission<ProjectPermissionSet>,
  action: TPermissionCheck<ProjectPermissionSet>["action"],
  subject: TPermissionCheck<ProjectPermissionSet>["subject"]
): void => {
  permission.assert({ action, subject });
  const rules = (permission.toAbility() as PureAbility).rulesFor(action as string, subject);
  const isUnrestricted =
    rules.some((rule) => !rule.inverted && !rule.conditions) && !rules.some((rule) => rule.inverted);
  if (!isUnrestricted) {
    // Built by hand because the check above passes a partial grant, and a denial is what the
    // permission-denied audit hook records.
    throw new PermissionDeniedError({
      denial: {
        action,
        subject,
        matchedRules: rules.map(({ action: ruleAction, inverted, subject: ruleSubject, conditions }) => ({
          action: ruleAction,
          inverted,
          subject: ruleSubject,
          conditions
        }))
      }
    });
  }
};
