import { AccessScope, OrgMembershipRole } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TOrganizationsService } from "@app/domains/platform/organizations/ce/module";
import { TokenType, TOneTimeTokenService, TUserService } from "@app/domains/platform/user-accounts/ce/module";
import { AuthTokenType } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";

import { TOrgSsoSettings } from "../dependencies";
import { findInvitationOrg, isEmailLoginEnabled } from "../helpers/invitation-orgs";

export type TInvitationVerificationConfig = { authSecret: string; signupTokenLifetime: string };

export type TInvitationVerificationService = {
  // Spends the invitation code and, when the invitee may finish signing up with a password, issues a signup token.
  verifyInvitation(input: {
    orgId: string;
    email: string;
    code: string;
  }): Promise<{ token?: string; organizationName: string }>;
};

export class InvitationVerificationService implements TInvitationVerificationService {
  constructor(
    private readonly userService: TUserService,
    private readonly membershipService: TMembershipService,
    private readonly oneTimeTokenService: TOneTimeTokenService,
    private readonly organizationsService: TOrganizationsService,
    private readonly orgSsoSettings: TOrgSsoSettings,
    private readonly instanceConfigService: TInstanceConfigService,
    private readonly config: TInvitationVerificationConfig
  ) {}

  async verifyInvitation({
    orgId,
    email,
    code
  }: {
    orgId: string;
    email: string;
    code: string;
  }): Promise<{ token?: string; organizationName: string }> {
    const user = await this.userService.findUserByUsername(email, { readFrom: ReadFrom.Primary });
    if (!user) throw new EntityNotFoundError({ message: "User not found" });

    const membership = await this.membershipService.getMember(
      { scope: AccessScope.Organization, orgId },
      Actor.user(user.id)
    );
    if (!membership?.isPendingInvitation) {
      if (membership?.isAccepted) {
        throw new RuleViolationError({ message: "User is already a member of this organization" });
      }
      throw new EntityNotFoundError({ message: "No pending invitation found" });
    }

    await this.oneTimeTokenService.consume({
      type: TokenType.TOKEN_EMAIL_ORG_INVITATION,
      userId: user.id,
      orgId,
      code
    });
    const { org, sso } = await findInvitationOrg(this.organizationsService, this.orgSsoSettings, orgId);
    await this.userService.markEmailVerified(user);

    // An account that already finished signing up is accepted into the org when it next signs in.
    if (user.isAccepted) return { organizationName: org.name };

    const isAdminInvite = membership.assignsRole(OrgMembershipRole.Admin);
    if (!isAdminInvite && !(await isEmailLoginEnabled(this.instanceConfigService))) {
      return { organizationName: org.name };
    }
    if (sso.isSsoEnforced && !(sso.allowsAdminBypass && isAdminInvite)) return { organizationName: org.name };

    const token = crypto.jwt().sign(
      {
        authTokenType: AuthTokenType.SIGNUP_TOKEN,
        userId: user.id,
        // The invitation the signup started from, so completing the account attributes it to this org.
        organizationId: orgId
      },
      this.config.authSecret,
      { expiresIn: this.config.signupTokenLifetime as never }
    );
    return { token, organizationName: org.name };
  }
}
