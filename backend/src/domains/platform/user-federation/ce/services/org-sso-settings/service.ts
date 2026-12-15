import { OrganizationActionScope } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError, StateConflictError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionActions,
  OrgPermissionSsoActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { SsoMfaTrust } from "@app/domains/platform/user-accounts/ce/module";
import { SsoProvider } from "@app/lib/types";

import { OrgSsoSettings } from "../../models/org-sso-settings";
import { TOrgSsoSettingsStore, TSmtpHealth, TSsoMethodDirectory, TUserFederationStores } from "../dependencies";
import { OrgSsoSettingsTransaction, TOrgSsoSettingsTransaction } from "./org-sso-settings-transaction";

export type TOrgSsoSettingsView = {
  orgId: string;
  authEnforced: boolean;
  googleSsoAuthEnforced: boolean;
  bypassOrgAuthEnabled: boolean;
  ssoMfaTrust: SsoMfaTrust;
  trustSsoEmails: boolean;
};

export type TSignInSettingsChange = {
  authEnforced?: boolean;
  googleSsoAuthEnforced?: boolean;
  bypassOrgAuthEnabled?: boolean;
  ssoMfaTrust?: SsoMfaTrust;
  trustSsoEmails?: boolean;
};

export type { TOrgSsoSettingsTransaction };

export type TOrgSsoSettingsService = {
  getSettings(actor: TActorContext): Promise<TOrgSsoSettingsView>;
  // No permission check: for domains deciding how an org's members sign in. Null when the org doesn't exist.
  findSettings(orgId: string): Promise<OrgSsoSettings | null>;
  updateSignInSettings(input: { actor: TActorContext; change: TSignInSettingsChange }): Promise<TOrgSsoSettingsView>;
  // The checks for turning SCIM on or off through the legacy org update, which still writes the column itself.
  authorizeScimToggle(input: { actor: TActorContext; orgId: string; enabled: boolean }): Promise<void>;
  // Enforcing Google SSO needs a Google sign-in first, so User Accounts records each org selected through one.
  recordGoogleSsoLogin(rootOrgId: string): Promise<void>;
  within(tx: TTransaction): TOrgSsoSettingsTransaction;
};

const orgNotFound = (orgId: string) =>
  new EntityNotFoundError({ message: `Organization with ID '${orgId}' not found` });

const EMAIL_TRUST_UNAVAILABLE_ON_CLOUD =
  "Skip email verification isn't available on Infisical Cloud. Enforce SSO for your verified email domains instead, which also skips email verification.";

const SSO_SETTINGS_CHANGED =
  "The organization's SSO settings changed while yours were being saved. Reload the page and try again.";

const SMTP_REQUIRED_TO_STOP_TRUSTING_EMAILS =
  "Cannot turn off Skip email verification while the instance can't send email: new members signing in through OIDC would be sent a verification code. Fix the instance's SMTP settings and try again.";

export class OrgSsoSettingsService implements TOrgSsoSettingsService {
  constructor(
    private readonly orgSsoSettingsStore: TOrgSsoSettingsStore,
    private readonly transactionRunner: TTransactionRunner<TUserFederationStores>,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly licenseService: TLicenseService,
    private readonly ssoMethodDirectory: TSsoMethodDirectory,
    private readonly smtpHealth: TSmtpHealth,
    private readonly config: { isCloud: boolean }
  ) {}

  async getSettings(actor: TActorContext): Promise<TOrgSsoSettingsView> {
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      orgId: actor.org.id,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action: OrgPermissionSsoActions.Read, subject: OrgPermissionSubjects.Sso });

    const settings = await this.orgSsoSettingsStore.findByOrgId(actor.org.id);
    if (!settings) throw orgNotFound(actor.org.id);
    return this.toView(settings);
  }

  findSettings(orgId: string): Promise<OrgSsoSettings | null> {
    return this.orgSsoSettingsStore.findByOrgId(orgId);
  }

  async updateSignInSettings({
    actor,
    change
  }: {
    actor: TActorContext;
    change: TSignInSettingsChange;
  }): Promise<TOrgSsoSettingsView> {
    const orgId = actor.org.id;
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      orgId,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action: OrgPermissionSsoActions.Edit, subject: OrgPermissionSubjects.Sso });

    const turnsTrustOff = change.trustSsoEmails === false;
    const guardReads = turnsTrustOff ? { readFrom: ReadFrom.Primary } : undefined;
    const current = await this.orgSsoSettingsStore.findByOrgId(orgId, guardReads);
    if (!current) throw orgNotFound(orgId);
    if (change.trustSsoEmails && !this.emailTrustAllowed) {
      throw new RuleViolationError({ message: EMAIL_TRUST_UNAVAILABLE_ON_CLOUD });
    }

    // Plan checks apply only to turning a setting on, so a downgraded org can still turn its settings off.
    const plan = await this.licenseService.getPlan(orgId);
    if (
      change.ssoMfaTrust !== undefined &&
      change.ssoMfaTrust !== SsoMfaTrust.None &&
      !plan.has(PlanFeature.EnforceMfa)
    ) {
      throw new RuleViolationError({
        message:
          "Failed to update MFA for SSO logins due to plan restriction. Upgrade plan to trust identity provider MFA."
      });
    }
    if (
      change.authEnforced &&
      !plan.has(PlanFeature.SamlSso) &&
      !plan.has(PlanFeature.OidcSso) &&
      !plan.has(PlanFeature.Ldap)
    ) {
      throw new RuleViolationError({
        message: "Failed to enforce SSO due to plan restriction. Upgrade plan to enforce SSO."
      });
    }
    if (change.googleSsoAuthEnforced && !plan.has(PlanFeature.EnforceGoogleSso)) {
      throw new RuleViolationError({
        message: "Failed to enforce Google SSO due to plan restriction. Upgrade plan to enforce Google SSO."
      });
    }

    const stopsTrustingEmails = turnsTrustOff && current.trustsSsoEmails(this.emailTrustAllowed);
    const activeMethods =
      change.authEnforced || change.googleSsoAuthEnforced || stopsTrustingEmails
        ? await this.ssoMethodDirectory.listActiveMethods(orgId, guardReads)
        : [];
    if (
      stopsTrustingEmails &&
      activeMethods.some(({ method }) => method === SsoProvider.Oidc) &&
      !(await this.smtpHealth.verify())
    ) {
      throw new RuleViolationError({ message: SMTP_REQUIRED_TO_STOP_TRUSTING_EMAILS });
    }

    // The row lock keeps a concurrent change to the same settings from landing between the check and the save.
    const saved = await this.transactionRunner.run(async ({ stores }) => {
      const settings = await stores.orgSsoSettingsStore.findByOrgIdForUpdate(orgId);
      if (!settings) throw orgNotFound(orgId);
      // Trust was turned on after the check above read it as off, so the SMTP check never ran for this change.
      if (turnsTrustOff && !stopsTrustingEmails && settings.trustsSsoEmails(this.emailTrustAllowed)) {
        throw new StateConflictError({ message: SSO_SETTINGS_CHANGED });
      }
      settings.changeSignInSettings(change, activeMethods);
      return stores.orgSsoSettingsStore.saveSignInSettings(settings);
    });
    if (!saved) throw orgNotFound(orgId);
    return this.toView(saved);
  }

  async authorizeScimToggle({
    actor,
    orgId,
    enabled
  }: {
    actor: TActorContext;
    orgId: string;
    enabled: boolean;
  }): Promise<void> {
    (await this.licenseService.getPlan(orgId)).assert(
      PlanFeature.Scim,
      "Failed to enable/disable SCIM provisioning due to plan restriction. Upgrade plan to enable/disable SCIM provisioning."
    );
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      orgId,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action: OrgPermissionActions.Edit, subject: OrgPermissionSubjects.Scim });

    const settings = await this.orgSsoSettingsStore.findByOrgId(orgId);
    if (!settings) throw orgNotFound(orgId);
    settings.changeScim(enabled, enabled ? await this.ssoMethodDirectory.listActiveMethods(orgId) : []);
  }

  // From the primary: an org selected right after it was created may not have reached the replica.
  async recordGoogleSsoLogin(rootOrgId: string): Promise<void> {
    const settings = await this.orgSsoSettingsStore.findByOrgId(rootOrgId, { readFrom: ReadFrom.Primary });
    if (!settings) return;
    settings.recordGoogleSsoUse();
    await this.orgSsoSettingsStore.saveGoogleSsoLastUsed(settings);
  }

  within(tx: TTransaction): TOrgSsoSettingsTransaction {
    return new OrgSsoSettingsTransaction(this.transactionRunner.within(tx));
  }

  private get emailTrustAllowed(): boolean {
    return !this.config.isCloud;
  }

  private toView(settings: OrgSsoSettings): TOrgSsoSettingsView {
    return {
      orgId: settings.orgId,
      authEnforced: settings.isSsoEnforced,
      googleSsoAuthEnforced: settings.isGoogleSsoEnforced,
      bypassOrgAuthEnabled: settings.allowsAdminBypass,
      ssoMfaTrust: settings.ssoMfaTrust,
      trustSsoEmails: settings.trustsSsoEmails(this.emailTrustAllowed)
    };
  }
}
