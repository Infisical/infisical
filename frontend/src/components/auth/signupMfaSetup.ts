import { useEffect, useRef, useState } from "react";

import type { TMfaEnrollResult } from "@app/components/mfa/setup/types";
import { MfaMethod } from "@app/hooks/api/auth/types";
import { fetchOrganizations } from "@app/hooks/api/organization/queries";
import { Organization, SsoMfaTrust } from "@app/hooks/api/organization/types";
import { fetchUserDetails, useActivateMfa } from "@app/hooks/api/users/queries";
import { AuthMethod, User } from "@app/hooks/api/users/types";
import { analytics, AnalyticsEvent, SignupMfaPromptEntry } from "@app/lib/analytics";

export const SIGNUP_MFA_METHODS = [MfaMethod.TOTP, MfaMethod.WEBAUTHN] as const;

// Sign-up offers two-factor setup unless something already covers it
export const shouldOfferMfaSetup = (
  user: Pick<User, "isMfaEnabled" | "authMethods">,
  org: Pick<Organization, "enforceMfa" | "ssoMfaTrust"> | undefined
) =>
  !user.isMfaEnabled &&
  !user.authMethods?.includes(AuthMethod.LDAP) &&
  !org?.enforceMfa &&
  org?.ssoMfaTrust !== SsoMfaTrust.Signal;

// The prompt is optional, so a failed lookup skips it rather than blocking sign-up.
export const resolveMfaSetupOffer = async (orgId?: string) => {
  try {
    const [user, orgs] = await Promise.all([fetchUserDetails(), fetchOrganizations()]);
    const org = orgs.find((candidate) => candidate.id === orgId) ?? orgs[0];
    return shouldOfferMfaSetup(user, org);
  } catch {
    return false;
  }
};

const toMethodKey = (method: TMfaEnrollResult["method"]) =>
  method === MfaMethod.TOTP ? ("totp" as const) : ("webauthn" as const);

type Options = {
  orgId: string;
  entry: SignupMfaPromptEntry;
  onDone: () => void;
  onEnableFailed: () => void;
};

// Enrolling hands back an activation proof, so turning MFA on here never asks for a second code.
export const useSignupMfaSetup = ({ orgId, entry, onDone, onEnableFailed }: Options) => {
  const { mutateAsync: activateMfa } = useActivateMfa();
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const hasTrackedView = useRef(false);

  useEffect(() => {
    if (hasTrackedView.current || !orgId) return;
    hasTrackedView.current = true;
    analytics.captureForOrganization(AnalyticsEvent.SignupMfaPromptViewed, orgId, { entry });
  }, [orgId]);

  const trackResolved = (
    outcome: "enabled" | "skipped" | "failed",
    method: "totp" | "webauthn" | "none"
  ) => {
    if (!orgId) return;
    analytics.captureForOrganization(AnalyticsEvent.SignupMfaPromptResolved, orgId, {
      entry,
      outcome,
      method
    });
  };

  const skip = () => {
    trackResolved("skipped", "none");
    onDone();
  };

  const enable = async ({ method, activationMfaSessionId }: TMfaEnrollResult) => {
    try {
      const result = await activateMfa({
        selectedMfaMethod: method,
        mfaSessionId: activationMfaSessionId
      });
      trackResolved("enabled", toMethodKey(method));
      setRecoveryCodes(result.recoveryCodes);
    } catch {
      trackResolved("failed", toMethodKey(method));
      onEnableFailed();
      onDone();
    }
  };

  return { recoveryCodes, skip, enable };
};
