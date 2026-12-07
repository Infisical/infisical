import {
  MfaPolicy,
  MfaSessionStatus,
  TMfaFactorService,
  TMfaSessionService
} from "@app/domains/platform/user-accounts/ce/module";
import { MfaMethod } from "@app/lib/auth/actor-types";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { BadRequestError } from "../../../lib/errors";

type TMfaDeps = {
  mfaSessionService: Pick<
    TMfaSessionService,
    "createMfaSession" | "getMfaSession" | "deleteMfaSession" | "sendStepUpMfaCode"
  >;
  orgDAL: Pick<TOrgDALFactory, "findRootOrgDetails">;
  userDAL: Pick<TUserDALFactory, "findById">;
  mfaFactorService: Pick<TMfaFactorService, "getEnrolledMethods">;
};

export const enforceMfa = async (
  { mfaSessionService, orgDAL, userDAL, mfaFactorService }: TMfaDeps,
  {
    userId,
    orgId,
    actorEmail,
    accountId,
    mfaSessionId,
    tokenVersionId,
    allowCliHandoff
  }: {
    userId: string;
    orgId: string;
    actorEmail: string;
    accountId: string;
    mfaSessionId?: string;
    tokenVersionId?: string;
    allowCliHandoff?: boolean;
  }
) => {
  if (!mfaSessionId) {
    // A sub-org session carries the sub-org's id, but the MFA policy lives on its root org.
    const org = await orgDAL.findRootOrgDetails(orgId);
    const user = await userDAL.findById(userId);

    const policy = MfaPolicy.forOrg(org);
    const allowedMethods = policy.isRequiredFor(user ?? {}) ? policy.allowedMethodsFor(user ?? {}) : [MfaMethod.EMAIL];
    const enrolledMethods = user ? await mfaFactorService.getEnrolledMethods(user) : [];
    const { challengeMethod } = MfaPolicy.resolveChallenge({
      allowedMethods,
      enrolledMethods,
      preferredMethod: user?.selectedMfaMethod
    });
    const mfaMethod = challengeMethod ?? allowedMethods[0];

    // Bound to the session that raised the challenge
    const newMfaSessionId = await mfaSessionService.createMfaSession({
      userId,
      resourceId: accountId,
      mfaMethod,
      initiatingTokenVersionId: tokenVersionId,
      allowCliHandoff
    });

    if (mfaMethod === MfaMethod.EMAIL && actorEmail) {
      await mfaSessionService.sendStepUpMfaCode(userId, actorEmail);
    }

    throw new BadRequestError({
      name: "SESSION_MFA_REQUIRED",
      message: "MFA verification required to access this account",
      details: { mfaSessionId: newMfaSessionId, mfaMethod }
    });
  }

  const mfaSession = await mfaSessionService.getMfaSession(mfaSessionId);
  if (!mfaSession) {
    throw new BadRequestError({ message: "MFA session not found or expired" });
  }
  if (mfaSession.userId !== userId) {
    throw new BadRequestError({ message: "MFA session does not belong to current user" });
  }
  if (mfaSession.resourceId !== accountId) {
    throw new BadRequestError({ message: "MFA session is for a different account" });
  }
  if (mfaSession.initiatingTokenVersionId && mfaSession.initiatingTokenVersionId !== tokenVersionId) {
    throw new BadRequestError({ message: "MFA session belongs to a different login session" });
  }
  if (mfaSession.status !== MfaSessionStatus.ACTIVE) {
    throw new BadRequestError({ message: "MFA session is not verified. Please complete MFA verification first." });
  }
  await mfaSessionService.deleteMfaSession(mfaSessionId);
};
