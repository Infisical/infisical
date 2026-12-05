import { OrgMembershipStatus } from "@app/db/schemas";
import { TReadOptions } from "@app/domains/lib/data-access";
import {
  EntityNotFoundError,
  ExternalSystemError,
  PermissionDeniedError,
  RuleViolationError,
  StateConflictError
} from "@app/domains/lib/errors";
import { sendMailOrThrow, SmtpTemplates, TDomainMailer } from "@app/domains/lib/mail";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import type { TSsoUserEmailSyncSkipReason } from "@app/domains/platform/audit-log/ce/module";
import { EventType } from "@app/domains/platform/audit-log/ce/module";
import { TOrganizationsService, TOrgMembershipService } from "@app/domains/platform/organizations/ce/module";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";
import { unique } from "@app/lib/fn/array";
import { logger } from "@app/lib/logger";
import { sanitizeEmail } from "@app/lib/validator";
import type { TIdpMfaSignal } from "@app/services/auth/idp-mfa-signal";

import { resolveAliasUserIds } from "../../models/external-identity";
import { TokenType } from "../../models/one-time-token";
import { User, TUserRecord } from "../../models/user";
import { TUserAliasRecord, UserAlias, UserAliasType } from "../../models/user-alias";
import { TEmailDomainOwnership, TFederatedAccountStores, TUserAliasStore, TUserStore } from "../dependencies";
import { TOneTimeTokenService } from "../one-time-tokens/service";
import { TProviderSession, TSignInService } from "../sign-in/service";
import { TSignInAudit, withSignInAudits } from "../sign-in/sign-in-audit";

// The provider's id for the person. Without orgId, an alias of any org or none matches, as social sign-in looks it up.
export type TExternalAccountRef = { aliasType: UserAliasType; externalId: string; orgId?: string };

export type TExternalAccount = { user: TUserRecord | null; alias: TUserAliasRecord | null; isStale: boolean };

export type TAccountAdmission = {
  orgId: string;
  status: OrgMembershipStatus;
  // Refuses a membership the user already holds that is inactive, rather than leaving it as it is.
  refuseInactive: boolean;
  // The provisioning method a new membership is checked against the plan's seats as; null checks nothing.
  seatCheck: string | null;
  inviteEmail?: string;
  // Replaces the user's org attributes; undefined leaves them alone.
  attributes?: { key: string; value: string }[];
  // False admits a new member deactivated; an existing membership keeps its state.
  isActive?: boolean;
};

// A social sign-in's provider, and what this sign-in is trusted to change on the account it found.
export type TProviderLink = {
  authMethod: string;
  isVerifiedByProvider: boolean;
  // Adds the provider to an account that doesn't use it yet, with the provider's name for the person.
  linkAccount: boolean;
  // Moves an aliased account to the address the provider now asserts.
  moveToAssertedEmail: boolean;
};

export type TResolveExternalAccountInput = {
  ref: TExternalAccountRef;
  // The alias findExternalAccount returned, or null. A concurrent sign-in that created or changed it since is refused
  // with StateConflictError instead of provisioning the identity a second time.
  expectedAliasId: string | null;
  // Sanitized.
  email: string;
  firstName?: string | null;
  lastName?: string | null;
  // A new account and a new alias are verified at once when the provider is trusted with the mailbox.
  mailboxTrust: boolean;
  newUser: { authMethods: string[]; providerVerified?: { authMethod: string; isVerified: boolean } };
  newAlias: { orgId: string | null; username?: string | null };
  // An account found by its address, new to this alias, gets a missing name from the provider.
  fillMissingName: boolean;
  providerLink?: TProviderLink;
  // A placeholder that provisioning keyed on the provider's id instead of the mailbox is adopted, not duplicated.
  adoptPlaceholder?: { orgId: string; rootOrgId: string };
  admission?: TAccountAdmission;
  // A stale alias's account gets no writes and no membership.
  skipWritesWhenStale: boolean;
};

export type TExternalAccountResolution = {
  user: TUserRecord;
  alias: TUserAliasRecord;
  isNewUser: boolean;
  isStale: boolean;
  audits: TSignInAudit[];
};

export type TSignInWithExternalAccountInput = {
  account: { user: TUserRecord; alias: TUserAliasRecord };
  // Sanitized, as asserted in this sign-in.
  email: string;
  authMethod: AuthMethod;
  organizationId?: string;
  // Verifies and accepts the account first, unless the alias is stale.
  markVerified: boolean;
  // The org whose identity provider is authoritative for the person's address and name, which are synced from it.
  profileSync?: { orgId: string; firstName?: string | null; lastName?: string | null };
  // Sends a verification code while the account isn't accepted yet, not only while the alias is unverified.
  requireAcceptedAccount: boolean;
  // How a failed verification mail is reported, when not as the default mail failure.
  verificationMailFailure?: { name: string; messagePrefix: string };
  ip: string;
  userAgent: string;
  callbackPort?: number;
  idpMfa?: TIdpMfaSignal;
};

export type TExternalSignIn = TProviderSession & { user: TUserRecord; alias: TUserAliasRecord };

export type TOrgMemberAccounts = { resolved: Map<string, TUserRecord>; ambiguousIdentifiers: string[] };

export type TFederatedAccountConfig = { isCloud: boolean };

// The port identity providers sign people in through: find the account an external identity names, provision it (user
// and alias here, then the org membership through Organizations), and issue the session. Each provider's difference
// is a value the caller passes.
export type TFederatedAccountService = {
  findExternalAccount(ref: TExternalAccountRef, assertedEmail: string): Promise<TExternalAccount>;
  // The alias an identity provider's subject maps to, without falling back to an account by email.
  findAlias(ref: TExternalAccountRef): Promise<UserAlias | null>;
  resolveExternalAccount(input: TResolveExternalAccountInput): Promise<TExternalAccountResolution>;
  signInWithExternalAccount(input: TSignInWithExternalAccountInput): Promise<TExternalSignIn>;
  // Maps provisioning identifiers (a UPN, say) to the users the org's SSO aliases point at. Call it only once an exact
  // username lookup missed, so an alias never shadows a real account. Sub-orgs usually have no IdP of their own, so a
  // member's alias may live on the root org.
  queryOrgMemberAccounts(input: {
    identifiers: string[];
    orgId: string;
    rootOrgId?: string | null;
  }): Promise<TOrgMemberAccounts>;
  // The accounts of these users, ghosts left out, each with the provider ids of its verified aliases of the type (none
  // when it has no such alias). For a sync that matches a provider's members to accounts by the provider's id.
  listLinkedAccounts(
    input: { userIds: string[]; aliasType: UserAliasType },
    options?: TReadOptions
  ): Promise<TLinkedAccount[]>;
};

export type TLinkedAccount = { user: TUserRecord; externalIds: string[] };

const aliasLockKey = ({ aliasType, externalId, orgId }: TExternalAccountRef) =>
  `user-alias:${aliasType}:${orgId ?? ""}:${externalId}`;

const concurrentSignIn = () =>
  new StateConflictError({
    message: "Another sign-in for this account completed at the same time. Please try signing in again."
  });

const platformAudit = (orgId: string, event: TSignInAudit["event"]): TSignInAudit => ({
  orgId,
  principal: null,
  actor: { type: ActorType.PLATFORM, metadata: {} },
  event
});

// Renames the placeholder to the asserted mailbox, unless someone claimed it since it was found.
const adoptPlaceholder = async (
  userStore: TUserStore,
  placeholder: User,
  email: string
): Promise<{ user: User | null; adoptedFromUsername: string | null }> => {
  const current = await userStore.findById(placeholder.id);
  if (!current?.isUnclaimedPlaceholder || current.username !== placeholder.username) {
    return { user: null, adoptedFromUsername: null };
  }
  current.applyIdentity({ email });
  try {
    return { user: await userStore.saveIdentity(current), adoptedFromUsername: placeholder.username };
  } catch (error) {
    // A concurrent sign-in or invite took the address after the read; yield to it, leaving the placeholder alone.
    if (!(error instanceof StateConflictError)) throw error;
    const winner = await userStore.findByUsername(email);
    if (!winner) throw error;
    return { user: winner, adoptedFromUsername: null };
  }
};

export class FederatedAccountService implements TFederatedAccountService {
  constructor(
    private readonly userStore: TUserStore,
    private readonly userAliasStore: TUserAliasStore,
    private readonly transactionRunner: TTransactionRunner<TFederatedAccountStores>,
    private readonly orgMembershipService: TOrgMembershipService,
    private readonly membershipService: TMembershipService,
    private readonly organizationsService: TOrganizationsService,
    private readonly emailDomainOwnership: TEmailDomainOwnership,
    private readonly oneTimeTokenService: TOneTimeTokenService,
    private readonly signInService: TSignInService,
    private readonly mailer: TDomainMailer,
    private readonly config: TFederatedAccountConfig
  ) {}

  findAlias(ref: TExternalAccountRef): Promise<UserAlias | null> {
    return this.userAliasStore.findByExternalId(ref);
  }

  async findExternalAccount(ref: TExternalAccountRef, assertedEmail: string): Promise<TExternalAccount> {
    const alias = await this.userAliasStore.findByExternalId(ref);
    if (!alias) {
      const user = await this.userStore.findByUsername(assertedEmail);
      return { user: user?.toJSON() ?? null, alias: null, isStale: false };
    }
    const user = await this.userStore.findById(alias.userId);
    return {
      user: user?.toJSON() ?? null,
      alias: alias.toJSON(),
      isStale: user ? alias.isStaleFor(user, assertedEmail) : false
    };
  }

  async resolveExternalAccount(input: TResolveExternalAccountInput): Promise<TExternalAccountResolution> {
    const alias = await this.userAliasStore.findByExternalId(input.ref);
    if ((alias?.id ?? null) !== input.expectedAliasId) throw concurrentSignIn();
    const resolved = alias ? await this.resolveAliasedAccount(alias, input) : await this.provisionAlias(input);
    if (!input.admission || (resolved.isStale && input.skipWritesWhenStale)) return resolved;
    const { orgId, status, refuseInactive, seatCheck, inviteEmail, attributes, isActive } = input.admission;
    try {
      await this.orgMembershipService.addUserMember({
        orgId,
        users: [{ userId: resolved.user.id, inviteEmail }],
        status,
        refuseInactive,
        seatCheckVia: seatCheck ?? undefined,
        attributes,
        isActive
      });
    } catch (error) {
      throw withSignInAudits(error, resolved.audits);
    }
    return resolved;
  }

  async signInWithExternalAccount({
    account,
    email,
    authMethod,
    organizationId,
    markVerified,
    profileSync,
    requireAcceptedAccount,
    verificationMailFailure,
    ip,
    userAgent,
    callbackPort,
    idpMfa
  }: TSignInWithExternalAccountInput): Promise<TExternalSignIn> {
    let user = User.restore(account.user);
    let alias = UserAlias.restore(account.alias);
    if (markVerified) ({ user, alias } = await this.markVerified(user, alias, email));
    const audits: TSignInAudit[] = [];
    if (profileSync) user = await this.syncProfile({ user, alias, email, ...profileSync }, audits);
    try {
      if (user.email && (!alias.isEmailVerified || (requireAcceptedAccount && !user.isAccepted))) {
        await this.sendVerificationCode(user, alias, verificationMailFailure);
      }
      const session = await this.signInService.issueProviderSession({
        user: user.toJSON(),
        authMethod,
        isEmailVerified: alias.isEmailVerified,
        aliasId: alias.id,
        ip,
        userAgent,
        organizationId,
        callbackPort,
        idpMfa
      });
      return { ...session, audits: [...audits, ...session.audits], user: user.toJSON(), alias: alias.toJSON() };
    } catch (error) {
      throw withSignInAudits(error, audits);
    }
  }

  async queryOrgMemberAccounts({
    identifiers,
    orgId,
    rootOrgId
  }: {
    identifiers: string[];
    orgId: string;
    rootOrgId?: string | null;
  }): Promise<TOrgMemberAccounts> {
    const candidates = unique(identifiers.filter(Boolean));
    if (!candidates.length) return { resolved: new Map(), ambiguousIdentifiers: [] };
    const aliases = await this.userAliasStore.listBySsoExternalIds({
      externalIds: candidates,
      orgIds: rootOrgId ? [orgId, rootOrgId] : [orgId]
    });
    if (!aliases.length) return { resolved: new Map(), ambiguousIdentifiers: [] };

    const { userIdByIdentifier, ambiguousIdentifiers } = resolveAliasUserIds({ identifiers, aliases });
    const userIds = unique([...userIdByIdentifier.values()]);
    if (!userIds.length) return { resolved: new Map(), ambiguousIdentifiers };

    // Ghosts hold project key material, so a provisioning identifier must never reach one; listByIds leaves them out.
    const userById = new Map((await this.userStore.listByIds(userIds)).map((user) => [user.id, user.toJSON()]));
    const resolved = new Map<string, TUserRecord>();
    userIdByIdentifier.forEach((userId, identifier) => {
      const user = userById.get(userId);
      if (user) resolved.set(identifier, user);
    });
    return { resolved, ambiguousIdentifiers };
  }

  async listLinkedAccounts(
    { userIds, aliasType }: { userIds: string[]; aliasType: UserAliasType },
    options?: TReadOptions
  ): Promise<TLinkedAccount[]> {
    const ids = unique(userIds);
    if (!ids.length) return [];
    const users = await this.userStore.listByIds(ids, options);
    const aliases = await this.userAliasStore.listVerifiedByUserIds(
      { userIds: users.map((user) => user.id), aliasType },
      options
    );
    const externalIdsByUserId = new Map<string, string[]>();
    aliases.forEach((alias) => {
      externalIdsByUserId.set(alias.userId, [...(externalIdsByUserId.get(alias.userId) ?? []), alias.externalId]);
    });
    return users.map((user) => ({ user: user.toJSON(), externalIds: externalIdsByUserId.get(user.id) ?? [] }));
  }

  private async resolveAliasedAccount(
    found: UserAlias,
    { email, firstName, lastName, providerLink, skipWritesWhenStale }: TResolveExternalAccountInput
  ): Promise<TExternalAccountResolution> {
    let user = await this.userStore.findById(found.userId);
    if (!user) throw new EntityNotFoundError({ message: `User with ID '${found.userId}' not found` });
    let alias = found;
    const isStale = alias.isStaleFor(user, email);
    if (providerLink && !(isStale && skipWritesWhenStale)) {
      ({ user, alias } = await this.applyProviderLink({ user, alias, email, firstName, lastName }, providerLink));
    }
    return { user: user.toJSON(), alias: alias.toJSON(), isNewUser: false, isStale, audits: [] };
  }

  private async applyProviderLink(
    {
      user,
      alias,
      email,
      firstName,
      lastName
    }: { user: User; alias: UserAlias; email: string; firstName?: string | null; lastName?: string | null },
    link: TProviderLink
  ) {
    let linked = user;
    if (link.linkAccount && !user.authMethods.includes(link.authMethod)) {
      // An invite leaves the name empty, so a provider the account starts signing in with supplies it.
      linked.linkProvider({ ...link, firstName, lastName });
      linked = await this.userStore.saveProviderLink(linked);
    }
    if (!link.moveToAssertedEmail || linked.email === email) return { user: linked, alias };

    const holder = await this.userStore.findByUsername(email);
    if (holder && holder.id !== linked.id) {
      throw new RuleViolationError({
        message:
          "Unable to complete login: the email associated with your SSO account is already in use by another Infisical user.",
        name: "Oauth 2 login"
      });
    }
    return this.transactionRunner.run(async ({ stores }) => {
      linked.moveToProviderEmail({
        email,
        authMethod: link.authMethod,
        isVerifiedByProvider: link.isVerifiedByProvider
      });
      alias.replaceEmails([email], link.isVerifiedByProvider);
      return {
        user: await stores.userStore.saveProviderEmail(linked),
        alias: await stores.userAliasStore.saveEmails(alias)
      };
    });
  }

  private async provisionAlias(input: TResolveExternalAccountInput): Promise<TExternalAccountResolution> {
    const { ref, email, firstName, lastName, mailboxTrust, newUser, newAlias, fillMissingName, providerLink } = input;
    const placeholder =
      input.adoptPlaceholder && !(await this.userStore.findByUsername(email))
        ? await this.findAdoptablePlaceholder(ref.externalId, email, input.adoptPlaceholder)
        : null;

    const provisioned = await this.transactionRunner.run(async ({ stores }) => {
      // SSO aliases have no unique index, so two first sign-ins would each insert one without this lock and re-read.
      await stores.locks.acquire(aliasLockKey(ref));
      if (await stores.userAliasStore.findByExternalId(ref)) throw concurrentSignIn();
      let isNewUser = false;
      let adoptedFromUsername: string | null = null;
      let user = await stores.userStore.findByUsername(email);
      if (!user && placeholder) {
        ({ user, adoptedFromUsername } = await adoptPlaceholder(stores.userStore, placeholder, email));
      }
      // Organizations adds the membership in its own transaction after this one, so an unaccepted account reused here
      // must look fresh to the orphan sweep. One the sweep already deleted is a retry for the caller.
      if (user && !user.isAccepted && !(await stores.userStore.touch(user.id))) throw concurrentSignIn();
      if (!user) {
        user = await stores.userStore.insert(
          User.create({ email, firstName, lastName, isVerified: mailboxTrust, ...newUser })
        );
        isNewUser = true;
      } else if (providerLink?.linkAccount && !user.authMethods.includes(providerLink.authMethod)) {
        user.linkProvider({ ...providerLink, firstName, lastName });
        user = await stores.userStore.saveProviderLink(user);
      } else if (fillMissingName && user.fillMissingName({ firstName, lastName })) {
        user = await stores.userStore.saveName(user);
      }
      const alias = await stores.userAliasStore.insert(
        UserAlias.create({
          userId: user.id,
          aliasType: ref.aliasType,
          externalId: ref.externalId,
          emails: email ? [email] : [],
          orgId: newAlias.orgId,
          username: newAlias.username,
          isEmailVerified: mailboxTrust
        })
      );
      return { user, alias, isNewUser, adoptedFromUsername };
    });

    const audits: TSignInAudit[] = [];
    const { user, alias, isNewUser, adoptedFromUsername } = provisioned;
    if (adoptedFromUsername && input.adoptPlaceholder) {
      const { orgId } = input.adoptPlaceholder;
      logger.info(
        { userId: user.id, orgId, externalId: ref.externalId },
        "Adopted provisioned placeholder account on first OIDC login"
      );
      audits.push(
        platformAudit(orgId, {
          type: EventType.OIDC_PROVISIONED_PLACEHOLDER_ADOPTED,
          metadata: {
            userId: user.id,
            externalId: ref.externalId,
            previousUsername: adoptedFromUsername,
            newUsername: email
          }
        })
      );
    }
    return { user: user.toJSON(), alias: alias.toJSON(), isNewUser, isStale: false, audits };
  }

  // Provisioning can name someone by their IdP identifier before they ever sign in, which leaves a placeholder keyed on
  // that identifier instead of their mailbox. Null when there is nothing safe to adopt. Read before the transaction,
  // since it asks Access Control and Organizations, and checked again inside it.
  private async findAdoptablePlaceholder(
    externalId: string,
    email: string,
    { orgId, rootOrgId }: { orgId: string; rootOrgId: string }
  ): Promise<User | null> {
    // Only an identifier that is already canonical can name the placeholder, whose username came from lowercasing the
    // provisioner's input. A differently cased identifier is a different subject (OIDC `sub` is case-sensitive), and
    // queryOrgMemberAccounts never folds when it looks the alias up again.
    const shadowUsername = sanitizeEmail(externalId);
    if (!shadowUsername || shadowUsername !== externalId || shadowUsername === email) return null;

    const candidate = await this.userStore.findByUsername(shadowUsername);
    // Accepted, verified or with a password means somebody claimed it; ghosts hold project key material.
    if (!candidate?.isUnclaimedPlaceholder) return null;

    // Keeps this to placeholders the org itself created through an authorized invite, which leaves them invited.
    const memberships = await this.membershipService.listUserOrgMemberships(candidate.id);
    const own = memberships.find((membership) => membership.orgId === orgId);
    if (!own) return null;
    // Resolved before every remaining decline: the caller reads null as "no placeholder" and creates a second account
    // with a fresh active membership, handing a deactivated person their org back.
    if (!own.isActive) throw new PermissionDeniedError({ message: "User organization membership is inactive" });

    // Any alias, in any org, means some IdP already owns this account.
    if (await this.userAliasStore.findAnyByUserId(candidate.id)) return null;

    // Username lookup is global, so a second tenant that invited the same identifier shares the row. Sub-orgs of one
    // root are one tenant; anything reaching past that is left alone.
    const outsideOrgIds = unique(memberships.map((membership) => membership.orgId).filter((id) => id !== orgId));
    const outsideRoots = await Promise.all(outsideOrgIds.map((id) => this.organizationsService.resolveRootOrgId(id)));
    if (outsideRoots.some((root) => root !== rootOrgId)) return null;
    return candidate;
  }

  // The legacy flow persisted aliases before email verification completed, so a stale alias is never promoted: the
  // sign-in falls back to the verification code and issues no session.
  private async markVerified(user: User, alias: UserAlias, email: string) {
    if (alias.isEmailVerified && user.isAccepted && user.isEmailVerified) return { user, alias };
    if (alias.isStaleFor(user, email)) return { user, alias };
    return this.transactionRunner.run(async ({ stores }) => {
      let [savedUser, savedAlias] = [user, alias];
      if (!alias.isEmailVerified) {
        alias.markEmailVerified();
        savedAlias = await stores.userAliasStore.saveEmailVerified(alias);
      }
      if (!user.isAccepted || !user.isEmailVerified) {
        user.markVerified();
        savedUser = await stores.userStore.saveVerification(user);
      }
      return { user: savedUser, alias: savedAlias };
    });
  }

  // An IdP that keys people on a stable id lets them change mailbox and name without changing who they are, so the
  // account's copy goes stale. Where the org enforces SSO and owns the domain, the assertion is the better source. Needs
  // a verified alias, the proof that the IdP controls this account. Writes only on a real difference and never fails
  // the sign-in: an unsynced profile is the stale data we already had, a throw locks someone out.
  private async syncProfile(
    {
      user,
      alias,
      email,
      orgId,
      firstName: assertedFirstName,
      lastName: assertedLastName
    }: {
      user: User;
      alias: UserAlias;
      email: string;
      orgId: string;
      firstName?: string | null;
      lastName?: string | null;
    },
    audits: TSignInAudit[]
  ): Promise<User> {
    if (!alias.isEmailVerified) return user;
    const before = user.toJSON();
    const assertedUsername = sanitizeEmail(email);
    const isEmailChanged = Boolean(assertedUsername) && assertedUsername !== before.username;
    const nameChanges: { firstName?: string; lastName?: string } = {};
    const firstName = assertedFirstName?.trim();
    const lastName = assertedLastName?.trim();
    if (firstName && firstName !== before.firstName) nameChanges.firstName = firstName;
    if (lastName && lastName !== before.lastName) nameChanges.lastName = lastName;
    const isNameChanged = Object.keys(nameChanges).length > 0;
    if (!isEmailChanged && !isNameChanged) return user;

    const skipEmail = (reason: TSsoUserEmailSyncSkipReason, conflictingUserId?: string) => {
      const detail =
        reason === "domain-not-owned"
          ? "the organization does not own both addresses"
          : "the asserted address belongs to another account";
      logger.warn(
        { userId: before.id, orgId, externalId: alias.externalId, assertedEmail: assertedUsername, conflictingUserId },
        `Skipped SSO email sync, ${detail} [userId=${before.id}] [orgId=${orgId}]`
      );
      audits.push(
        platformAudit(orgId, {
          type: EventType.SSO_USER_EMAIL_SYNC_SKIPPED,
          metadata: {
            userId: before.id,
            aliasType: alias.aliasType,
            externalId: alias.externalId,
            currentEmail: before.username,
            assertedEmail: assertedUsername,
            reason,
            conflictingUserId
          }
        })
      );
    };

    let isEmailApplied = isEmailChanged;
    try {
      if (isEmailApplied) {
        const owned = await Promise.all([
          this.emailDomainOwnership.isEmailDomainOwnedBy({ email: before.username, orgId }),
          this.emailDomainOwnership.isEmailDomainOwnedBy({ email: assertedUsername, orgId })
        ]);
        if (!owned.every(Boolean)) {
          isEmailApplied = false;
          skipEmail("domain-not-owned");
        }
      }
      if (isEmailApplied) {
        const holder = await this.userStore.findByUsername(assertedUsername);
        if (holder && holder.id !== before.id) {
          isEmailApplied = false;
          skipEmail("address-taken", holder.id);
        }
      }
      if (!isEmailApplied && !isNameChanged) return user;

      const writeProfile = (applyEmail: boolean) =>
        this.transactionRunner.run(async ({ stores }) => {
          const next = User.restore(before);
          next.applyIdentity({ ...nameChanges, ...(applyEmail ? { email: assertedUsername } : {}) });
          const saved = await stores.userStore.saveIdentity(next);
          if (applyEmail) {
            const nextAlias = UserAlias.restore(alias.toJSON());
            nextAlias.addEmail(assertedUsername);
            await stores.userAliasStore.saveEmails(nextAlias);
          }
          return saved;
        });

      let synced: User;
      try {
        synced = await writeProfile(isEmailApplied);
      } catch (error) {
        if (!(error instanceof StateConflictError)) throw error;
        skipEmail("address-taken");
        isEmailApplied = false;
        if (!isNameChanged) return user;
        synced = await writeProfile(false);
      }

      logger.info(
        { userId: before.id, orgId, externalId: alias.externalId, isEmailApplied },
        `Synced SSO profile from the identity provider [userId=${before.id}] [orgId=${orgId}]`
      );
      audits.push(
        platformAudit(orgId, {
          type: EventType.SSO_USER_PROFILE_SYNCED,
          metadata: {
            userId: before.id,
            aliasType: alias.aliasType,
            externalId: alias.externalId,
            ...(isEmailApplied ? { previousEmail: before.username, newEmail: assertedUsername } : {}),
            ...(nameChanges.firstName
              ? { previousFirstName: before.firstName, newFirstName: nameChanges.firstName }
              : {}),
            ...(nameChanges.lastName ? { previousLastName: before.lastName, newLastName: nameChanges.lastName } : {})
          }
        })
      );
      return synced;
    } catch (error) {
      logger.error(error, `Failed to sync SSO profile for user ${before.id} in org ${orgId}`);
      return user;
    }
  }

  private async sendVerificationCode(
    user: User,
    alias: UserAlias,
    failure: TSignInWithExternalAccountInput["verificationMailFailure"]
  ) {
    const code = await this.oneTimeTokenService.issue({
      type: TokenType.TOKEN_EMAIL_VERIFICATION,
      userId: user.id,
      aliasId: alias.id
    });
    const mail = {
      template: SmtpTemplates.EmailVerification,
      subjectLine: `Infisical confirmation code: ${code}`,
      recipients: [user.email as string],
      substitutions: { code }
    };
    if (!failure) {
      await sendMailOrThrow(this.mailer, mail, this.config);
      return;
    }
    try {
      await this.mailer.sendMail(mail);
    } catch (error) {
      throw new ExternalSystemError({
        name: failure.name,
        message: `${failure.messagePrefix}${(error as Error)?.message ?? ""}`
      });
    }
  }
}
