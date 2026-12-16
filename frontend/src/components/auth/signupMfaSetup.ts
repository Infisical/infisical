import { useEffect, useRef, useState } from "react";
import { browserSupportsWebAuthn } from "@simplewebauthn/browser";

import type { TMfaEnrollResult } from "@app/components/mfa/setup/types";
import { MfaMethod } from "@app/hooks/api/auth/types";
import { fetchOrganizations } from "@app/hooks/api/organization/queries";
import { Organization, SsoMfaTrust } from "@app/hooks/api/organization/types";
import { fetchUserDetails, useActivateMfa } from "@app/hooks/api/users/queries";
import { AuthMethod, User } from "@app/hooks/api/users/types";
import {
  analytics,
  AnalyticsEvent,
  SignupMfaPromptEntry,
  SignupMfaPromptResolvedProperties
} from "@app/lib/analytics";

const SIGNUP_MFA_METHODS = [MfaMethod.TOTP, MfaMethod.WEBAUTHN] as const;

export type TSignupMfaMethod = (typeof SIGNUP_MFA_METHODS)[number];

export const getSignupMfaMethods = (): TSignupMfaMethod[] =>
  SIGNUP_MFA_METHODS.filter((method) => method !== MfaMethod.WEBAUTHN || browserSupportsWebAuthn());

export const SIGNUP_MFA_ENABLE_FAILED_MESSAGE =
  "Could not turn on two-factor authentication. Your method is saved, so you can turn it on in Personal Settings.";

// Sign-up offers two-factor setup unless something already covers it
export const shouldOfferMfaSetup = (
  user: Pick<User, "isMfaEnabled" | "authMethods">,
  org: Pick<Organization, "enforceMfa" | "ssoMfaTrust"> | undefined
) =>
  !user.isMfaEnabled &&
  !user.authMethods?.includes(AuthMethod.LDAP) &&
  !org?.enforceMfa &&
  org?.ssoMfaTrust !== SsoMfaTrust.Signal;

// The MFA prompt is optional, so a failed lookup skips it rather than blocking sign-up.
export const resolveMfaSetupOffer = async (orgId?: string) => {
  try {
    const [user, orgs] = await Promise.all([fetchUserDetails(), fetchOrganizations()]);
    const org = orgId ? orgs.find((candidate) => candidate.id === orgId) : orgs[0];
    if (orgId && !org) return false;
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
  const [isEnabling, setIsEnabling] = useState(false);
  const hasTrackedView = useRef(false);
  const hasSkipped = useRef(false);

  useEffect(() => {
    if (hasTrackedView.current || !orgId) return;
    hasTrackedView.current = true;
    analytics.captureForOrganization(AnalyticsEvent.SignupMfaPromptViewed, orgId, { entry });
  }, [orgId, entry]);

  const trackResolved = (
    outcome: SignupMfaPromptResolvedProperties["outcome"],
    method: SignupMfaPromptResolvedProperties["method"]
  ) => {
    if (!orgId) return;
    analytics.captureForOrganization(AnalyticsEvent.SignupMfaPromptResolved, orgId, {
      entry,
      outcome,
      method
    });
  };

  // Skipping while MFA is being turned on would leave it on after the user chose to skip.
  const skip = () => {
    if (isEnabling) return;
    hasSkipped.current = true;
    trackResolved("skipped", "none");
    onDone();
  };

  // Skip stays available while the factor is still being enrolled, so an enrollment that lands
  // after the user skipped must not turn MFA on behind the closed prompt and lose its recovery codes.
  const enable = async ({ method, activationMfaSessionId }: TMfaEnrollResult) => {
    if (hasSkipped.current) return;
    setIsEnabling(true);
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
    } finally {
      setIsEnabling(false);
    }
  };

  return { recoveryCodes, isEnabling, skip, enable };
};
