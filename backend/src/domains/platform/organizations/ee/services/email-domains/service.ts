import { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionEmailDomainActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";

import { EmailDomain, EmailDomainVerificationError, TEmailDomainRecord } from "../../models/email-domain";
import { TDnsClient, TEmailDomainStore, TEmailDomainStores } from "../dependencies";

// Shows the DNS record to publish instead of the stored verification fields.
export type TEmailDomainView = Omit<
  TEmailDomainRecord,
  "verificationMethod" | "verificationCode" | "verificationRecordName"
> & { verificationRecord: { type: "TXT"; name: string; value: string } };

export type TEmailDomainInput = { actor: TActorContext; emailDomainId: string };

export type TEmailDomainService = {
  createEmailDomain(input: { actor: TActorContext; domain: string }): Promise<TEmailDomainView>;
  verifyEmailDomain(input: TEmailDomainInput): Promise<TEmailDomainView>;
  listEmailDomains(input: { actor: TActorContext }): Promise<TEmailDomainView[]>;
  // Returns the domain as it was.
  deleteEmailDomain(input: TEmailDomainInput): Promise<TEmailDomainView>;
  // For the instance admin console, whose route checks the caller: no org permission or org plan applies, and the
  // domain is verified without DNS. Returns the stored record.
  assignEmailDomainAsInstanceAdmin(input: { orgId: string; domain: string }): Promise<TEmailDomainRecord>;
  // Deletes any org's domain, enforced SSO or not. Returns the record as it was.
  deleteEmailDomainAsInstanceAdmin(emailDomainId: string): Promise<TEmailDomainRecord>;
};

export const toEmailDomainView = (domain: EmailDomain): TEmailDomainView => {
  const { verificationMethod, verificationCode, verificationRecordName, ...record } = domain.toJSON();
  return {
    ...record,
    verificationRecord: { type: "TXT", name: verificationRecordName, value: domain.expectedRecordValue }
  };
};

const notFound = () => new EntityNotFoundError({ message: "Email domain not found." });

// Needs a plan with an SSO method: SSO is all a verified domain is for.
const hasSso = (plan: Awaited<ReturnType<TLicenseService["getPlan"]>>) =>
  plan.has(PlanFeature.SamlSso) || plan.has(PlanFeature.Ldap) || plan.has(PlanFeature.OidcSso);

export class EmailDomainService implements TEmailDomainService {
  constructor(
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly licenseService: TLicenseService,
    private readonly emailDomainStore: TEmailDomainStore,
    private readonly transactionRunner: TTransactionRunner<TEmailDomainStores>,
    private readonly dnsClient: TDnsClient
  ) {}

  async createEmailDomain({ actor, domain }: { actor: TActorContext; domain: string }): Promise<TEmailDomainView> {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionEmailDomainActions.Create, subject: OrgPermissionSubjects.EmailDomains });

    if (!hasSso(await this.licenseService.getPlan(actor.org.id))) {
      throw new RuleViolationError({
        message: "Failed to add email domain due to plan restriction. Upgrade plan to use email domain verification."
      });
    }

    const emailDomain = EmailDomain.create({ orgId: actor.org.id, domain });
    const created = await this.transactionRunner.run(async ({ stores }) => {
      await stores.emailDomainLocks.domainClaim();
      EmailDomain.assertClaimable(actor.org.id, await stores.emailDomainStore.listByDomain(emailDomain.domain));
      return stores.emailDomainStore.insert(emailDomain);
    });
    return toEmailDomainView(created);
  }

  async verifyEmailDomain({ actor, emailDomainId }: TEmailDomainInput): Promise<TEmailDomainView> {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({
      action: OrgPermissionEmailDomainActions.VerifyDomain,
      subject: OrgPermissionSubjects.EmailDomains
    });

    if (!hasSso(await this.licenseService.getPlan(actor.org.id))) {
      throw new RuleViolationError({
        name: EmailDomainVerificationError.PlanRestricted,
        message: "Failed to verify email domain due to plan restriction. Upgrade plan to use email domain verification."
      });
    }

    const emailDomain = await this.emailDomainStore.findInOrg({ id: emailDomainId, orgId: actor.org.id });
    if (!emailDomain) throw notFound();

    if (!emailDomain.startVerification()) {
      await this.emailDomainStore.save(emailDomain);
      throw EmailDomain.verificationExpired();
    }

    const txtRecords = await this.dnsClient.lookupTxt(emailDomain.verificationRecordName);
    if (!txtRecords) {
      throw new RuleViolationError({
        name: EmailDomainVerificationError.DnsLookupFailed,
        message:
          "Failed to resolve DNS records for the domain. Please verify the DNS TXT record exists and try again. DNS changes may take time to propagate."
      });
    }
    emailDomain.confirm(txtRecords);

    const verified = await this.transactionRunner.run(async ({ stores }) => {
      await stores.emailDomainLocks.domainClaim();
      const existing = await stores.emailDomainStore.listByDomain(emailDomain.domain);
      if (existing.some((other) => other.isVerified)) {
        throw new RuleViolationError({
          name: EmailDomainVerificationError.AlreadyVerified,
          message: "This domain is already verified by an organization."
        });
      }
      return stores.emailDomainStore.save(emailDomain);
    });
    return toEmailDomainView(verified);
  }

  async listEmailDomains({ actor }: { actor: TActorContext }): Promise<TEmailDomainView[]> {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionEmailDomainActions.Read, subject: OrgPermissionSubjects.EmailDomains });

    const domains = await this.emailDomainStore.listByOrg(actor.org.id);
    return domains.map(toEmailDomainView);
  }

  async deleteEmailDomain({ actor, emailDomainId }: TEmailDomainInput): Promise<TEmailDomainView> {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionEmailDomainActions.Delete, subject: OrgPermissionSubjects.EmailDomains });

    const emailDomain = await this.emailDomainStore.findInOrg({ id: emailDomainId, orgId: actor.org.id });
    if (!emailDomain) throw notFound();

    // With SSO enforced, members sign in only with an email on a verified domain, so keep the last one. Counted under
    // the lock, or two deletes of an org's last two verified domains would both pass.
    await this.transactionRunner.run(async ({ stores }) => {
      if (emailDomain.isVerified) {
        await stores.emailDomainLocks.domainClaim();
        if (
          (await stores.emailDomainStore.isOrgAuthEnforced(actor.org.id)) &&
          (await stores.emailDomainStore.countVerifiedInOrg(actor.org.id)) <= 1
        ) {
          throw new RuleViolationError({
            message: `Email domain '${emailDomain.domain}' is the organization's only verified domain and SSO enforcement is on. Turn off SSO enforcement before deleting it.`
          });
        }
      }
      await stores.emailDomainStore.deleteById(emailDomain.id);
    });
    return toEmailDomainView(emailDomain);
  }

  async assignEmailDomainAsInstanceAdmin({
    orgId,
    domain
  }: {
    orgId: string;
    domain: string;
  }): Promise<TEmailDomainRecord> {
    const emailDomain = EmailDomain.createVerifiedByAdmin({ orgId, domain });
    const created = await this.transactionRunner.run(async ({ stores }) => {
      await stores.emailDomainLocks.domainClaim();
      EmailDomain.assertUnverified(await stores.emailDomainStore.listByDomain(emailDomain.domain));
      return stores.emailDomainStore.insert(emailDomain);
    });
    return created.toJSON();
  }

  async deleteEmailDomainAsInstanceAdmin(emailDomainId: string): Promise<TEmailDomainRecord> {
    const emailDomain = await this.emailDomainStore.findById(emailDomainId);
    if (!emailDomain) {
      throw new EntityNotFoundError({ message: `Email domain with ID '${emailDomainId}' not found` });
    }
    await this.emailDomainStore.deleteById(emailDomain.id);
    return emailDomain.toJSON();
  }
}
