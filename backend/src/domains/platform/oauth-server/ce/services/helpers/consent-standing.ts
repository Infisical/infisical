import { OrganizationActionScope } from "@app/db/schemas";
import { TActorContextBase } from "@app/domains/lib/actor-context";
import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import {
  TActorContextService,
  TOrganizationSettings,
  TOrganizationsService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { MfaPolicy, TUserService, User } from "@app/domains/platform/user-accounts/ce/module";
import { AuthMethod, MfaMethod } from "@app/lib/auth/actor-types";
import { userPrincipal } from "@app/lib/auth/principal";

import { assertOauthOrg } from "./oauth-org";

export type TConsentingSession = {
  userId: string;
  authMethod: AuthMethod;
  issuingRootOrgId?: string;
  isMfaVerified?: boolean;
  mfaMethod?: MfaMethod;
  idpMfaOrgId?: string;
};

type TConsentStandingServices = {
  organizationsService: TOrganizationsService;
  actorContextService: TActorContextService<TActorContextBase>;
  orgPermissionService: TOrgPermissionService;
  userService: TUserService;
};

// What every consent checks about the person consenting, in the org the grant is for. A session that org's sign-in
// policy refuses (enforced SSO, or another org's IdP) can't consent for it, and neither can a user with no standing
// there. Consent also accepts the pre-MFA access token, so without the MFA check a password alone could mint OAuth
// tokens: the session must have done the MFA the org requires, or the org must trust its IdP's MFA. `assertOrg` runs
// where the org's own switches have always been checked, before the user and MFA checks.
export const assertConsentStanding = async (
  { organizationsService, actorContextService, orgPermissionService, userService }: TConsentStandingServices,
  session: TConsentingSession,
  orgId: string,
  assertOrg?: (org: TOrganizationSettings) => void
): Promise<{ org: TOrganizationSettings; user: User }> => {
  const user = await userService.findUser(session.userId);
  const consentActor = await actorContextService.forSession({
    principal: userPrincipal(
      { id: session.userId, username: user?.username ?? "", email: user?.email },
      session.authMethod,
      session.issuingRootOrgId
    ),
    orgId
  });
  await orgPermissionService.getOrgPermission({
    actor: consentActor,
    scope: OrganizationActionScope.ParentOrganization
  });

  const org = await assertOauthOrg(organizationsService, orgId);
  assertOrg?.(org);

  if (!user) throw new AuthenticationRefusedError({ message: "User not found" });

  if (
    MfaPolicy.forOrg(org).requiresChallenge({
      user,
      authMethod: session.authMethod,
      idpMfaOrgId: session.idpMfaOrgId,
      isMfaVerified: session.isMfaVerified,
      mfaMethod: session.mfaMethod
    })
  ) {
    throw new AuthenticationRefusedError({
      message: "Multi-factor authentication is required before authorizing this application"
    });
  }

  return { org, user };
};
