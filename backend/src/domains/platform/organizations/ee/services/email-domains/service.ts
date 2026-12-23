import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { Plan, ResourceLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionEmailDomainActions,
  OrgPermissionSubjects,
  TOrganizationsService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";

import { EmailDomain, EmailDomainVerificationError, TEmailDomainRecord } from "../../models/email-domain";
import { TDnsClient, TEmailDomainPageQuery, TEmailDomainStore, TEmailDomainStores } from "../dependencies";

// Shows the DNS record to publish instead of the stored verification fields.
export type TEmailDomainView = Omit<
  TEmailDomainRecord,
  "verificationMethod" | "verificationCode" | "verificationRecordName"
> & { verificationRecord: { type: "TXT"; name: string; value: string } };

export type TAdminEmailDomainPage = {
  emailDomains: (TEmailDomainRecord & { orgName: string | null })[];
  total: number;
};

export type TEmailDomainInput = { actor: TActorContext; emailDomainId: string };

export type TEmailDomainService = {
  createEmailDomain(input: { actor: TActorContext; domain: string }): Promise<TEmailDomainView>;
  verifyEmailDomain(input: TEmailDomainInput): Promise<TEmailDomainView>;
  listEmailDomains(input: { actor: TActorContext }): Promise<TEmailDomainView[]>;
  // Returns the domain as it was.
  deleteEmailDomain(input: TEmailDomainInput): Promise<TEmailDomainView>;
  // For the admin console, whose route checks the caller. No org permission or org plan applies.
  listEmailDomainsAsInstanceAdmin(query: TEmailDomainPageQuery): Promise<TAdminEmailDomainPage>;
  // Gives a root org the domain, verified without DNS. Self-hosted needs an SSO method on the instance's plan. Returns
  // the stored record.
  assignEmailDomainAsInstanceAdmin(input: { orgId: string; domain: string }): Promise<TEmailDomainRecord>;
  // Deletes any org's domain, enforced SSO or not. Returns the record as it was.
  deleteEmailDomainAsInstanceAdmin(emailDomainId: string): Promise<TEmailDomainRecord>;
  // Why the user's own address is managed elsewhere, or null when the user owns it. SCIM provisions the address from
  // the directory. SSO enforcement makes the identity provider authoritative for it, but only on a domain the
  // enforcing org has verified: someone whose mailbox sits outside every such domain still owns it.
  findManagedEmailReason(input: { userId: string; username: string }): Promise<string | null>;
  // Whether the org has verified the address's domain, which is what lets it manage the address through SSO.
  isEmailDomainOwnedBy(input: { email: string; orgId: string }): Promise<boolean>;
  hasVerifiedDomain(orgId: string): Promise<boolean>;
  // The org's verified domains, lowercased. No permission check: the caller decides who may see them.
  listVerifiedDomains(orgId: string, options?: TReadOptions): Promise<string[]>;
  // Whether the org that verified the domain enforces SSO, so an address on it signs in only through that org's
  // identity provider.
  isDomainSsoEnforced(domain: string): Promise<boolean>;
  // The org that verified the domain, or null when no org has.
  findVerifiedDomainOrgId(domain: string): Promise<string | null>;
};

const toEmailDomainView = (domain: EmailDomain): TEmailDomainView => {
  const { verificationMethod, verificationCode, verificationRecordName, ...record } = domain.toJSON();
  return {
    ...record,
    verificationRecord: { type: "TXT", name: verificationRecordName, value: domain.expectedRecordValue }
  };
};

const SCIM_MANAGED_REASON = "Email changes are disabled because SCIM is enabled for one or more of your organizations";

const SSO_MANAGED_REASON =
  "Email changes are disabled because your address is on a domain belonging to an organization that enforces SSO. Your email address is managed by your identity provider.";

const assertCanAddDomain = (plan: Plan) => {
  if (!plan.hasSso()) {
    throw new RuleViolationError({
      message: "Failed to add email domain due to plan restriction. Upgrade plan to use email domain verification."
    });
  }
};

const notFound = () => new EntityNotFoundError({ message: "Email domain not found." });

export class EmailDomainService implements TEmailDomainService {
  constructor(
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly licenseService: TLicenseService,
    private readonly emailDomainStore: TEmailDomainStore,
    private readonly transactionRunner: TTransactionRunner<TEmailDomainStores>,
    private readonly dnsClient: TDnsClient,
    private readonly membershipService: TMembershipService,
    private readonly organizationsService: Pick<TOrganizationsService, "findRootOrganization">,
    private readonly isCloud: boolean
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

    const domain = EmailDomain.normalize(username.split("@")[1] ?? "");
    if (!domain) return null;

    return (await this.emailDomainStore.isDomainVerifiedByAny({ domain, orgIds: enforcedOrgIds }))
      ? SSO_MANAGED_REASON
      : null;
  }

  async isEmailDomainOwnedBy({ email, orgId }: { email: string; orgId: string }): Promise<boolean> {
    const domain = EmailDomain.normalize(email.split("@")[1] ?? "");
    if (!domain) return false;
    return this.emailDomainStore.isDomainVerifiedByAny({ domain, orgIds: [orgId] });
  }

  async listVerifiedDomains(orgId: string, options?: TReadOptions): Promise<string[]> {
    return (await this.emailDomainStore.listByOrg(orgId, options))
      .filter((emailDomain) => emailDomain.isVerified)
      .map((emailDomain) => emailDomain.domain.toLowerCase());
  }

  async isDomainSsoEnforced(domain: string): Promise<boolean> {
    const orgId = await this.findVerifiedDomainOrgId(domain);
    return orgId ? this.emailDomainStore.isOrgAuthEnforced(orgId) : false;
  }

  async findVerifiedDomainOrgId(domain: string): Promise<string | null> {
    const verified = (await this.emailDomainStore.listByDomain(EmailDomain.normalize(domain))).find(
      (emailDomain) => emailDomain.isVerified
    );
    return verified?.orgId ?? null;
  }

  async createEmailDomain({ actor, domain }: { actor: TActorContext; domain: string }): Promise<TEmailDomainView> {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionEmailDomainActions.Create, subject: OrgPermissionSubjects.EmailDomains });

    assertCanAddDomain(await this.licenseService.getPlan(actor.org.id));

    const limits = await this.licenseService.getResourceLimits(actor.org.id);
    const emailDomain = EmailDomain.create({ orgId: actor.org.id, domain });
    const created = await this.transactionRunner.run(async ({ stores }) => {
      await stores.emailDomainLocks.domainClaim();
      if (limits.max(ResourceLimit.EmailDomainsPerOrg) !== null) {
        limits.assertWithin({
          limit: ResourceLimit.EmailDomainsPerOrg,
          used: await stores.emailDomainStore.countInOrgTree(actor.org.rootOrgId),
          describe: (max) =>
            `Your organization and its sub-organizations already have the maximum of ${max} email domains. Delete email domains you no longer use before adding another.`
        });
      }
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

    if (!(await this.licenseService.getPlan(actor.org.id)).hasSso()) {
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

  async listEmailDomainsAsInstanceAdmin(query: TEmailDomainPageQuery): Promise<TAdminEmailDomainPage> {
    const { emailDomains, total } = await this.emailDomainStore.pageWithOrgNames(query);
    return {
      emailDomains: emailDomains.map(({ emailDomain, orgName }) => ({ ...emailDomain.toJSON(), orgName })),
      total
    };
  }

  async assignEmailDomainAsInstanceAdmin({
    orgId,
    domain
  }: {
    orgId: string;
    domain: string;
  }): Promise<TEmailDomainRecord> {
    const org = await this.organizationsService.findRootOrganization(orgId);
    if (!org) throw new EntityNotFoundError({ message: `Organization with ID '${orgId}' not found` });

    if (!this.isCloud) assertCanAddDomain(this.licenseService.getInstanceEntitlements().plan());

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
