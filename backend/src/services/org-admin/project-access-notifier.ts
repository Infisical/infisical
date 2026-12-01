import { ProjectMembershipRole } from "@app/db/schemas";
import { NotificationType, TInAppNotificationService } from "@app/domains/platform/in-app-notifications/ce/module";
import type { TProjectAccessNotifier } from "@app/domains/platform/project-management/ce/module";

import { TProjectMembershipDALFactory } from "../project-membership/project-membership-dal";
import { SmtpTemplates, TSmtpService } from "../smtp/smtp-service";

// Tells a project's other admins that an org admin gave themselves access: an in-app notification through the In-app
// Notifications domain and an email (email is Alerting's, not that domain's). Built at the top level because it reads
// the project's members and sends mail through legacy services.
export const projectAccessNotifierFactory = ({
  projectMembershipDAL,
  inAppNotificationService,
  smtpService
}: {
  projectMembershipDAL: Pick<TProjectMembershipDALFactory, "findAllProjectMembers">;
  inAppNotificationService: Pick<TInAppNotificationService, "createUserNotifications">;
  smtpService: Pick<TSmtpService, "sendMail">;
}): TProjectAccessNotifier => ({
  notifyOrgAdminSelfGrant: async ({ project, orgAdminUserId }) => {
    const projectMembers = await projectMembershipDAL.findAllProjectMembers(project.id);
    const projectAdmins = projectMembers.filter(
      (member) =>
        member.roles.some((role) => role.role === ProjectMembershipRole.Admin) && member.userId !== orgAdminUserId
    );
    const adminEmails = projectAdmins.map((member) => member.user.email!).filter(Boolean);
    const actorEmail = projectMembers.find((member) => member.userId === orgAdminUserId)?.user?.username;
    if (!actorEmail) return;

    await inAppNotificationService.createUserNotifications(
      projectAdmins.map((member) => ({
        userId: member.userId,
        orgId: project.orgId,
        type: NotificationType.DIRECT_PROJECT_ACCESS_ISSUED_TO_ADMIN,
        title: "Direct Project Access Issued",
        body: `The organization admin **${actorEmail}** has self-issued direct access to the project **${project.name}**.`
      }))
    );
    if (adminEmails.length) {
      await smtpService.sendMail({
        template: SmtpTemplates.OrgAdminProjectDirectAccess,
        recipients: adminEmails,
        subjectLine: "Organization Admin Project Direct Access Issued",
        substitutions: { projectName: project.name, email: actorEmail }
      });
    }
  }
});
