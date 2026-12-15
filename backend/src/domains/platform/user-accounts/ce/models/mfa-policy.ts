import { SsoPolicy } from "@app/domains/platform/organizations/ce/module";
import { AuthMethod, MfaMethod } from "@app/lib/auth/actor-types";

// Whether an org lets its identity provider's word that a SAML or OIDC login passed MFA stand in for Infisical's own
// challenge.
export enum SsoMfaTrust {
  None = "none",
  Signal = "signal"
}

export type TMfaPolicyOrg = {
  id?: string;
  enforceMfa?: boolean | null;
  allowedMfaMethods?: string[] | null;
  ssoMfaTrust?: string | null;
};

export type TMfaPolicyUser = { isMfaEnabled?: boolean | null; selectedMfaMethod?: string | null };

export type TMfaChallenge = { usableMethods: MfaMethod[]; challengeMethod: MfaMethod | null };

export type TStepUpChallenge = { challenge: MfaMethod; accepted: MfaMethod[] };

export const RECOVERY_CODE_MFA_ASSURANCE = "recovery-code";
export type TMfaAssurance = MfaMethod | typeof RECOVERY_CODE_MFA_ASSURANCE;

const METHOD_PRIORITY: readonly MfaMethod[] = [MfaMethod.WEBAUTHN, MfaMethod.TOTP, MfaMethod.EMAIL];

const unique = <T>(values: T[]): T[] => [...new Set(values)];

// What a root org's MFA settings require of its members. An org without settings (none given) requires nothing.
export class MfaPolicy {
  private constructor(
    private readonly orgId: string | undefined,
    private readonly enforceMfa: boolean | null | undefined,
    private readonly allowedMfaMethods: readonly string[] | null | undefined,
    private readonly ssoMfaTrust: string | null | undefined
  ) {}

  static forOrg(org?: TMfaPolicyOrg | null): MfaPolicy {
    return new MfaPolicy(org?.id, org?.enforceMfa, org?.allowedMfaMethods, org?.ssoMfaTrust);
  }

  // Strongest first.
  static get methodPriority(): readonly MfaMethod[] {
    return METHOD_PRIORITY;
  }

  get isEnforced(): boolean {
    return Boolean(this.enforceMfa);
  }

  // The methods the org accepts, strongest first; email when it lists none.
  get allowedMethods(): MfaMethod[] {
    const allowed = METHOD_PRIORITY.filter((method) => this.allowedMfaMethods?.includes(method));
    return allowed.length ? allowed : [MfaMethod.EMAIL];
  }

  isRequiredFor(user: TMfaPolicyUser): boolean {
    return this.isEnforced || Boolean(user.isMfaEnabled);
  }

  allowedMethodsFor(user: TMfaPolicyUser): MfaMethod[] {
    return this.isEnforced ? this.allowedMethods : [(user.selectedMfaMethod as MfaMethod) ?? MfaMethod.EMAIL];
  }

  // Whether the MFA the IdP performed satisfies this org's enforcement. Only SAML and OIDC carry a signed IdP signal,
  // and the proof must name this org, so one org's verdict never carries into another.
  trustsIdp({ authMethod, idpMfaOrgId }: { authMethod: AuthMethod; idpMfaOrgId?: string }): boolean {
    if (!this.isEnforced) return false;
    if (!SsoPolicy.isSamlMethod(authMethod) && authMethod !== AuthMethod.OIDC) return false;
    return this.ssoMfaTrust === SsoMfaTrust.Signal && idpMfaOrgId === this.orgId;
  }

  // What stood in for MFA on a sign-in that raised no challenge, as the selection's audit records it.
  satisfiedBy({
    user,
    authMethod,
    idpMfaOrgId
  }: {
    user: TMfaPolicyUser;
    authMethod: AuthMethod;
    idpMfaOrgId?: string;
  }): "infisical" | "not-required" | "idp" {
    if (!this.isRequiredFor(user)) return "not-required";
    if (this.trustsIdp({ authMethod, idpMfaOrgId })) return "idp";
    return "infisical";
  }

  // Whether a session has to prove MFA for this org: it is required, the IdP's MFA doesn't stand in for it, and the
  // session hasn't proved a method this org allows. Moving into another org (`hasOrgChanged`) always asks again.
  requiresChallenge({
    user,
    authMethod,
    idpMfaOrgId,
    isMfaVerified,
    mfaMethod,
    hasOrgChanged = false
  }: {
    user: TMfaPolicyUser;
    authMethod: AuthMethod;
    idpMfaOrgId?: string;
    isMfaVerified?: boolean;
    mfaMethod?: MfaMethod;
    hasOrgChanged?: boolean;
  }): boolean {
    if (!this.isRequiredFor(user) || this.trustsIdp({ authMethod, idpMfaOrgId })) return false;
    return !isMfaVerified || !mfaMethod || !this.allowedMethodsFor(user).includes(mfaMethod) || hasOrgChanged;
  }

  // The user's preferred method if it is allowed and set up, else the strongest that is. A null challengeMethod means
  // the user must enroll an allowed method first.
  static resolveChallenge({
    allowedMethods,
    enrolledMethods,
    preferredMethod
  }: {
    allowedMethods: MfaMethod[];
    enrolledMethods: MfaMethod[];
    preferredMethod?: string | null;
  }): TMfaChallenge {
    const usableMethods = METHOD_PRIORITY.filter(
      (method) => allowedMethods.includes(method) && enrolledMethods.includes(method)
    );
    const challengeMethod = usableMethods.find((method) => method === preferredMethod) ?? usableMethods[0] ?? null;
    return { usableMethods, challengeMethod };
  }

  // Recovery-code logins pass everywhere: that is how a user who lost their only factor still reaches MFA settings.
  static isProofAccepted(proven: string | null | undefined, acceptedMethods: MfaMethod[]): boolean {
    return proven === RECOVERY_CODE_MFA_ASSURANCE || acceptedMethods.includes(proven as MfaMethod);
  }

  // Removing a factor challenges a substitute, since the removed one is usually lost. Every enforcing org that accepts
  // the removed factor must accept the substitute too, or a weaker org's session could strip it and enroll its own to
  // get into the stricter org. With no such substitute, the factor itself is challenged. `accepted` lists every factor
  // a prior proof may carry for this action; only removals accept a substitute.
  stepUpChallenge({
    user,
    enrolledMethods,
    enforcingPolicies,
    excludeMethod
  }: {
    user: TMfaPolicyUser | null;
    enrolledMethods: MfaMethod[];
    enforcingPolicies: MfaPolicy[];
    excludeMethod?: MfaMethod;
  }): TStepUpChallenge {
    const allowedMethods = this.allowedMethodsFor(user ?? {});
    const { usableMethods, challengeMethod } = MfaPolicy.resolveChallenge({
      allowedMethods,
      enrolledMethods,
      preferredMethod: user?.selectedMfaMethod
    });
    const challenge = challengeMethod ?? allowedMethods[0];
    const asResolved = { challenge, accepted: usableMethods.length ? usableMethods : [challenge] };
    if (!user || !excludeMethod) return asResolved;

    const remainingMethods = enrolledMethods.filter((method) => method !== excludeMethod);
    const affectedOrgsAllowedMethods = enforcingPolicies
      .map((policy) => policy.allowedMethods)
      .filter((orgAllowedMethods) => orgAllowedMethods.includes(excludeMethod));

    if (affectedOrgsAllowedMethods.length) {
      const acceptedMethodsForAffectedOrgs = enrolledMethods.filter((method) =>
        affectedOrgsAllowedMethods.every((orgAllowedMethods) => orgAllowedMethods.includes(method))
      );
      const substituteMethods = acceptedMethodsForAffectedOrgs.filter((method) => method !== excludeMethod);

      if (!substituteMethods.length) return { challenge: excludeMethod, accepted: [excludeMethod] };

      const substituteMethod =
        substituteMethods.find((method) => method === challenge) ??
        substituteMethods.find((method) => method === user.selectedMfaMethod) ??
        substituteMethods[0];
      return { challenge: substituteMethod, accepted: acceptedMethodsForAffectedOrgs };
    }

    if (challenge !== excludeMethod) return asResolved;

    const replacement = usableMethods.find((method) => method !== excludeMethod) ?? remainingMethods[0] ?? null;
    if (!replacement) return asResolved;
    return { challenge: replacement, accepted: unique([...asResolved.accepted, replacement]) };
  }
}
