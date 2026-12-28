import { TDueInvitation, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { Organization, TOrganizationsService } from "@app/domains/platform/organizations/ce/module";
import { TokenType, TOneTimeTokenService } from "@app/domains/platform/user-accounts/ce/module";
import { applyJitter } from "@app/lib/dates";
import { delay } from "@app/lib/delay";
import { logger } from "@app/lib/logger";

import { TOrgSsoSettings } from "../dependencies";
import { TInvitationMailService } from "../invitation-mail/service";

export type TInvitationReminderService = {
  // The daily reminder of invitations nobody accepted.
  notifyInvitedUsers(): Promise<void>;
};

export class InvitationReminderService implements TInvitationReminderService {
  constructor(
    private readonly membershipService: TMembershipService,
    private readonly organizationsService: TOrganizationsService,
    private readonly orgSsoSettings: TOrgSsoSettings,
    private readonly oneTimeTokenService: TOneTimeTokenService,
    private readonly invitationMailService: TInvitationMailService
  ) {}

  async notifyInvitedUsers(): Promise<void> {
    logger.info(`daily-resource-cleanup: notify invited users started`);
    const due = await this.membershipService.listInvitationsDue();

    const orgs = new Map<string, { org: Organization; isSsoEnforced: boolean } | null>();
    for (const { orgId } of due) {
      if (!orgs.has(orgId)) {
        // eslint-disable-next-line no-await-in-loop
        const [org, sso] = await Promise.all([
          this.organizationsService.findAnyOrganization(orgId),
          this.orgSsoSettings.findSettings(orgId)
        ]);
        orgs.set(orgId, org && sso ? { org, isSsoEnforced: sso.isSsoEnforced } : null);
      }
    }
    const invitations = due.flatMap((invitation) => {
      const found = orgs.get(invitation.orgId);
      return found && invitation.inviteEmail ? [{ ...invitation, inviteEmail: invitation.inviteEmail, ...found }] : [];
    });

    const ssoLoginUrls = await this.invitationMailService.findSsoLoginUrls(
      invitations.filter(({ isSsoEnforced }) => isSsoEnforced).map(({ org }) => org)
    );
    const tokens = await this.oneTimeTokenService.issueMany(
      invitations
        .filter(({ isSsoEnforced }) => !isSsoEnforced)
        .map(({ userId, orgId }) => ({ type: TokenType.TOKEN_EMAIL_ORG_INVITATION, userId, orgId }))
    );
    const tokenByUserOrg = new Map(tokens.map((issued) => [`${issued.userId}:${issued.orgId}`, issued.token]));

    const notified: string[] = [];
    await Promise.all(
      invitations.map(
        async ({
          membershipId,
          userId,
          inviteEmail,
          org,
          isSsoEnforced
        }: TDueInvitation & { inviteEmail: string; org: Organization; isSsoEnforced: boolean }) => {
          let callbackUrl: string;
          if (isSsoEnforced) {
            callbackUrl = ssoLoginUrls.get(org.id) as string;
          } else {
            const token = tokenByUserOrg.get(`${userId}:${org.id}`);
            if (!token) return;
            callbackUrl = this.invitationMailService.signupInviteUrl(token, inviteEmail, org.id);
          }

          await delay(Math.max(0, applyJitter(0, 2000)));
          try {
            await this.invitationMailService.sendReminder({
              recipient: inviteEmail,
              organizationName: org.name,
              callbackUrl
            });
            notified.push(membershipId);
          } catch (err) {
            logger.error(err, `daily-resource-cleanup: notify invited users failed to send email`);
          }
        }
      )
    );

    if (notified.length) await this.membershipService.markInvited(notified);
    logger.info(`daily-resource-cleanup: notify invited users completed`);
  }
}
