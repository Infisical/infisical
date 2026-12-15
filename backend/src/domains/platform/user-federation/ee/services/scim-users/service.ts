import { AccessScope, OrgMembershipStatus } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import {
  EntityNotFoundError,
  PermissionDeniedError,
  RuleViolationError,
  StateConflictError
} from "@app/domains/lib/errors";
import { SmtpTemplates, TDomainMailer } from "@app/domains/lib/mail";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { TOrganizationsService, TOrgUserMembershipService } from "@app/domains/platform/organizations/ce/module";
import { EmailAddress, TFederatedAccountService, UserAliasType } from "@app/domains/platform/user-accounts/ce/module";
import { SsoProvider } from "@app/lib/types";
import { validateEmail } from "@app/lib/validator/validate-email";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import { TOrgSsoSettingsStore, TSsoMethodDirectory } from "../../../ce/services/dependencies";
import { resolveAndAdmitExternalAccount } from "../../../ce/services/helpers/account-admission";
import { ScimEventType } from "../../models/scim-event";
import { TScimDirectoryStore, TScimMember, TVerifiedEmailDomains } from "../dependencies";
import { scimDetails, scimDisabled, scimOrgNotFound } from "../helpers/scim-errors";
import {
  assertParsableScimFilter,
  buildScimList,
  buildScimUser,
  TScimList,
  TScimUser
} from "../helpers/scim-resources";
import { TScimService } from "../scim/service";

export type TScimCreateUserInput = {
  orgId: string;
  // The identity provider's id for the person, sent as userName.
  externalId: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  active: boolean;
};

// The account a SCIM create made, for sign-up analytics; null when the person already had one.
export type TScimSignUp = { username: string; email: string };

export type TScimUserService = {
  // startIndex is 1-based; 0 reads from the start.
  listUsers(input: {
    orgId: string;
    startIndex: number;
    limit: number;
    filter?: string;
  }): Promise<TScimList<TScimUser>>;
  getUser(input: { orgId: string; orgMembershipId: string }): Promise<TScimUser>;
  // Provisions the person's account and alias through User Accounts and invites them to the org. Someone already
  // provisioned keeps the membership they have.
  createUser(input: TScimCreateUserInput): Promise<{ user: TScimUser; signUp: TScimSignUp | null }>;
};

export type TScimUserConfig = { siteUrl?: string };

// The SSO type an org's SCIM aliases are kept under: OIDC when that is the org's active method, else SAML.
const aliasTypeOf = (authMethod?: SsoProvider) =>
  authMethod === SsoProvider.Oidc ? UserAliasType.OIDC : UserAliasType.SAML;

const DOMAIN_NOT_OWNED =
  "The email you attempted to login in with is not a part of the accepted domains of the selected organization. Please consult with your organization admin for further assistance.";

const scimUserNotFound = () => new EntityNotFoundError({ message: "User not found", details: scimDetails() });

const toScimUser = (member: TScimMember) =>
  buildScimUser({
    orgMembershipId: member.membershipId,
    username: member.externalId ?? member.username,
    email: member.email ?? "",
    firstName: member.firstName,
    lastName: member.lastName,
    active: member.isActive,
    createdAt: member.createdAt,
    updatedAt: member.updatedAt
  });

// The SCIM users an org's identity provider reads and provisions: the org's user memberships, named by the alias the
// provider knows each person by.
export class ScimUserService implements TScimUserService {
  constructor(
    private readonly scimDirectoryStore: TScimDirectoryStore,
    private readonly scimService: TScimService,
    private readonly organizationsService: TOrganizationsService,
    private readonly orgSsoSettingsStore: Pick<TOrgSsoSettingsStore, "findByOrgId">,
    private readonly ssoMethodDirectory: Pick<TSsoMethodDirectory, "findOrgAuthMethods">,
    private readonly federatedAccountService: TFederatedAccountService,
    private readonly orgUserMembershipService: TOrgUserMembershipService,
    private readonly membershipService: TMembershipService,
    private readonly verifiedEmailDomains: Pick<TVerifiedEmailDomains, "isEmailDomainOwnedBy">,
    private readonly usageMeteringService: TUsageMeteringService,
    private readonly mailer: Pick<TDomainMailer, "sendMail">,
    private readonly config: TScimUserConfig
  ) {}

  async listUsers({
    orgId,
    startIndex,
    limit,
    filter
  }: {
    orgId: string;
    startIndex: number;
    limit: number;
    filter?: string;
  }): Promise<TScimList<TScimUser>> {
    const { authMethod } = await this.findScimOrg(orgId);
    assertParsableScimFilter(filter);

    const query = { orgId, aliasType: aliasTypeOf(authMethod), filter };
    const [members, totalResults] = await Promise.all([
      this.scimDirectoryStore.listMembers(
        { ...query, offset: startIndex ? startIndex - 1 : undefined, limit: limit || undefined },
        { readFrom: ReadFrom.Replica }
      ),
      this.scimDirectoryStore.countMembers(query, { readFrom: ReadFrom.Replica })
    ]);
    // The list shows a missing name part as empty, where a single read has always shown "null".
    const resources = members.map((member) =>
      toScimUser({ ...member, firstName: member.firstName ?? "", lastName: member.lastName ?? "" })
    );

    await this.scimService.recordEvent({
      orgId,
      eventType: ScimEventType.LIST_USERS,
      event: { numberOfUsers: resources.length, filter: filter?.slice(0, 500) }
    });
    return buildScimList({ resources, startIndex, totalResults });
  }

  async getUser({ orgId, orgMembershipId }: { orgId: string; orgMembershipId: string }): Promise<TScimUser> {
    const { authMethod } = await this.findScimOrg(orgId);
    const member = isUuidV4(orgMembershipId)
      ? await this.scimDirectoryStore.findMember(
          { orgId, aliasType: aliasTypeOf(authMethod), membershipId: orgMembershipId },
          { readFrom: ReadFrom.Replica }
        )
      : null;
    if (!member) throw scimUserNotFound();

    const user = toScimUser(member);
    await this.scimService.recordEvent({
      orgId,
      eventType: ScimEventType.GET_USER,
      event: {
        username: user.userName,
        email: member.email ?? "",
        firstName: member.firstName,
        lastName: member.lastName,
        active: member.isActive
      }
    });
    return user;
  }

  async createUser({
    orgId,
    externalId,
    email,
    firstName,
    lastName,
    active
  }: TScimCreateUserInput): Promise<{ user: TScimUser; signUp: TScimSignUp | null }> {
    if (!email) {
      throw new RuleViolationError({ message: "Invalid request. Missing email.", details: scimDetails() });
    }
    const sanitizedEmail = EmailAddress.normalize(email);
    try {
      validateEmail(sanitizedEmail);
    } catch (error) {
      throw new RuleViolationError({ message: (error as Error).message, cause: error });
    }

    const { org, authMethod } = await this.findScimOrg(orgId);
    if (authMethod !== SsoProvider.Saml && authMethod !== SsoProvider.Oidc) {
      throw new RuleViolationError({ message: "Neither SAML or OIDC SSO is configured", details: scimDetails() });
    }

    const ref = { aliasType: aliasTypeOf(authMethod), externalId, orgId };
    const alias = await this.federatedAccountService.findAlias(ref);
    await this.assertEmailDomainOwned(email, orgId);

    const {
      user: account,
      isNewUser,
      isNewMembership
    } = await resolveAndAdmitExternalAccount(
      {
        federatedAccountService: this.federatedAccountService,
        orgUserMembershipService: this.orgUserMembershipService
      },
      {
        ref,
        expectedAliasId: alias?.id ?? null,
        email: sanitizedEmail,
        firstName,
        lastName,
        mailboxTrust: false,
        newUser: { authMethods: [] },
        newAlias: { orgId },
        fillMissingName: false,
        skipWritesWhenStale: false
      },
      {
        orgId,
        status: OrgMembershipStatus.Invited,
        refuseInactive: false,
        seatCheck: null,
        inviteEmail: sanitizedEmail,
        isActive: active
      }
    );
    // The primary: the membership was written moments ago.
    const membership = await this.membershipService.getMember(
      { scope: AccessScope.Organization, orgId },
      Actor.user(account.id),
      { readFrom: ReadFrom.Primary }
    );
    if (!membership) {
      throw new StateConflictError({
        message: "The user's organization membership was removed while it was being provisioned. Please try again."
      });
    }

    await this.scimService.recordEvent({
      orgId,
      eventType: ScimEventType.CREATE_USER,
      event: {
        username: externalId,
        email: account.email ?? "",
        firstName: account.firstName,
        lastName: account.lastName,
        active: membership.isActive
      }
    });
    await this.usageMeteringService.syncSeats(org.id);

    if (isNewMembership && membership.isActive) {
      await this.mailer.sendMail({
        template: SmtpTemplates.ScimUserProvisioned,
        subjectLine: "Infisical organization invitation",
        recipients: [email],
        substitutions: {
          organizationName: org.name,
          callback_url: `${this.config.siteUrl}/api/v1/sso/redirect/organizations/${org.slug}`
        }
      });
    }

    return {
      user: buildScimUser({
        orgMembershipId: membership.id,
        username: externalId,
        firstName: account.firstName,
        lastName: account.lastName,
        email: account.email ?? "",
        active: membership.isActive,
        createdAt: membership.createdAt,
        updatedAt: membership.updatedAt
      }),
      signUp: isNewUser ? { username: account.username, email: account.email ?? "" } : null
    };
  }

  // SCIM provisions only root orgs.
  private async findScimOrg(orgId: string) {
    const [org, ssoSettings, authMethods] = await Promise.all([
      this.organizationsService.findRootOrganization(orgId),
      this.orgSsoSettingsStore.findByOrgId(orgId),
      this.ssoMethodDirectory.findOrgAuthMethods([orgId])
    ]);
    if (!org || !ssoSettings) throw scimOrgNotFound("Organization not found");
    if (!ssoSettings.isScimEnabled) throw scimDisabled();
    return { org, authMethod: authMethods.get(orgId) };
  }

  private async assertEmailDomainOwned(email: string, orgId: string) {
    if (!email.split("@")[1]) {
      throw new PermissionDeniedError({ message: "Invalid email address", details: scimDetails() });
    }
    if (!(await this.verifiedEmailDomains.isEmailDomainOwnedBy({ email, orgId }))) {
      throw new PermissionDeniedError({ message: DOMAIN_NOT_OWNED, details: scimDetails() });
    }
  }
}
