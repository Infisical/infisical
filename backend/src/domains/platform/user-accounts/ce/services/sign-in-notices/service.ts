import { AccessScope, OrgMembershipRole } from "@app/db/schemas";
import { SmtpTemplates, TDomainMailer } from "@app/domains/lib/mail";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { NotificationType, TInAppNotificationService } from "@app/domains/platform/in-app-notifications/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { removeTrailingSlash } from "@app/lib/fn";
import { logger } from "@app/lib/logger";

import { User } from "../../models/user";
import { TUserStore } from "../dependencies";

export type TSignInNoticeConfig = {
  siteUrl?: string;
};

export type TSignInNoticeInput = {
  user: User;
  organizationId: string;
  ipAddress: string;
  userAgent: string;
};

// What a completed sign-in tells people by mail and in the app. A failed mail is logged, never fails the sign-in.
export type TSignInNoticeService = {
  // Records the device and tells the user about it when it is new. Only once the sign-in is complete, MFA included.
  trackDevice(user: User, ip: string, userAgent: string): Promise<User>;
  // Tells the org's other admins that the user signed in past enforced SSO.
  alertAdminsOfSsoBypass(input: TSignInNoticeInput): Promise<void>;
};

export class SignInNoticeService implements TSignInNoticeService {
  constructor(
    private readonly userStore: TUserStore,
    private readonly membershipService: TMembershipService,
    private readonly inAppNotificationService: TInAppNotificationService,
    private readonly mailer: TDomainMailer,
    private readonly config: TSignInNoticeConfig
  ) {}

  async trackDevice(user: User, ip: string, userAgent: string): Promise<User> {
    if (!user.recordDevice({ ip, userAgent })) return user;
    const saved = await this.userStore.saveDevices(user);
    await this.inAppNotificationService.createUserNotifications([
      {
        userId: user.id,
        type: NotificationType.LOGIN_FROM_NEW_DEVICE,
        title: "Login From New Device",
        body: `A new device with IP **${ip}** and User Agent **${userAgent}** has logged into your account.`
      }
    ]);
    if (user.email) {
      await this.mailer
        .sendMail({
          template: SmtpTemplates.NewDeviceJoin,
          subjectLine: "Successful login from new device",
          recipients: [user.email],
          substitutions: { email: user.email, timestamp: new Date().toString(), ip, userAgent }
        })
        .catch((error) => logger.error(error, "Failed to send new device login email"));
    }
    return saved;
  }

  async alertAdminsOfSsoBypass({ user, organizationId, ipAddress, userAgent }: TSignInNoticeInput) {
    const members = await this.membershipService.listMembers(
      { scope: AccessScope.Organization, orgId: organizationId },
      { actorType: ActorType.USER }
    );
    const adminIds = members
      .filter((membership) => membership.assignsRole(OrgMembershipRole.Admin))
      .map((membership) => membership.actor.id)
      .filter((adminId) => adminId !== user.id);
    const admins = await this.userStore.listByIds([...new Set(adminIds)]);
    const adminEmails = admins.map((admin) => admin.email).filter((email): email is string => Boolean(email));
    if (!adminEmails.length) return;

    await this.inAppNotificationService.createUserNotifications(
      admins.map((admin) => ({
        userId: admin.id,
        orgId: organizationId,
        type: NotificationType.ADMIN_SSO_BYPASS,
        title: "Security Alert: SSO Bypass",
        body: `The organization member **${user.email}** has bypassed enforced SSO login.`
      }))
    );
    await this.mailer
      .sendMail({
        recipients: adminEmails,
        subjectLine: "Security Alert: SSO Bypass",
        substitutions: {
          email: user.email,
          timestamp: new Date().toISOString(),
          ip: ipAddress,
          userAgent,
          siteUrl: removeTrailingSlash(this.config.siteUrl || "https://app.infisical.com"),
          orgId: organizationId
        },
        template: SmtpTemplates.OrgAdminBreakglassAccess
      })
      .catch((error) => logger.error(error, "Failed to send SSO bypass alert email"));
  }
}
