import RE2 from "re2";

import { OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TGroupManagementService, TGroupService } from "@app/domains/platform/access-control/ce/module";
import { LoginMethod, TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { PlanFeature, TLicenseService, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { TOrganizationsService } from "@app/domains/platform/organizations/ce/module";
import {
  TFederatedAccountService,
  TProviderSession,
  UserAliasType,
  withSignInAudits
} from "@app/domains/platform/user-accounts/ce/module";
import { AuthMethod } from "@app/lib/auth/actor-types";
import { logger } from "@app/lib/logger";
import { sanitizeEmail, validateEmail } from "@app/lib/validator/validate-email";
import type { TIdpMfaSignal } from "@app/services/auth/idp-mfa-signal";

import { SamlAssertion } from "../../models/saml-assertion";
import { SamlConfig } from "../../models/saml-config";
import {
  TSamlAssertionReplayCache,
  TSamlConfigStore,
  TUserFederationEeStores,
  TUserGroupMemberships,
  TVerifiedEmailDomains
} from "../dependencies";
import { assertEmailDomainOwned } from "../helpers/sso-sign-in";
import { TSamlConfigView } from "../saml/service";

// How a SAML sign-in names the config it starts from: the domain of the address typed on the login page, the org's
// slug, or the config's ID in the identity provider's URLs.
export type TSamlConfigLookup =
  | { type: "domain"; domain: string }
  | { type: "orgSlug"; orgSlug: string }
  | { type: "ssoId"; id: string };

export type TSamlSignInInput = {
  externalId: string;
  email: string;
  firstName: string;
  lastName?: string;
  authProvider: string;
  orgId: string;
  ip: string;
  userAgent: string;
  callbackPort?: number;
  // The assertion's other attributes, kept on the org membership; "groups" drives group sync.
  metadata?: { key: string; value: string }[];
  idpMfa?: TIdpMfaSignal;
};

export type TSamlSignIn = TProviderSession & {
  userId: string;
  orgId: string;
  orgName: string;
  // Set when this sign-in created the account, for the caller's sign-up telemetry.
  newUser: { username: string; email: string } | null;
};

export type TSamlSignInService = {
  // The config decrypted, active or not: the caller refuses an inactive one.
  findLoginConfig(lookup: TSamlConfigLookup): Promise<TSamlConfigView>;
  // Claims the assertion node-saml has verified, before any sign-in logic, so a captured response can't start a
  // second session. Covers IdP-initiated sign-ins too, which InResponseTo validation would not.
  consumeAssertion(input: { samlConfigId: string; parsedAssertion: unknown }): Promise<void>;
  signIn(input: TSamlSignInInput): Promise<TSamlSignIn>;
};

const PRIMARY = { readFrom: ReadFrom.Primary };

// Config IDs that were not carried over from MongoDB, still in identity providers' URLs.
const MONGO_ID_TO_SAML_CONFIG_ID: Record<string, string> = {
  "64c81ff7905fadcfead01e9a": "0978bcbe-8f94-4d95-8600-009787262613",
  "652d4777c74d008c85c8bed5": "42044bf5-119e-443e-a51b-0308ac7e45ea",
  "6527df39771217236f8721f6": "6311ec4b-d692-4422-b52a-337f719ae6b0",
  "650374a561d12cd3d835aeb8": "6453516c-930d-4ff0-ad3b-496ba6eb80ca",
  "655d67d10a0f4d307c8b1536": "73b9f1b1-f946-4f18-9a2d-310f157f7df5",
  "64f23239a5d4ed17f1e544c4": "9256337f-e3da-43d7-8266-39c9276e8426",
  "65348e49db355e6e4782571f": "b8a227c7-843e-410e-8982-b4976a599b69",
  "657a219fc8a80c2eff97eb38": "fcab1573-ae7f-4fcf-9645-646207acf035"
};

// The "groups" attribute arrives as a JSON array, a JSON string or a bare comma-separated list, depending on the IdP.
export const parseSamlGroups = (groupsValue: string): string[] => {
  let samlGroups: string[] = [];

  try {
    const parsed: unknown = JSON.parse(groupsValue);
    if (Array.isArray(parsed)) {
      samlGroups = parsed as string[];
    } else if (typeof parsed === "string") {
      samlGroups = parsed
        .split(",")
        .map((g) => g.trim())
        .filter(Boolean);
    }
  } catch {
    samlGroups = groupsValue
      .split(",")
      .map((g) => g.trim())
      .filter(Boolean);
  }

  return samlGroups;
};

export class SamlSignInService implements TSamlSignInService {
  constructor(
    private readonly samlConfigStore: TSamlConfigStore,
    private readonly transactionRunner: TTransactionRunner<TUserFederationEeStores>,
    private readonly federatedAccountService: Pick<
      TFederatedAccountService,
      "findExternalAccount" | "resolveExternalAccount" | "signInWithExternalAccount"
    >,
    private readonly instanceConfigService: Pick<TInstanceConfigService, "getLoginPolicy">,
    private readonly organizationsService: Pick<
      TOrganizationsService,
      "findRootOrganization" | "findRootOrganizationBySlug"
    >,
    private readonly verifiedEmailDomains: TVerifiedEmailDomains,
    private readonly licenseService: Pick<TLicenseService, "getPlan">,
    private readonly usageMeteringService: Pick<TUsageMeteringService, "syncSeats">,
    private readonly kmsDataKeyService: Pick<TKmsDataKeyService, "createCipherPairWithDataKey">,
    private readonly groupManagementService: Pick<TGroupManagementService, "createGroup" | "listOrgGroups">,
    private readonly groupService: Pick<TGroupService, "findUserGroupsInOrg">,
    private readonly userGroupMemberships: TUserGroupMemberships,
    private readonly replayCache: TSamlAssertionReplayCache,
    // SITE_URL: the identity provider posts assertions back to it.
    private readonly siteUrl: string | undefined
  ) {}

  async findLoginConfig(lookup: TSamlConfigLookup): Promise<TSamlConfigView> {
    let config: SamlConfig | null = null;
    if (lookup.type === "domain") {
      const orgId = await this.verifiedEmailDomains.findVerifiedDomainOrgId(lookup.domain);
      if (!orgId) {
        throw new EntityNotFoundError({ message: `No verified domain found for '${lookup.domain}'` });
      }
      config = await this.samlConfigStore.findActiveByOrgId(orgId);
    } else if (lookup.type === "orgSlug") {
      const org = await this.organizationsService.findRootOrganizationBySlug(lookup.orgSlug);
      if (!org) {
        throw new EntityNotFoundError({ message: `Organization with slug '${lookup.orgSlug}' not found` });
      }
      config = await this.samlConfigStore.findActiveByOrgId(org.id);
    } else if (lookup.type === "ssoId") {
      config = await this.samlConfigStore.findById(MONGO_ID_TO_SAML_CONFIG_ID[lookup.id] ?? lookup.id);
    }
    if (!config) throw new EntityNotFoundError({ message: `Failed to find SSO data` });

    const { decryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: config.orgId
    });
    const decrypt = (cipherTextBlob: Buffer | null) => (cipherTextBlob ? decryptor({ cipherTextBlob }).toString() : "");
    const record = config.toJSON();

    return {
      id: record.id,
      organization: record.orgId,
      orgId: record.orgId,
      authProvider: record.authProvider,
      isActive: record.isActive,
      entryPoint: decrypt(record.encryptedSamlEntryPoint),
      issuer: decrypt(record.encryptedSamlIssuer),
      cert: decrypt(record.encryptedSamlCertificate),
      lastUsed: record.lastUsed ?? null,
      enableGroupSync: record.enableGroupSync,
      mfaSignalAttribute: record.mfaSignalAttribute,
      mfaAuthnContexts: record.mfaAuthnContexts,
      mfaAttributeValues: record.mfaAttributeValues,
      acsUrl: `${this.siteUrl}/api/v1/sso/saml2/${record.id}`,
      spEntityId: this.siteUrl || ""
    };
  }

  async consumeAssertion({
    samlConfigId,
    parsedAssertion
  }: {
    samlConfigId: string;
    parsedAssertion: unknown;
  }): Promise<void> {
    const { assertionId, ttlSeconds } = SamlAssertion.fromParsed(parsedAssertion).assertReplayable();
    const { claimed, assertionIdHash } = await this.replayCache.claim({ samlConfigId, assertionId, ttlSeconds });
    if (!claimed) {
      logger.warn(
        { samlConfigId, assertionIdHash },
        `Rejected a SAML assertion that was already used [samlConfigId=${samlConfigId}] [assertionIdHash=${assertionIdHash}]`
      );
      throw new RuleViolationError({
        message: "This SAML response was already used. Sign in again through your identity provider."
      });
    }
  }

  async signIn({
    externalId,
    email,
    firstName,
    lastName,
    authProvider,
    orgId,
    ip,
    userAgent,
    callbackPort,
    metadata,
    idpMfa
  }: TSamlSignInInput): Promise<TSamlSignIn> {
    const loginPolicy = await this.instanceConfigService.getLoginPolicy();
    if (!loginPolicy.allows(LoginMethod.SAML)) {
      throw new PermissionDeniedError({ message: "Login with SAML is disabled by administrator." });
    }

    const ref = { aliasType: UserAliasType.SAML, externalId, orgId };
    await assertEmailDomainOwned(this.verifiedEmailDomains, { email, orgId });
    const sanitizedEmail = sanitizeEmail(email);
    validateEmail(sanitizedEmail);
    const account = await this.federatedAccountService.findExternalAccount(ref, sanitizedEmail);

    const organization = await this.organizationsService.findRootOrganization(orgId);
    if (!organization) throw new EntityNotFoundError({ message: `Organization with ID '${orgId}' not found` });

    // The IdP is authoritative, and the separate email-verification step is skipped, only when the org enforces SSO
    // and owns the asserted domain, which the check above already proved. Enforcement alone would promote an alias
    // for any address the IdP asserts; ownership is what makes the assertion proof of the mailbox.
    const isIdpAuthoritative = Boolean(organization.authEnforced);

    const samlConfig = await this.samlConfigStore.findByOrgId(orgId);
    const groupsMetadata = metadata?.find(({ key }) => key === "groups");

    const plan = await this.licenseService.getPlan(orgId);
    const shouldSyncGroups = Boolean(samlConfig?.syncsGroups) && plan.has(PlanFeature.Groups);

    // The existing user's stored address must be on the org's domains too, so an alias can't carry the sign-in into
    // an account another org's domain owns.
    if (account.alias && account.user) {
      await assertEmailDomainOwned(this.verifiedEmailDomains, { email: account.user.username, orgId });
    }

    // A stale, still-unverified alias may point at another user's account, so the port writes nothing to it and the
    // group sync below skips it until the IdP proves control of it (the email-verification fallback issues no session).
    const resolution = await this.federatedAccountService.resolveExternalAccount({
      ref,
      expectedAliasId: account.alias?.id ?? null,
      email: sanitizedEmail,
      firstName,
      lastName,
      mailboxTrust: isIdpAuthoritative,
      newUser: { authMethods: [] },
      newAlias: { orgId },
      fillMissingName: true,
      admission: {
        orgId,
        status: OrgMembershipStatus.Invited,
        refuseInactive: true,
        seatCheck: UserAliasType.SAML,
        inviteEmail: sanitizedEmail,
        attributes: metadata
      },
      skipWritesWhenStale: true
    });

    try {
      if (shouldSyncGroups && metadata && !resolution.isStale) {
        await this.syncUserGroups({
          userId: resolution.user.id,
          orgId,
          samlGroups: groupsMetadata?.value ? parseSamlGroups(groupsMetadata.value) : []
        });
      }

      await this.usageMeteringService.syncSeats(organization.id);

      if (samlConfig) {
        samlConfig.recordUse();
        await this.samlConfigStore.saveLastUsed(samlConfig);
      }

      // The IdP is authoritative for identity in an org that enforces SSO, so the account is verified and a mailbox or
      // name changed there is carried onto it rather than left to go stale.
      const {
        user,
        alias: _alias,
        ...session
      } = await this.federatedAccountService.signInWithExternalAccount({
        account: resolution,
        email: sanitizedEmail,
        authMethod: authProvider as AuthMethod,
        organizationId: organization.id,
        markVerified: isIdpAuthoritative,
        profileSync: isIdpAuthoritative ? { orgId, firstName, lastName } : undefined,
        requireAcceptedAccount: true,
        ip,
        userAgent,
        callbackPort,
        idpMfa
      });

      return {
        ...session,
        audits: [...resolution.audits, ...session.audits],
        userId: user.id,
        orgId: organization.id,
        orgName: organization.name,
        newUser: resolution.isNewUser
          ? { username: resolution.user.username, email: resolution.user.email ?? "" }
          : null
      };
    } catch (error) {
      throw withSignInAudits(error, resolution.audits);
    }
  }

  // Makes the user's groups in the org exactly the ones the assertion names, creating a group (with no org access)
  // for a name the org does not have yet.
  private async syncUserGroups({ userId, orgId, samlGroups }: { userId: string; orgId: string; samlGroups: string[] }) {
    const rootOrgId = await this.userGroupMemberships.resolveRootOrgId(orgId);

    const orgGroups = (await this.groupManagementService.listOrgGroups(orgId, PRIMARY)).filter(
      (group) => group.orgId === orgId
    );
    const orgGroupsByName = new Map<string, { id: string; orgId: string; slug: string }>(
      orgGroups.map((group) => [group.name, group])
    );
    const currentGroupNames = new Set(
      (await this.groupService.findUserGroupsInOrg({ orgId, userId }, PRIMARY))
        .filter((group) => group.orgId === orgId)
        .map((group) => group.name)
    );

    const targetGroupNames = new Set(samlGroups);
    const groupsToAdd = samlGroups.filter((groupName) => !currentGroupNames.has(groupName));
    const groupsToRemove = [...currentGroupNames].filter((groupName) => groupName && !targetGroupNames.has(groupName));

    for (const groupName of groupsToAdd) {
      if (!orgGroupsByName.has(groupName)) {
        // eslint-disable-next-line no-await-in-loop
        const created = await this.groupManagementService.createGroup({
          orgId,
          name: groupName,
          slug: `${groupName.toLowerCase().replace(new RE2("[^a-z0-9]", "g"), "-")}-${Date.now()}`,
          role: { slug: OrgMembershipRole.NoAccess, customRoleId: null }
        });
        orgGroupsByName.set(groupName, created);
      }
    }

    await this.transactionRunner.run(async ({ tx }) => {
      const memberships = this.userGroupMemberships.within(tx);
      for (const groupName of groupsToAdd) {
        const group = orgGroupsByName.get(groupName);
        if (group) {
          // eslint-disable-next-line no-await-in-loop
          await memberships.addUsers({
            group: { id: group.id, orgId: group.orgId, rootOrgId, slug: group.slug },
            userIds: [userId],
            strict: false
          });
        }
      }
      for (const groupName of groupsToRemove) {
        const group = orgGroupsByName.get(groupName);
        if (group) {
          // eslint-disable-next-line no-await-in-loop
          await memberships.removeUsers({
            group: { id: group.id, orgId: group.orgId, rootOrgId, slug: group.slug },
            userIds: [userId],
            strict: false
          });
        }
      }
    });
  }
}
