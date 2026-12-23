import { SmtpTemplates, TDomainMailer } from "@app/domains/lib/mail";
import { Organization } from "@app/domains/platform/organizations/ce/module";
import { unique } from "@app/lib/fn";
import { SsoProvider } from "@app/lib/types";

import { TOrgSsoMethods } from "../dependencies";

export type TInvitationMailConfig = { siteUrl?: string; isSmtpConfigured: boolean };

// Who sent an invitation, as the mail names them.
export type TInviter = { firstName: string | null; email: string | null } | null;

// Builds the links an invitation leads to and sends its mail.
export type TInvitationMailService = {
  // False when SMTP isn't configured: callers return the links instead of mailing them.
  canSendMail(): boolean;
  // The signup link returned to the caller in place of mail, with the address as given.
  signupLink(token: string, email: string, orgId: string | undefined): string;
  // Where an invitee of an org enforcing SSO signs in.
  findSsoLoginUrl(org: Organization): Promise<string>;
  // findSsoLoginUrl for many orgs at once, by org id.
  findSsoLoginUrls(orgs: Organization[]): Promise<Map<string, string>>;
  // The signup link a mail carries, with the address encoded.
  signupInviteUrl(token: string, email: string, orgId: string | undefined): string;
  sendOrgInvite(input: {
    recipient: string;
    inviter: TInviter;
    organizationName: string | undefined;
    callbackUrl: string;
  }): Promise<void>;
  // Tells someone who already has an account that they were added as an admin.
  sendOrgAssignment(input: {
    recipient: string;
    inviter: TInviter;
    organization: { id: string; name: string };
  }): Promise<void>;
  sendSubOrgInvite(subOrg: Organization, recipients: string[]): Promise<void>;
  sendReminder(input: { recipient: string; organizationName: string; callbackUrl: string }): Promise<void>;
};

const ORG_INVITE_SUBJECT = "Infisical organization invitation";

export class InvitationMailService implements TInvitationMailService {
  constructor(
    private readonly mailer: TDomainMailer,
    private readonly orgSsoMethods: TOrgSsoMethods,
    private readonly config: TInvitationMailConfig
  ) {}

  canSendMail(): boolean {
    return this.config.isSmtpConfigured;
  }

  signupLink(token: string, email: string, orgId: string | undefined): string {
    return `${this.siteUrl}/signupinvite?token=${token}&to=${email}&organization_id=${orgId}`;
  }

  async findSsoLoginUrl(org: Organization): Promise<string> {
    const authMethods = await this.orgSsoMethods.findOrgAuthMethods([org.id]);
    return this.ssoLoginUrl(org, authMethods.get(org.id));
  }

  async findSsoLoginUrls(orgs: Organization[]): Promise<Map<string, string>> {
    const authMethods = await this.orgSsoMethods.findOrgAuthMethods(unique(orgs.map((org) => org.id)));
    return new Map(orgs.map((org) => [org.id, this.ssoLoginUrl(org, authMethods.get(org.id))]));
  }

  signupInviteUrl(token: string, email: string, orgId: string | undefined): string {
    return `${this.siteUrl}/signupinvite?token=${token}&to=${encodeURIComponent(email)}&organization_id=${orgId}`;
  }

  async sendOrgInvite({
    recipient,
    inviter,
    organizationName,
    callbackUrl
  }: {
    recipient: string;
    inviter: TInviter;
    organizationName: string | undefined;
    callbackUrl: string;
  }): Promise<void> {
    await this.mailer.sendMail({
      template: SmtpTemplates.OrgInvite,
      subjectLine: ORG_INVITE_SUBJECT,
      recipients: [recipient],
      substitutions: {
        inviterFirstName: inviter?.firstName,
        inviterUsername: inviter?.email,
        organizationName,
        callback_url: callbackUrl
      }
    });
  }

  async sendOrgAssignment({
    recipient,
    inviter,
    organization
  }: {
    recipient: string;
    inviter: TInviter;
    organization: { id: string; name: string };
  }): Promise<void> {
    await this.mailer.sendMail({
      template: SmtpTemplates.OrgAssignment,
      subjectLine: "You've been added to an Infisical organization",
      recipients: [recipient],
      substitutions: {
        inviterFirstName: inviter?.firstName,
        inviterUsername: inviter?.email,
        organizationName: organization.name,
        callback_url: `${this.siteUrl}/login?org_id=${organization.id}`
      }
    });
  }

  async sendSubOrgInvite(subOrg: Organization, recipients: string[]): Promise<void> {
    await this.mailer.sendMail({
      template: SmtpTemplates.SubOrgInvite,
      subjectLine: "Infisical sub-organization invitation",
      recipients,
      substitutions: {
        subOrganizationName: subOrg.slug,
        callback_url: `${this.siteUrl}/organizations/${subOrg.id}/projects`
      }
    });
  }

  async sendReminder({
    recipient,
    organizationName,
    callbackUrl
  }: {
    recipient: string;
    organizationName: string;
    callbackUrl: string;
  }): Promise<void> {
    await this.mailer.sendMail({
      template: SmtpTemplates.OrgInvite,
      subjectLine: `Reminder: You have been invited to ${organizationName} on Infisical`,
      recipients: [recipient],
      substitutions: { organizationName, callback_url: callbackUrl }
    });
  }

  private get siteUrl(): string {
    return this.config.siteUrl ?? "";
  }

  // LDAP signs in with credentials and has no redirect, so it goes to the org's LDAP login form.
  private ssoLoginUrl(org: Organization, authMethod: SsoProvider | undefined): string {
    const slug = encodeURIComponent(org.slug);
    if (authMethod === SsoProvider.Oidc) return `${this.siteUrl}/api/v1/sso/oidc/login?orgSlug=${slug}`;
    if (authMethod === SsoProvider.Saml) return `${this.siteUrl}/api/v1/sso/redirect/saml2/organizations/${slug}`;
    if (authMethod === SsoProvider.Ldap) return `${this.siteUrl}/login/ldap?organizationSlug=${slug}`;
    return `${this.siteUrl}/login`;
  }
}
