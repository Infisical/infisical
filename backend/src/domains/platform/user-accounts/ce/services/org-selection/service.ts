import { AccessScope, TUsers } from "@app/db/schemas";
import { Actor, TActorContextBase } from "@app/domains/lib/actor-context";
import {
  AuthenticationRefusedError,
  EntityNotFoundError,
  PermissionDeniedError,
  RuleViolationError
} from "@app/domains/lib/errors";
import { OrgMembershipState, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import {
  FOREIGN_SSO_SESSION_ERROR_NAME,
  TActorContextService,
  TOrgPermissionService,
  TSsoSessionService
} from "@app/domains/platform/organizations/ce/module";
import { ActorType, AuthMethod, MfaMethod } from "@app/lib/auth/actor-types";
import { userPrincipal } from "@app/lib/auth/principal";

import { SignInSsoPolicy } from "../../models/sign-in-sso-policy";
import { TGoogleSsoLogins, TUserStore } from "../dependencies";
import { AuditedSignInRefusal, TSignInAudit, userAuditActor } from "../helpers/sign-in-audit";
import { TSessionIssuanceService, TUserTokens } from "../session-issuance/service";
import { TSignInMfaService } from "../sign-in-mfa/service";
import { TSignInNoticeService } from "../sign-in-notices/service";

export type TSelectOrganizationInput = {
  userAgent: string | undefined;
  ipAddress: string;
  organizationId: string;
  userId: string;
  userAuthMethod: AuthMethod;
  actorRootOrgId?: string;
  issuingRootOrgId?: string;
  isMfaVerified?: boolean;
  mfaMethod?: MfaMethod;
  idpMfaOrgId?: string;
};

export type TSelectOrganizationResult =
  | { isMfaEnabled: true; mfa: string; mfaMethod: MfaMethod; audits: TSignInAudit[] }
  | (TUserTokens & { isMfaEnabled: false; user: TUsers; audits: TSignInAudit[] });

// Picking the org a signed-in session is for: membership, SSO enforcement and MFA, then the org-scoped session.
export type TOrgSelectionService = {
  selectOrganization(input: TSelectOrganizationInput): Promise<TSelectOrganizationResult>;
};

const membershipInactive = () => new PermissionDeniedError({ message: "User organization membership is inactive" });

export class OrgSelectionService implements TOrgSelectionService {
  constructor(
    private readonly userStore: TUserStore,
    private readonly membershipService: TMembershipService,
    private readonly actorContextService: TActorContextService<TActorContextBase>,
    private readonly ssoSessionService: TSsoSessionService,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly signInMfaService: TSignInMfaService,
    private readonly sessionIssuanceService: TSessionIssuanceService,
    private readonly signInNoticeService: TSignInNoticeService,
    private readonly googleSsoLogins: () => TGoogleSsoLogins
  ) {}

  async selectOrganization({
    userAgent,
    ipAddress,
    organizationId,
    userId,
    userAuthMethod,
    actorRootOrgId,
    issuingRootOrgId,
    isMfaVerified,
    mfaMethod,
    idpMfaOrgId
  }: TSelectOrganizationInput): Promise<TSelectOrganizationResult> {
    if (!userAgent) {
      throw new AuthenticationRefusedError({
        name: "User-Agent header is required",
        message: "You are not allowed to access this resource"
      });
    }

    let user = await this.userStore.findById(userId);
    if (!user || !user.isAccepted)
      throw new RuleViolationError({ message: "User not found", name: "Find user from token" });

    // Any status: the invitation is accepted once the sign-in into the org succeeds.
    const orgMembership = await this.membershipService.findEffectiveOrgMembership({
      actor: Actor.user(user.id),
      orgId: organizationId,
      anyStatus: true
    });
    if (!orgMembership) {
      throw new PermissionDeniedError({
        message: `User does not have access to the organization with ID ${organizationId}`
      });
    }

    const principal = userPrincipal(user, userAuthMethod, issuingRootOrgId);
    const { org: selectedOrg } = await this.actorContextService.forPrincipal({ principal, orgId: organizationId });
    const isSubOrganization = selectedOrg.rootOrgId !== selectedOrg.id;

    if (!orgMembership.isActive) throw membershipInactive();

    let rootOrgActor: TActorContextBase = { principal, org: selectedOrg };
    if (isSubOrganization) {
      rootOrgActor = await this.actorContextService
        .forPrincipal({ principal, orgId: selectedOrg.rootOrgId })
        .catch((error: unknown) => {
          if (error instanceof EntityNotFoundError)
            throw new RuleViolationError({ message: "Invalid sub-organization" });
          throw error;
        });
      const rootOrgMembership = await this.membershipService.getMember(
        { scope: AccessScope.Organization, orgId: selectedOrg.rootOrgId },
        Actor.user(user.id)
      );
      if (!rootOrgMembership) {
        throw new PermissionDeniedError({ message: "User does not have access to the root organization" });
      }
      if (!rootOrgMembership.isActive) throw membershipInactive();
    }
    const rootOrg = rootOrgActor.org;

    const ssoRefusal = await this.ssoSessionService.findSsoSessionRefusal(rootOrgActor);
    if (ssoRefusal) {
      const isForeignSession = ssoRefusal.name === FOREIGN_SSO_SESSION_ERROR_NAME;
      throw new AuditedSignInRefusal(
        { message: ssoRefusal.message, ...(isForeignSession ? { name: FOREIGN_SSO_SESSION_ERROR_NAME } : {}) },
        isForeignSession
          ? [
              {
                orgId: organizationId,
                principal,
                actor: userAuditActor(user, userAuthMethod),
                event: {
                  type: EventType.SELECT_ORGANIZATION_REFUSED,
                  metadata: { organizationId, organizationName: selectedOrg.name }
                },
                ipAddress,
                userAgent
              }
            ]
          : []
      );
    }

    const ssoPolicy = SignInSsoPolicy.restore({ rootOrgId: rootOrg.id, ...rootOrg.ssoPolicy });
    ssoPolicy.assertGoogleSsoSatisfied({
      authMethod: userAuthMethod,
      canBypass:
        ssoPolicy.needsGoogleSsoBypass(userAuthMethod) &&
        (await this.orgPermissionService.canBypassSso({ userId: user.id, rootOrgId: rootOrg.id }))
    });

    if (userAuthMethod === AuthMethod.GOOGLE) await this.googleSsoLogins().recordGoogleSsoLogin(rootOrg.id);

    if (!isSubOrganization && !OrgMembershipState.of(orgMembership).isAccepted) {
      await this.membershipService.acceptUserInvitation({
        userId: user.id,
        orgId: organizationId,
        onlyIfInvited: false
      });
    }

    const mfa = await this.signInMfaService.challengeOrgSelection({
      user,
      rootOrgId: rootOrg.id,
      authMethod: userAuthMethod,
      issuingRootOrgId,
      idpMfaOrgId,
      isMfaVerified,
      mfaMethod,
      hasOrgChanged: actorRootOrgId ? actorRootOrgId !== rootOrg.id : false
    });
    if (mfa.challenge) {
      return { isMfaEnabled: true, mfa: mfa.challenge.mfa, mfaMethod: mfa.challenge.mfaMethod, audits: [] };
    }

    user = await this.signInNoticeService.trackDevice(user, ipAddress, userAgent);

    const tokens = await this.sessionIssuanceService.issueUserTokens({
      authMethod: userAuthMethod,
      userId: user.id,
      userAgent,
      ip: ipAddress,
      organizationId: isSubOrganization ? rootOrg.id : organizationId,
      subOrganizationId: isSubOrganization ? organizationId : undefined,
      issuingRootOrgId,
      isMfaVerified,
      mfaMethod,
      idpMfaOrgId
    });

    const audits: TSignInAudit[] = [];
    if (ssoPolicy.isBreakGlass({ authMethod: userAuthMethod, issuingRootOrgId })) {
      audits.push({
        orgId: organizationId,
        principal,
        actor: { type: ActorType.USER, metadata: { email: user.email, userId: user.id, username: user.username } },
        event: { type: EventType.ORG_ADMIN_BYPASS_SSO, metadata: {} },
        ipAddress,
        userAgent
      });
      await this.signInNoticeService.alertAdminsOfSsoBypass({ user, organizationId, ipAddress, userAgent });
    }

    audits.push({
      orgId: organizationId,
      principal,
      actor: userAuditActor(user, userAuthMethod),
      event: isSubOrganization
        ? {
            type: EventType.SELECT_SUB_ORGANIZATION,
            metadata: {
              organizationId,
              organizationName: selectedOrg.name,
              rootOrganizationId: selectedOrg.rootOrgId,
              mfaSatisfiedBy: mfa.mfaSatisfiedBy
            }
          }
        : {
            type: EventType.SELECT_ORGANIZATION,
            metadata: { organizationId, organizationName: selectedOrg.name, mfaSatisfiedBy: mfa.mfaSatisfiedBy }
          },
      ipAddress,
      userAgent
    });

    return { ...tokens, user: user.toJSON(), isMfaEnabled: false, audits };
  }
}
