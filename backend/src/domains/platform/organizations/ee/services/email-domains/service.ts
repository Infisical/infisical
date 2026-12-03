import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionEmailDomainActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";

import { EmailDomain, EmailDomainVerificationError, TEmailDomainRecord } from "../../models/email-domain";
import { TDnsClient, TEmailDomainStore, TEmailDomainStores } from "../dependencies";

// What an org admin sees of a domain: the record to publish in DNS instead of the stored verification fields.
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
  // Why the user's own address is managed elsewhere, or null when the user owns it. SCIM provisions the address from
  // the directory. SSO enforcement makes the identity provider authoritative for it, but only on a domain the
  // enforcing org has verified: someone whose mailbox sits outside every such domain still owns it.
  findManagedEmailReason(input: { userId: string; username: string }): Promise<string | null>;
  // Whether the org has verified the address's domain, which is what lets it manage the address through SSO.
  isEmailDomainOwnedBy(input: { email: string; orgId: string }): Promise<boolean>;
  hasVerifiedDomain(orgId: string): Promise<boolean>;
  // Whether the org that verified the domain enforces SSO, so an address on it signs in only through that org's
  // identity provider.
  isDomainSsoEnforced(domain: string): Promise<boolean>;
  // The org that verified the domain, or null when no org has.
  findVerifiedDomainOrgId(domain: string): Promise<string | null>;
};

export const toEmailDomainView = (domain: EmailDomain): TEmailDomainView => {
  const { verificationMethod, verificationCode, verificationRecordName, ...record } = domain.toJSON();
  return {
    ...record,
    verificationRecord: { type: "TXT", name: verificationRecordName, value: domain.expectedRecordValue }
  };
};

const SCIM_MANAGED_REASON = "Email changes are disabled because SCIM is enabled for one or more of your organizations";

const SSO_MANAGED_REASON =
  "Email changes are disabled because your address is on a domain belonging to an organization that enforces SSO. Your email address is managed by your identity provider.";

const notFound = () => new EntityNotFoundError({ message: "Email domain not found." });

// Email domains are open only to plans with an SSO method, the only thing a verified domain is for.
const hasSso = (plan: Awaited<ReturnType<TLicenseService["getPlan"]>>) =>
  plan.has(PlanFeature.SamlSso) || plan.has(PlanFeature.Ldap) || plan.has(PlanFeature.OidcSso);

export class EmailDomainService implements TEmailDomainService {
  constructor(
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly licenseService: TLicenseService,
    private readonly emailDomainStore: TEmailDomainStore,
    private readonly transactionRunner: TTransactionRunner<TEmailDomainStores>,
    private readonly dnsClient: TDnsClient,
    private readonly membershipService: TMembershipService
  ) {}

  // From the primary: an admin adds an SSO config right after verifying the domain.
  async hasVerifiedDomain(orgId: string): Promise<boolean> {
    return (await this.emailDomainStore.countVerifiedInOrg(orgId, { readFrom: ReadFrom.Primary })) > 0;
  }

  async findManagedEmailReason({ userId, username }: { userId: string; username: string }): Promise<string | null> {
    const memberships = await this.membershipService.listUserOrgMemberships(userId);
    if (!memberships.length) return null;

    const orgs = await this.emailDomainStore.listOrgManagementFlags(memberships.map(({ orgId }) => orgId));
    if (orgs.some((org) => org.scimEnabled)) return SCIM_MANAGED_REASON;

    const enforcedOrgIds = orgs.filter((org) => org.authEnforced).map((org) => org.id);
    if (!enforcedOrgIds.length) return null;

    const domain = username.split("@")[1]?.toLowerCase().trim();
    if (!domain) return null;

    return (await this.emailDomainStore.isDomainVerifiedByAny({ domain, orgIds: enforcedOrgIds }))
      ? SSO_MANAGED_REASON
      : null;
  }

  async isEmailDomainOwnedBy({ email, orgId }: { email: string; orgId: string }): Promise<boolean> {
    const domain = email.split("@")[1]?.toLowerCase().trim();
    if (!domain) return false;
    return this.emailDomainStore.isDomainVerifiedByAny({ domain, orgIds: [orgId] });
  }

  async isDomainSsoEnforced(domain: string): Promise<boolean> {
    const verified = (await this.emailDomainStore.listByDomain(domain.toLowerCase().trim())).find(
      (emailDomain) => emailDomain.isVerified
    );
    return verified ? this.emailDomainStore.isOrgAuthEnforced(verified.orgId) : false;
  }

  async findVerifiedDomainOrgId(domain: string): Promise<string | null> {
    const verified = (await this.emailDomainStore.listByDomain(domain.toLowerCase().trim())).find(
      (emailDomain) => emailDomain.isVerified
    );
    return verified?.orgId ?? null;
  }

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

    // With SSO enforced, members can only sign in with an email on a verified domain.
    if (
      emailDomain.isVerified &&
      (await this.emailDomainStore.isOrgAuthEnforced(actor.org.id)) &&
      (await this.emailDomainStore.countVerifiedInOrg(actor.org.id)) <= 1
    ) {
      throw new RuleViolationError({
        message: `Email domain '${emailDomain.domain}' is the organization's only verified domain and SSO enforcement is on. Turn off SSO enforcement before deleting it.`
      });
    }

    await this.emailDomainStore.deleteById(emailDomain.id);
    return toEmailDomainView(emailDomain);
  }
}
