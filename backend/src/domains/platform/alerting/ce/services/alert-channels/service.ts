import { isDeepStrictEqual } from "node:util";

import { z } from "zod";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import type { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import {
  OrgPermissionGroupActions,
  OrgPermissionMemberActions,
  OrgPermissionSubjects,
  type TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import type { TProjectsService } from "@app/domains/platform/projects/ce/module";
import type { TUserService } from "@app/domains/platform/user-accounts/ce/module";

import { AlertChannel } from "../../models/alert-channel";
import { ChannelRecipients } from "../../models/channel-recipients";
import { AlertChannelType, AlertPrincipalType } from "../../models/enums";
import {
  TAlertChannelCipher,
  TAlertChannelSender,
  TAlertChannelSenders,
  TAlertEmailDomainLookup,
  TAlertRecipientScope
} from "../dependencies";
import { mergeChannelConfigWithStored, parseChannelConfig, requireChannelSender } from "../helpers/channel-config";
import { isLiveProject } from "../helpers/pending-deletion";

export type TChannelRecipientInput = { principalType: AlertPrincipalType; principalId: string };

export type TAlertChannelInput = {
  id?: string;
  name: string;
  channelType: AlertChannelType;
  config?: Record<string, unknown>;
  enabled?: boolean;
  recipients?: TChannelRecipientInput[];
};

// A channel as the API returns it: config with secret fields redacted.
export type TAlertChannelView = {
  id: string;
  name: string;
  channelType: string;
  enabled: boolean;
  config: Record<string, unknown>;
  recipients: { principalType: string; principalId: string }[];
  createdAt: Date;
  updatedAt: Date;
};

// Where a channel write happens, and with which key its config is encrypted.
export type TChannelWriteScope = {
  actor: TActorContext;
  orgId: string;
  projectId: string | null;
  recipientScope: TAlertRecipientScope;
  cipher: TAlertChannelCipher;
  // Who a new channel is recorded as created by: the alert's creator for a channel added to a saved alert, the actor
  // when absent.
  createdBy?: { actorId: string | null; actorType: string };
};

// A checked change to one saved channel, applied with applyChannelChange to the row as it is locked in the transaction,
// so a prune or integration delete that ran in between is not written back. Undefined leaves a field as it is.
export type TPreparedChannelChange = {
  channelId: string;
  name?: string;
  enabled?: boolean;
  // workflowIntegrationId undefined keeps the stored one: only a changed integration is checked and written.
  config?: { encryptedConfig: Buffer; workflowIntegrationId?: string | null };
  recipients?: ChannelRecipients;
};

// Checks and encrypts channel writes for the alert services. Every check runs before any transaction, in this order:
// recipients fit the type, the config parses (stored secrets merged in on update), the actor may use it, it
// is in the org, then the recipients' types, duplicates, project-wide ids, email domains and scope.
export type TAlertChannelService = {
  // A new channel, not yet saved.
  prepareCreate(input: TAlertChannelInput, scope: TChannelWriteScope): Promise<AlertChannel>;
  // Throws RuleViolationError "Channel '<id>' is a <type> channel and its type cannot be changed to <type>".
  prepareChange(
    input: TAlertChannelInput,
    channel: AlertChannel,
    scope: TChannelWriteScope
  ): Promise<TPreparedChannelChange>;
  // An unchanged stored config was already allowed when it was saved, so renames and toggles skip the check.
  assertActorMayUseConfig(input: {
    actor: TActorContext;
    channelType: string;
    config: Record<string, unknown>;
    existingConfig?: Record<string, unknown>;
  }): Promise<void>;
  assertActorMayGroupRecipients(input: {
    actor: TActorContext;
    channelType: string;
    config: Record<string, unknown>;
    recipients: { principalType: string }[];
  }): Promise<void>;
  // Rejects users or groups outside the scope ("Some users are not members of the project: ...") and email
  // addresses off the org's verified domains.
  validateRecipients(
    orgId: string,
    scope: TAlertRecipientScope,
    recipients: TChannelRecipientInput[]
  ): Promise<ChannelRecipients>;
  // Config with secret fields replaced by has<Field> flags.
  toViews(channels: AlertChannel[], cipher: TAlertChannelCipher): TAlertChannelView[];
};

const isGroupedEmail = (channelType: string, config: Record<string, unknown>) =>
  channelType === AlertChannelType.Email && config.sendOneEmailToAllRecipients === true;

const capitalize = (value: string): string => value.charAt(0).toUpperCase() + value.slice(1);

const isOnVerifiedDomain = (email: string, verifiedDomains: Set<string>) =>
  verifiedDomains.has(email.split("@")[1]?.toLowerCase() ?? "");

export class AlertChannelService implements TAlertChannelService {
  constructor(
    private readonly senders: TAlertChannelSenders,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly membershipService: TMembershipService,
    private readonly userService: TUserService,
    private readonly emailDomainService: TAlertEmailDomainLookup,
    private readonly projectsService: TProjectsService
  ) {}

  async prepareCreate(input: TAlertChannelInput, scope: TChannelWriteScope): Promise<AlertChannel> {
    const sender = requireChannelSender(this.senders, input.channelType);
    const recipients = input.recipients ?? [];
    AlertChannel.assertRecipientsFit(input.channelType, ChannelRecipients.restore(recipients));
    const config = parseChannelConfig(sender, input.channelType, input.config ?? {});
    await this.assertActorMayUseConfig({ actor: scope.actor, channelType: input.channelType, config });
    const workflowIntegrationId = await this.assertConfigInScope(sender, scope.orgId, config);
    const validated = await this.validateRecipients(scope.orgId, scope.recipientScope, recipients);
    await this.assertActorMayGroupRecipients({
      actor: scope.actor,
      channelType: input.channelType,
      config,
      recipients
    });

    return AlertChannel.create({
      orgId: scope.orgId,
      projectId: scope.projectId,
      name: input.name,
      channelType: input.channelType,
      encryptedConfig: scope.cipher.encrypt(config),
      workflowIntegrationId,
      enabled: input.enabled,
      createdByActorId: scope.createdBy ? scope.createdBy.actorId : scope.actor.principal.id,
      createdByActorType: scope.createdBy ? scope.createdBy.actorType : scope.actor.principal.type,
      recipients: validated
    });
  }

  async prepareChange(
    input: TAlertChannelInput,
    channel: AlertChannel,
    scope: TChannelWriteScope
  ): Promise<TPreparedChannelChange> {
    if (input.channelType !== undefined && input.channelType !== channel.channelType) {
      throw new RuleViolationError({
        message: `Channel '${channel.id}' is a ${channel.channelType} channel and its type cannot be changed to ${input.channelType}`
      });
    }

    const sender = requireChannelSender(this.senders, channel.channelType);
    const existingConfig = scope.cipher.decrypt(channel.encryptedConfig);

    let config: TPreparedChannelChange["config"];
    let finalConfig = existingConfig;
    if (input.config !== undefined) {
      const merged = mergeChannelConfigWithStored(sender, input.config, existingConfig);
      finalConfig = parseChannelConfig(sender, channel.channelType, merged);
      await this.assertActorMayUseConfig({
        actor: scope.actor,
        channelType: channel.channelType,
        config: finalConfig,
        existingConfig
      });
      const integration = await this.resolveChangedWorkflowIntegration(
        sender,
        channel.orgId,
        finalConfig,
        existingConfig
      );
      config = { encryptedConfig: scope.cipher.encrypt(finalConfig), ...(integration ?? {}) };
    }

    let recipients: ChannelRecipients | undefined;
    if (input.recipients !== undefined) {
      AlertChannel.assertRecipientsFit(channel.channelType, ChannelRecipients.restore(input.recipients));
      recipients = await this.validateRecipients(channel.orgId, scope.recipientScope, input.recipients);
    }

    if (isGroupedEmail(channel.channelType, finalConfig)) {
      const stored = channel.recipients.toJSON();
      const storedKeys = new Set(stored.map((recipient) => ChannelRecipients.keyOf(recipient)));
      const finalRecipients = input.recipients ?? stored;
      const groupingTurnedOn = !isGroupedEmail(channel.channelType, existingConfig);
      if (
        groupingTurnedOn ||
        finalRecipients.some((recipient) => !storedKeys.has(ChannelRecipients.keyOf(recipient)))
      ) {
        await this.assertActorMayGroupRecipients({
          actor: scope.actor,
          channelType: channel.channelType,
          config: finalConfig,
          recipients: finalRecipients
        });
      }
    }

    return {
      channelId: channel.id,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(config ? { config } : {}),
      ...(recipients ? { recipients } : {})
    };
  }

  async assertActorMayUseConfig({
    actor,
    channelType,
    config,
    existingConfig
  }: {
    actor: TActorContext;
    channelType: string;
    config: Record<string, unknown>;
    existingConfig?: Record<string, unknown>;
  }): Promise<void> {
    const required = requireChannelSender(this.senders, channelType).requiredOrgPermission;
    if (!required) return;
    if (existingConfig && isDeepStrictEqual(config, existingConfig)) return;
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    if (permission.cannot(required.permission)) {
      throw new PermissionDeniedError({ message: required.message });
    }
  }

  async assertActorMayGroupRecipients({
    actor,
    channelType,
    config,
    recipients
  }: {
    actor: TActorContext;
    channelType: string;
    config: Record<string, unknown>;
    recipients: { principalType: string }[];
  }): Promise<void> {
    if (!isGroupedEmail(channelType, config)) return;
    const principals = recipients.filter((recipient) => recipient.principalType !== AlertPrincipalType.Email);
    if (principals.length === 0) return;
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionMemberActions.Read, subject: OrgPermissionSubjects.Member });
    if (principals.some((recipient) => recipient.principalType === AlertPrincipalType.Group)) {
      permission.assert({ action: OrgPermissionGroupActions.Read, subject: OrgPermissionSubjects.Groups });
    }
  }

  async validateRecipients(
    orgId: string,
    scope: TAlertRecipientScope,
    recipients: TChannelRecipientInput[]
  ): Promise<ChannelRecipients> {
    const validated = ChannelRecipients.create(recipients, scope);
    await this.validateEmailRecipients(orgId, validated.idsOf(AlertPrincipalType.Email));

    const userIds = validated.idsOf(AlertPrincipalType.User);
    const groupIds = validated.idsOf(AlertPrincipalType.Group);
    if (userIds.length === 0 && groupIds.length === 0) return validated;

    const inScope = await this.findPrincipalsInScope(orgId, scope.projectId, userIds, groupIds);
    const scopeLabel = scope.projectId ? "project" : "organization";

    const missingUsers = userIds.filter((id) => !inScope.userIds.has(id));
    if (missingUsers.length) {
      throw new RuleViolationError({
        message: `Some users are not members of the ${scopeLabel}: ${missingUsers.join(", ")}`
      });
    }

    const missingGroups = groupIds.filter((id) => !inScope.groupIds.has(id));
    if (missingGroups.length) {
      throw new RuleViolationError({
        message: `Some groups are not members of the ${scopeLabel}: ${missingGroups.join(", ")}`
      });
    }
    return validated;
  }

  toViews(channels: AlertChannel[], cipher: TAlertChannelCipher): TAlertChannelView[] {
    return channels.map((channel) => ({
      id: channel.id,
      name: channel.name,
      channelType: channel.channelType,
      enabled: channel.enabled,
      config: this.redactConfig(channel.channelType, cipher.decrypt(channel.encryptedConfig)),
      recipients: channel.recipients.toJSON(),
      createdAt: channel.createdAt,
      updatedAt: channel.updatedAt
    }));
  }

  // eslint-disable-next-line class-methods-use-this
  private async assertConfigInScope(
    sender: TAlertChannelSender,
    orgId: string,
    config: Record<string, unknown>
  ): Promise<string | null> {
    await sender.assertConfigInScope?.({ orgId, config });
    return sender.getWorkflowIntegrationId?.(config) ?? null;
  }

  // A stored integration that has since been deleted must not block unrelated edits, and its id can no longer be
  // written back to the foreign key, so only a changed integration is checked and stored.
  private async resolveChangedWorkflowIntegration(
    sender: TAlertChannelSender,
    orgId: string,
    config: Record<string, unknown>,
    existingConfig: Record<string, unknown>
  ): Promise<{ workflowIntegrationId: string | null } | null> {
    if (!sender.getWorkflowIntegrationId) return null;
    const next = sender.getWorkflowIntegrationId(config);
    let previous: string | null = null;
    try {
      previous = sender.getWorkflowIntegrationId(existingConfig);
    } catch {
      previous = null;
    }
    if (next === previous) return null;
    return { workflowIntegrationId: await this.assertConfigInScope(sender, orgId, config) };
  }

  private async validateEmailRecipients(orgId: string, emails: string[]): Promise<void> {
    if (!emails.length) return;

    const malformed = emails.filter((email) => !z.string().email().safeParse(email).success);
    if (malformed.length) {
      throw new RuleViolationError({ message: `Invalid email recipients: ${malformed.join(", ")}` });
    }

    const verifiedDomains = new Set(
      (await this.emailDomainService.listVerifiedDomains(orgId)).map((domain) => domain.toLowerCase())
    );
    const unverified = emails.filter((email) => !isOnVerifiedDomain(email, verifiedDomains));
    if (unverified.length) {
      throw new RuleViolationError({
        message: `Email recipients must use one of your organization's verified domains (Organization Settings > SSO > Email Domains). Not on a verified domain: ${unverified.join(", ")}`
      });
    }
  }

  // Ghost users and ids with no account are left out first: they never count as members. A project awaiting deletion
  // has no members to add.
  private async findPrincipalsInScope(
    orgId: string,
    projectId: string | null,
    userIds: string[],
    groupIds: string[]
  ): Promise<{ userIds: Set<string>; groupIds: Set<string> }> {
    if (projectId && !(await isLiveProject(this.projectsService, projectId))) {
      return { userIds: new Set(), groupIds: new Set() };
    }
    const accounts = userIds.length ? await this.userService.listUsersByIds(userIds) : [];
    const [inScope] = await this.membershipService.findPrincipalsInScopes({
      scopes: [{ orgId, projectId, userIds: accounts.filter((user) => !user.isGhost).map((user) => user.id), groupIds }]
    });
    return inScope;
  }

  private redactConfig(channelType: string, config: Record<string, unknown>): Record<string, unknown> {
    const sender = (this.senders as Partial<Record<string, TAlertChannelSender>>)[channelType];
    if (!sender) return {};
    const redacted: Record<string, unknown> = {};
    Object.entries(config).forEach(([key, value]) => {
      if (!sender.secretFields.includes(key)) redacted[key] = value;
    });
    sender.secretFields.forEach((field) => {
      redacted[`has${capitalize(field)}`] = Boolean(config[field]);
    });
    return redacted;
  }
}
