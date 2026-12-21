import { TActorContext } from "@app/domains/lib/actor-context";
import { RuleViolationError } from "@app/domains/lib/errors";
import { Plan, PlanLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

export const CUSTOM_ROLE_NEEDS_RBAC =
  "Failed to assign custom role to identity due to plan RBAC restriction. Upgrade to Infisical Enterprise to assign custom roles.";

export const IDENTITY_LIMIT_REACHED =
  "Failed to create identity due to identity limit reached. Upgrade plan to create more identities.";

// The v2 and project routes word the delete protection refusal differently from v1 (the model's default).
export const V2_DELETE_PROTECTED = "Cannot delete identity while delete protection is enabled";

// The v2 creates check the limit before their transaction, as legacy did; the v1 create counts under the seat lock.
export const assertIdentitySeatAvailable = async (
  licenseService: Pick<TLicenseService, "getPlan" | "getSeatUsage">,
  orgId: string
): Promise<Plan> => {
  const plan = await licenseService.getPlan(orgId);
  if (plan.isLimited(PlanLimit.Identities)) {
    const { identitiesUsed } = await licenseService.getSeatUsage(orgId);
    if (plan.exceeds(PlanLimit.Identities, identitiesUsed)) {
      throw new RuleViolationError({ message: IDENTITY_LIMIT_REACHED });
    }
  }
  return plan;
};

export const DISABLE_MORE_PRIVILEGED = "Failed to disable or enable a more privileged identity";

export const DISABLE_SELF = "A machine identity can't disable itself. Ask an admin or another identity to disable it.";

// Disabling itself would refuse the caller's own token at once, and a disabled identity can't enable itself again.
// The route accepts any case of the UUID and Postgres matches it, so compare without case.
export const assertNotDisablingSelf = (actor: TActorContext, identityId: string, isDisabled: boolean): void => {
  if (
    isDisabled &&
    actor.principal.type === ActorType.IDENTITY &&
    actor.principal.id.toLowerCase() === identityId.toLowerCase()
  ) {
    throw new RuleViolationError({ message: DISABLE_SELF });
  }
};
