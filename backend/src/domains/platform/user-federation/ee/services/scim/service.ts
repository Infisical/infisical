import { OrganizationActionScope, OrgMembershipRole } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { SmtpTemplates, TDomainMailer } from "@app/domains/lib/mail";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { PlanFeature, ResourceLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionActions,
  OrgPermissionSubjects,
  TOrganizationsService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { TUserService } from "@app/domains/platform/user-accounts/ce/module";
import { AuthTokenType } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";
import { logger } from "@app/lib/logger";
import { ms } from "@app/lib/ms";

import { ScimEvent, ScimEventType, TScimEventRecord } from "../../models/scim-event";
import { ScimToken, TScimTokenRecord } from "../../models/scim-token";
import { TScimEventStore, TScimTokenStore, TUserFederationEeStores } from "../dependencies";

export type TScimConfig = {
  // AUTH_SECRET: signs the bearer token an identity provider sends with every SCIM request.
  authSecret: string;
  siteUrl?: string;
};

// What an identity provider's SCIM request did, kept for the org's admins.
export type TScimEventInput = { orgId: string; eventType: ScimEventType; event: Record<string, unknown> };

// The token a SCIM request carried: valid with its org, expired, or unknown.
export type TScimTokenCheck =
  | { status: "valid"; scimTokenId: string; orgId: string }
  | { status: "expired" }
  | { status: "unknown" };

// What legacy SCIM user changes record inside their own transaction.
export type TScimEventTransaction = {
  recordEvent(input: TScimEventInput): Promise<void>;
};

export type TScimService = {
  // The bearer token is shown once: only its id is stored.
  createToken(input: {
    actor: TActorContext;
    orgId: string;
    description: string;
    ttlDays: number;
  }): Promise<{ scimToken: string }>;
  listTokens(input: { actor: TActorContext; orgId: string }): Promise<TScimTokenRecord[]>;
  deleteToken(input: { actor: TActorContext; scimTokenId: string }): Promise<TScimTokenRecord>;
  // Newest first, from `since` (an ms duration such as "1d") ago.
  listEvents(input: {
    actor: TActorContext;
    since?: string;
    limit?: number;
    offset?: number;
  }): Promise<TScimEventRecord[]>;
  // Mails each org's admins about its tokens that expire within a week, once per token. Returns how many it looked at.
  notifyExpiringTokens(): Promise<number>;
  // The token id comes from the bearer token's signed payload.
  checkToken(scimTokenId: string): Promise<TScimTokenCheck>;
  recordEvent(input: TScimEventInput): Promise<void>;
  within(tx: TTransaction): TScimEventTransaction;
};

const NOTIFY_BATCH_SIZE = 500;

const DAY_MS = 86400 * 1000;

export class ScimService implements TScimService {
  constructor(
    private readonly scimTokenStore: TScimTokenStore,
    private readonly scimEventStore: TScimEventStore,
    private readonly transactionRunner: TTransactionRunner<TUserFederationEeStores>,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly licenseService: TLicenseService,
    private readonly mailer: Pick<TDomainMailer, "sendMail">,
    private readonly config: TScimConfig,
    private readonly organizationsService: Pick<TOrganizationsService, "listOrgNames">,
    private readonly membershipService: TMembershipService,
    private readonly userService: Pick<TUserService, "listUsersByIds">
  ) {}

  async createToken({
    actor,
    orgId,
    description,
    ttlDays
  }: {
    actor: TActorContext;
    orgId: string;
    description: string;
    ttlDays: number;
  }): Promise<{ scimToken: string }> {
    await this.assertAllowed(actor, orgId, OrgPermissionActions.Create);
    (await this.licenseService.getPlan(orgId)).assert(
      PlanFeature.Scim,
      "Failed to create a SCIM token due to plan restriction. Upgrade plan to create a SCIM token."
    );

    const limits = await this.licenseService.getResourceLimits(orgId);
    if (limits.max(ResourceLimit.ScimTokensPerOrg) !== null) {
      const used = await this.scimTokenStore.countInOrgTree(actor.org.rootOrgId, { readFrom: ReadFrom.Primary });
      limits.assertWithin({
        limit: ResourceLimit.ScimTokensPerOrg,
        used,
        describe: (max) =>
          `Your organization and its sub-organizations already have the maximum of ${max} SCIM tokens. Delete SCIM tokens you no longer use before creating another.`
      });
    }

    const token = await this.scimTokenStore.insert(ScimToken.create({ orgId, description, ttlDays }));
    const scimToken = crypto
      .jwt()
      .sign({ scimTokenId: token.id, authTokenType: AuthTokenType.SCIM_TOKEN }, this.config.authSecret);
    return { scimToken };
  }

  async listTokens({ actor, orgId }: { actor: TActorContext; orgId: string }): Promise<TScimTokenRecord[]> {
    await this.assertAllowed(actor, orgId, OrgPermissionActions.Read);
    const tokens = await this.scimTokenStore.listByOrgId(orgId);
    return tokens.map((token) => token.toJSON());
  }

  async deleteToken({ actor, scimTokenId }: { actor: TActorContext; scimTokenId: string }): Promise<TScimTokenRecord> {
    const notFound = new EntityNotFoundError({ message: `SCIM token with ID '${scimTokenId}' not found` });
    const token = await this.scimTokenStore.findById(scimTokenId, { readFrom: ReadFrom.Primary });
    if (!token?.belongsTo(actor.org.id)) throw notFound;

    await this.assertAllowed(actor, token.orgId, OrgPermissionActions.Delete);
    const deleted = await this.scimTokenStore.delete(token.id);
    if (!deleted) throw notFound;
    return deleted.toJSON();
  }

  async listEvents({
    actor,
    since = "1d",
    limit = 30,
    offset = 0
  }: {
    actor: TActorContext;
    since?: string;
    limit?: number;
    offset?: number;
  }): Promise<TScimEventRecord[]> {
    const orgId = actor.org.id;
    await this.assertAllowed(actor, orgId, OrgPermissionActions.Read);
    (await this.licenseService.getPlan(orgId)).assert(
      PlanFeature.Scim,
      "Failed to get SCIM events due to plan restriction. Upgrade plan to get SCIM events."
    );

    const window = ms(since);
    // ms answers NaN for a string it cannot parse, which the legacy query failed on as a 500.
    if (!Number.isFinite(window)) {
      throw new RuleViolationError({ message: `Invalid duration '${since}'. Use a duration such as 1d or 12h.` });
    }

    // An admin checks the events right after the provider's requests wrote them, which a replica may not have yet.
    const events = await this.scimEventStore.listSince(
      { orgId, since: new Date(Date.now() - window), limit, offset },
      { readFrom: ReadFrom.Primary }
    );
    return events.map((event) => event.toJSON());
  }

  async notifyExpiringTokens(): Promise<number> {
    let processedCount = 0;
    let offset = 0;

    for (;;) {
      // The primary: the listing skips past tokens marked notified a moment ago, which a lagging replica would mail
      // again.
      // eslint-disable-next-line no-await-in-loop
      const tokens = await this.scimTokenStore.listExpiring(
        { limit: NOTIFY_BATCH_SIZE, offset },
        { readFrom: ReadFrom.Primary }
      );
      if (tokens.length === 0) break;

      const orgIds = [...new Set(tokens.map(({ orgId }) => orgId))];
      // eslint-disable-next-line no-await-in-loop
      const [adminEmails, orgNames] = await Promise.all([
        this.listAdminEmails(orgIds),
        this.organizationsService.listOrgNames(orgIds, { readFrom: ReadFrom.Primary })
      ]);
      const orgNameById = new Map(orgNames.map(({ id, name }) => [id, name]));
      // A token whose org has no admin to mail is left unnotified, so a later run mails the admin it gains.
      const notifiable = tokens.filter((token) => adminEmails.has(token.orgId));

      // eslint-disable-next-line no-await-in-loop
      const notified = await Promise.all(
        notifiable.map(async (token) => {
          try {
            const createdOn = new Date(token.createdAt);
            await this.mailer.sendMail({
              recipients: adminEmails.get(token.orgId) as string[],
              subjectLine: "SCIM Token Expiry Notice",
              template: SmtpTemplates.ScimTokenExpired,
              substitutions: {
                tokenDescription: token.description,
                orgName: orgNameById.get(token.orgId),
                url: `${this.config.siteUrl}/organizations/${token.orgId}/settings?selectedTab=provisioning-settings`,
                createdOn,
                expiringOn: new Date(createdOn.getTime() + token.ttlDays * DAY_MS)
              }
            });
            return token.id;
          } catch (error) {
            logger.error(error, `Failed to send expiration notification for SCIM token ${token.id}:`);
            return null;
          }
        })
      );
      const notifiedIds = notified.filter((id): id is string => id !== null);
      // eslint-disable-next-line no-await-in-loop
      await this.scimTokenStore.markExpiryNotified(notifiedIds);

      processedCount += notifiable.length;
      // Notified tokens leave the listing, so only the ones left unnotified are skipped past.
      offset += tokens.length - notifiedIds.length;
    }

    return processedCount;
  }

  async checkToken(scimTokenId: string): Promise<TScimTokenCheck> {
    const token = await this.scimTokenStore.findById(scimTokenId);
    if (!token) return { status: "unknown" };
    if (token.isExpired()) return { status: "expired" };
    return { status: "valid", scimTokenId: token.id, orgId: token.orgId };
  }

  async recordEvent(input: TScimEventInput): Promise<void> {
    await this.scimEventStore.insert(ScimEvent.create(input));
  }

  within(tx: TTransaction): TScimEventTransaction {
    const transactionRunner = this.transactionRunner.within(tx);
    return {
      recordEvent: (input) =>
        transactionRunner.run(async ({ stores }) => {
          await stores.scimEventStore.insert(ScimEvent.create(input));
        })
    };
  }

  // The emails of each org's admins whose membership is not an invitation, by org. An org with none is left out.
  private async listAdminEmails(orgIds: string[]): Promise<Map<string, string[]>> {
    const assignments = await this.membershipService.listUserRoleAssignmentsInOrgs(
      { orgIds, role: OrgMembershipRole.Admin },
      { readFrom: ReadFrom.Primary }
    );
    const users = await this.userService.listUsersByIds([...new Set(assignments.map(({ userId }) => userId))], {
      readFrom: ReadFrom.Primary
    });
    const emailById = new Map(users.flatMap(({ id, email }) => (email !== null ? [[id, email] as const] : [])));
    const emails = new Map<string, string[]>();
    assignments.forEach(({ orgId, userId }) => {
      const email = emailById.get(userId);
      if (email !== undefined) emails.set(orgId, [...(emails.get(orgId) ?? []), email]);
    });
    return emails;
  }

  private async assertAllowed(actor: TActorContext, orgId: string, action: OrgPermissionActions): Promise<void> {
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      orgId,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action, subject: OrgPermissionSubjects.Scim });
  }
}
