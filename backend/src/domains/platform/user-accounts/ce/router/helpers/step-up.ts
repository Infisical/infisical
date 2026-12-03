import { FastifyRequest } from "fastify";

import { AuthenticationRefusedError, RuleViolationError } from "@app/domains/lib/errors";
import { AuthMode, MfaMethod } from "@app/lib/auth/actor-types";

import { MfaStepUpResource, TMfaStepUpResource } from "../../models/mfa-session";
import { TMfaFactorService } from "../../services/mfa-factors/service";
import { TMfaSessionService } from "../../services/mfa-session/service";
import { TUserService } from "../../services/users/service";

export { MfaStepUpResource };
export type { TMfaStepUpResource };

export type TStepUpDeps = {
  mfaFactorService: Pick<TMfaFactorService, "isStepUpRequired">;
  mfaSessionService: Pick<
    TMfaSessionService,
    | "getStepUpMethod"
    | "getFactorEnrollmentStepUpMethods"
    | "isMfaSessionActive"
    | "hasRecentMfaAuth"
    | "enforceStepUpMfaLockout"
    | "createMfaSession"
    | "sendMfaCode"
  >;
  userService: Pick<TUserService, "getProfile">;
};

// The step-up grace is scoped to the current login session (tokenVersionId), never the user, so proving MFA in one
// session can't authorize another. Every step-up gated route is JWT-only, so the request always carries a session id;
// this narrows req.auth to read it and rejects any other auth mode.
export const getStepUpSessionId = (req: FastifyRequest): string => {
  if (req.auth.authMode !== AuthMode.JWT) {
    throw new AuthenticationRefusedError({ message: "This action requires a user session" });
  }
  return req.auth.tokenVersionId;
};

// Gates a sensitive action behind a fresh MFA challenge.
//
// A verified session lives for its TTL (5 min) and is tied to the resource and to the factor it proved, so it can't be
// replayed on another action, or on one that would never have asked for that factor. Without a usable proof a pending
// session is minted (emailing the code when that is the method) and SESSION_MFA_REQUIRED is thrown with the session id
// and method, so the client runs the challenge and retries.
//
// The challenged method is what the current org context requires: the enforced method, else the user's preference.
// `mfaMethod` overrides that when the action itself picks the factor (enabling MFA challenges the factor being
// enabled). `excludeMfaMethod` is for removing a factor: the one being removed is never asked for, it is usually the one
// that got lost.
export const ensureStepUpMfa = async (
  { mfaFactorService, mfaSessionService, userService }: TStepUpDeps,
  {
    userId,
    orgId,
    tokenVersionId,
    resourceId,
    mfaSessionId,
    message,
    mfaMethod: mfaMethodOverride,
    acceptedMfaMethods: acceptedMfaMethodsOverride,
    excludeMfaMethod
  }: {
    userId: string;
    orgId?: string;
    tokenVersionId: string;
    resourceId: TMfaStepUpResource;
    mfaSessionId?: string;
    message: string;
    mfaMethod?: MfaMethod;
    acceptedMfaMethods?: MfaMethod[];
    excludeMfaMethod?: MfaMethod;
  }
) => {
  const isMfaManagement = resourceId === MfaStepUpResource.MfaManagement;

  if (isMfaManagement && !(await mfaFactorService.isStepUpRequired(userId))) return;

  // The method is resolved first: a removal may fall back to a substitute factor, and a proof of that substitute must
  // not unlock the other management actions.
  const { challenge: mfaMethod, accepted: acceptedMfaMethods } = mfaMethodOverride
    ? { challenge: mfaMethodOverride, accepted: acceptedMfaMethodsOverride ?? [mfaMethodOverride] }
    : await mfaSessionService.getStepUpMethod({ userId, orgId, excludeMethod: excludeMfaMethod });

  if (
    mfaSessionId &&
    (await mfaSessionService.isMfaSessionActive({
      mfaSessionId,
      userId,
      resourceId,
      tokenVersionId,
      acceptedMfaMethods
    }))
  ) {
    return;
  }

  if (isMfaManagement && (await mfaSessionService.hasRecentMfaAuth(userId, tokenVersionId, acceptedMfaMethods))) {
    return;
  }

  await mfaSessionService.enforceStepUpMfaLockout(userId);

  const user = await userService.getProfile(userId);

  const newMfaSessionId = await mfaSessionService.createMfaSession({
    userId,
    resourceId,
    mfaMethod,
    initiatingTokenVersionId: tokenVersionId
  });

  if (mfaMethod === MfaMethod.EMAIL && user.email) {
    await mfaSessionService.sendMfaCode(userId, user.email);
  }

  throw new RuleViolationError({
    message,
    name: "SESSION_MFA_REQUIRED",
    details: { mfaSessionId: newMfaSessionId, mfaMethod }
  });
};

// Gates every route that starts or persists a new factor. Reachable from the org-less session login hands out before
// MFA, so it must never trust that session on its own. Verifying the challenge opens the management grace window, which
// is what lets the retried request through, so callers never pass the session id back.
export const ensureFactorEnrollmentStepUpMfa = async (
  deps: TStepUpDeps,
  { userId, tokenVersionId }: { userId: string; tokenVersionId: string }
) => {
  const mfaMethods = await deps.mfaSessionService.getFactorEnrollmentStepUpMethods(userId);
  if (!mfaMethods) return;

  await ensureStepUpMfa(deps, {
    userId,
    tokenVersionId,
    resourceId: MfaStepUpResource.MfaManagement,
    message: "Verify with your existing two-factor method before adding a new one",
    mfaMethod: mfaMethods.challenge,
    acceptedMfaMethods: mfaMethods.accepted
  });
};
