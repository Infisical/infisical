import { render } from "@react-email/components";
import { createTransport } from "nodemailer";
import SMTPTransport from "nodemailer/lib/smtp-transport";
import type { XOAuth2ProvisionCallback } from "nodemailer/lib/xoauth2";
import React from "react";

import { getConfig } from "@app/lib/config/env";
import { InternalServerError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";

import {
  AccessApprovalRequestTemplate,
  AccessApprovalRequestUpdatedTemplate,
  AccessPamRequestAutoApprovedTemplate,
  AccessPamRequestBypassedTemplate,
  AccessPamRequestTemplate,
  AccountDeletionConfirmationTemplate,
  AgentVaultFreeUsageLimitTemplate,
  AgentVaultFreeUsageWarningTemplate,
  AlertNotificationTemplate,
  AuditLogMigrationAlertTemplate,
  AuditReportTemplate,
  CredentialRotationFailedTemplate,
  EmailChangeExistingAccountTemplate,
  EmailChangeRequestNotificationTemplate,
  EmailMfaTemplate,
  EmailVerificationTemplate,
  ExternalImportFailedTemplate,
  ExternalImportStartedTemplate,
  ExternalImportSucceededTemplate,
  HealthAlertTemplate,
  IntegrationSyncFailedTemplate,
  LegacyPkiDeprecationTemplate,
  MfaRecoveryCodeUsedTemplate,
  NativeIntegrationDeprecationOrgAdminTemplate,
  NativeIntegrationDeprecationProjectAdminTemplate,
  NewDeviceLoginTemplate,
  OAuthPasswordResetTemplate,
  OrgAdminBreakglassAccessTemplate,
  OrgAdminProjectFolderGrantAccessTemplate,
  OrganizationAssignmentTemplate,
  OrganizationInvitationTemplate,
  PamFolderAdminAccessTemplate,
  PasswordResetTemplate,
  PasswordSetupTemplate,
  PkiApprovalRequestDecidedTemplate,
  PkiApprovalRequestNeedsReviewTemplate,
  PkiExpirationAlertTemplate,
  ProjectAccessRequestTemplate,
  ProjectInvitationTemplate,
  ScimTokenExpiryNoticeTemplate,
  ScimUserProvisionedTemplate,
  SecretApprovalRequestBypassedTemplate,
  SecretApprovalRequestNeedsReviewTemplate,
  SecretLeakIncidentTemplate,
  SecretReminderTemplate,
  SecretRequestCompletedTemplate,
  SecretScanningScanFailedTemplate,
  SecretScanningSecretsDetectedTemplate,
  ServiceTokenExpiryNoticeTemplate,
  SignupEmailVerificationTemplate,
  SignupExistingAccountTemplate,
  SubOrganizationInvitationTemplate,
  UnlockAccountTemplate
} from "./emails";
import DynamicSecretLeaseRevocationFailedTemplate from "./emails/DynamicSecretLeaseRevocationFailedTemplate";

export type TSmtpConfig = SMTPTransport.Options & Pick<SMTPTransport.MailOptions, "from">;
export type TSmtpAttachment = {
  filename: string;
  content: Buffer | string;
  contentType?: string;
};
export type TSmtpSendMail = {
  template: SmtpTemplates;
  subjectLine: string;
  recipients: string[];
  substitutions: object;
  attachments?: TSmtpAttachment[];
};
export type TSmtpService = ReturnType<typeof smtpServiceFactory>;

export enum SmtpTemplates {
  SignupEmailVerification = "signupEmailVerification",
  SignupExistingAccount = "signupExistingAccount",
  EmailVerification = "emailVerification",
  EmailChangeRequestNotification = "emailChangeRequestNotification",
  EmailChangeExistingAccount = "emailChangeExistingAccount",
  SecretReminder = "secretReminder",
  EmailMfa = "emailMfa",
  MfaRecoveryCodeUsed = "mfaRecoveryCodeUsed",
  UnlockAccount = "unlockAccount",
  AccessApprovalRequest = "accessApprovalRequest",
  AccessApprovalRequestUpdated = "accessApprovalRequestUpdated",
  AccessSecretRequestBypassed = "accessSecretRequestBypassed",
  AccessPamRequestBypassed = "accessPamRequestBypassed",
  AccessPamRequestAutoApproved = "accessPamRequestAutoApproved",
  AccessPamRequest = "accessPamRequest",
  PkiApprovalRequestNeedsReview = "pkiApprovalRequestNeedsReview",
  PkiApprovalRequestDecided = "pkiApprovalRequestDecided",
  SecretApprovalRequestNeedsReview = "secretApprovalRequestNeedsReview",
  // HistoricalSecretList = "historicalSecretLeakIncident", not used anymore?
  NewDeviceJoin = "newDevice",
  LegacyPkiDeprecation = "legacyPkiDeprecation",
  NativeIntegrationDeprecationOrgAdmin = "nativeIntegrationDeprecationOrgAdmin",
  NativeIntegrationDeprecationProjectAdmin = "nativeIntegrationDeprecationProjectAdmin",
  OrgInvite = "organizationInvitation",
  SubOrgInvite = "subOrganizationInvitation",
  OrgAssignment = "organizationAssignment",
  OAuthPasswordReset = "oAuthPasswordReset",
  ResetPassword = "passwordReset",
  SetupPassword = "passwordSetup",
  SecretLeakIncident = "secretLeakIncident",
  WorkspaceInvite = "workspaceInvitation",
  ScimUserProvisioned = "scimUserProvisioned",
  ScimTokenExpired = "scimTokenExpired",
  AgentVaultFreeUsageWarning = "agentVaultFreeUsageWarning",
  AgentVaultFreeUsageLimit = "agentVaultFreeUsageLimit",
  PkiExpirationAlert = "pkiExpirationAlert",
  IntegrationSyncFailed = "integrationSyncFailed",
  ExternalImportSuccessful = "externalImportSuccessful",
  ExternalImportFailed = "externalImportFailed",
  ExternalImportStarted = "externalImportStarted",
  SecretRequestCompleted = "secretRequestCompleted",
  ProjectAccessRequest = "projectAccess",
  OrgAdminProjectDirectAccess = "orgAdminProjectFolderGrantAccess",
  PamFolderAdminAccess = "pamFolderAdminAccess",
  OrgAdminBreakglassAccess = "orgAdminBreakglassAccess",
  ServiceTokenExpired = "serviceTokenExpired",
  SecretScanningV2ScanFailed = "secretScanningV2ScanFailed",
  SecretScanningV2SecretsDetected = "secretScanningV2SecretsDetected",
  AccountDeletionConfirmation = "accountDeletionConfirmation",
  HealthAlert = "healthAlert",
  DynamicSecretLeaseRevocationFailed = "dynamicSecretLeaseRevocationFailed",
  CredentialRotationFailed = "credentialRotationFailed",
  AuditLogMigrationAlert = "auditLogMigrationAlert",
  AuditReport = "auditReport",
  AlertNotification = "alertNotification"
}

export enum SmtpHost {
  Sendgrid = "smtp.sendgrid.net",
  Mailgun = "smtp.mailgun.org",
  SocketLabs = "smtp.socketlabs.com",
  Zohomail = "smtp.zoho.com",
  Gmail = "smtp.gmail.com",
  Office365 = "smtp.office365.com"
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const EmailTemplateMap: Record<SmtpTemplates, React.FC<any>> = {
  [SmtpTemplates.OrgInvite]: OrganizationInvitationTemplate,
  [SmtpTemplates.SubOrgInvite]: SubOrganizationInvitationTemplate,
  [SmtpTemplates.OrgAssignment]: OrganizationAssignmentTemplate,
  [SmtpTemplates.NewDeviceJoin]: NewDeviceLoginTemplate,
  [SmtpTemplates.LegacyPkiDeprecation]: LegacyPkiDeprecationTemplate,
  [SmtpTemplates.NativeIntegrationDeprecationOrgAdmin]: NativeIntegrationDeprecationOrgAdminTemplate,
  [SmtpTemplates.NativeIntegrationDeprecationProjectAdmin]: NativeIntegrationDeprecationProjectAdminTemplate,
  [SmtpTemplates.SignupEmailVerification]: SignupEmailVerificationTemplate,
  [SmtpTemplates.SignupExistingAccount]: SignupExistingAccountTemplate,
  [SmtpTemplates.EmailMfa]: EmailMfaTemplate,
  [SmtpTemplates.MfaRecoveryCodeUsed]: MfaRecoveryCodeUsedTemplate,
  [SmtpTemplates.AccessApprovalRequest]: AccessApprovalRequestTemplate,
  [SmtpTemplates.AccessApprovalRequestUpdated]: AccessApprovalRequestUpdatedTemplate,
  [SmtpTemplates.EmailVerification]: EmailVerificationTemplate,
  [SmtpTemplates.EmailChangeRequestNotification]: EmailChangeRequestNotificationTemplate,
  [SmtpTemplates.EmailChangeExistingAccount]: EmailChangeExistingAccountTemplate,
  [SmtpTemplates.ExternalImportFailed]: ExternalImportFailedTemplate,
  [SmtpTemplates.ExternalImportStarted]: ExternalImportStartedTemplate,
  [SmtpTemplates.ExternalImportSuccessful]: ExternalImportSucceededTemplate,
  [SmtpTemplates.AccessSecretRequestBypassed]: SecretApprovalRequestBypassedTemplate,
  [SmtpTemplates.AccessPamRequestBypassed]: AccessPamRequestBypassedTemplate,
  [SmtpTemplates.AccessPamRequestAutoApproved]: AccessPamRequestAutoApprovedTemplate,
  [SmtpTemplates.AccessPamRequest]: AccessPamRequestTemplate,
  [SmtpTemplates.PkiApprovalRequestNeedsReview]: PkiApprovalRequestNeedsReviewTemplate,
  [SmtpTemplates.PkiApprovalRequestDecided]: PkiApprovalRequestDecidedTemplate,
  [SmtpTemplates.IntegrationSyncFailed]: IntegrationSyncFailedTemplate,
  [SmtpTemplates.OrgAdminBreakglassAccess]: OrgAdminBreakglassAccessTemplate,
  [SmtpTemplates.SecretLeakIncident]: SecretLeakIncidentTemplate,
  [SmtpTemplates.WorkspaceInvite]: ProjectInvitationTemplate,
  [SmtpTemplates.ScimUserProvisioned]: ScimUserProvisionedTemplate,
  [SmtpTemplates.ScimTokenExpired]: ScimTokenExpiryNoticeTemplate,
  [SmtpTemplates.AgentVaultFreeUsageWarning]: AgentVaultFreeUsageWarningTemplate,
  [SmtpTemplates.AgentVaultFreeUsageLimit]: AgentVaultFreeUsageLimitTemplate,
  [SmtpTemplates.SecretRequestCompleted]: SecretRequestCompletedTemplate,
  [SmtpTemplates.UnlockAccount]: UnlockAccountTemplate,
  [SmtpTemplates.ServiceTokenExpired]: ServiceTokenExpiryNoticeTemplate,
  [SmtpTemplates.SecretReminder]: SecretReminderTemplate,
  [SmtpTemplates.OrgAdminProjectDirectAccess]: OrgAdminProjectFolderGrantAccessTemplate,
  [SmtpTemplates.PamFolderAdminAccess]: PamFolderAdminAccessTemplate,
  [SmtpTemplates.ProjectAccessRequest]: ProjectAccessRequestTemplate,
  [SmtpTemplates.SecretApprovalRequestNeedsReview]: SecretApprovalRequestNeedsReviewTemplate,
  [SmtpTemplates.OAuthPasswordReset]: OAuthPasswordResetTemplate,
  [SmtpTemplates.ResetPassword]: PasswordResetTemplate,
  [SmtpTemplates.SetupPassword]: PasswordSetupTemplate,
  [SmtpTemplates.PkiExpirationAlert]: PkiExpirationAlertTemplate,
  [SmtpTemplates.SecretScanningV2ScanFailed]: SecretScanningScanFailedTemplate,
  [SmtpTemplates.SecretScanningV2SecretsDetected]: SecretScanningSecretsDetectedTemplate,
  [SmtpTemplates.AccountDeletionConfirmation]: AccountDeletionConfirmationTemplate,
  [SmtpTemplates.HealthAlert]: HealthAlertTemplate,
  [SmtpTemplates.DynamicSecretLeaseRevocationFailed]: DynamicSecretLeaseRevocationFailedTemplate,
  [SmtpTemplates.CredentialRotationFailed]: CredentialRotationFailedTemplate,
  [SmtpTemplates.AuditLogMigrationAlert]: AuditLogMigrationAlertTemplate,
  [SmtpTemplates.AuditReport]: AuditReportTemplate,
  [SmtpTemplates.AlertNotification]: AlertNotificationTemplate
};

export const smtpServiceFactory = (cfg: TSmtpConfig) => {
  const smtp = createTransport(cfg);
  const isSmtpOn = Boolean(cfg.host);

  const sendMail = async ({ substitutions, recipients, template, subjectLine, attachments }: TSmtpSendMail) => {
    const appCfg = getConfig();

    const EmailTemplate = EmailTemplateMap[template];

    if (!EmailTemplate) {
      throw new Error(`Email template ${template} not found`);
    }

    const htmlToSend = await render(
      React.createElement(EmailTemplate, {
        ...substitutions,
        isCloud: appCfg.isCloud,
        siteUrl: appCfg.SITE_URL
      })
    );

    if (isSmtpOn) {
      await smtp.sendMail({
        from: cfg.from,
        to: recipients.join(", "),
        subject: subjectLine,
        html: htmlToSend,
        attachments
      });
    } else {
      logger.info("SMTP is not configured. Outputting it in terminal");
      logger.info({
        from: cfg.from,
        to: recipients.join(", "),
        subject: subjectLine,
        html: htmlToSend
      });
    }
  };

  const verify = async () => {
    const isConnected = smtp
      .verify()
      .then(async () => {
        logger.info("SMTP connected");
        return true;
      })
      .catch((err: Error) => {
        logger.error("SMTP error");
        logger.error(err);
        return false;
      });

    return isConnected;
  };

  // set after construction: the token source needs the db and KMS, which are built later
  const useOAuthAccessTokens = (provisionCallback: XOAuth2ProvisionCallback) => {
    smtp.set("oauth2_provision_cb", provisionCallback);
  };

  return { sendMail, verify, useOAuthAccessTokens };
};

export const throwIfSmtpError = (err: unknown, logMessage: string) => {
  logger.error(err, logMessage);
  const { isCloud } = getConfig();
  // We must always throw so the user is not left waiting for an email that never arrives.
  // On cloud, we show a generic message to avoid exposing internal misconfiguration details.
  throw new InternalServerError({
    message: isCloud
      ? "We could not send you an email. Please try again later."
      : "Failed to send email. This is likely due to a misconfigured SMTP server. Please check your SMTP settings and try again.",
    name: "SmtpError"
  });
};
