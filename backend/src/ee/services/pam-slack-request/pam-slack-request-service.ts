import crypto from "node:crypto";

import { z } from "zod";

import { TBlocklistService } from "@app/domains/domains";
import { TActorContext } from "@app/domains/lib/actor-context";
import { DomainError } from "@app/domains/lib/errors";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TActorContextService } from "@app/domains/platform/organizations/ce/module";
import {
  ChatMessage,
  ChatPostFailure,
  TChatDeliveryService,
  TSlackCommandHandler,
  TSlackCommandInvocation,
  TSlackInteractionHandler,
  TSlackInteractionResponse,
  TWorkflowIntegrationService,
  WorkflowIntegrationProvider
} from "@app/domains/platform/workflow-integrations/ce/module";
import { EventType, TAuditLogServiceFactory, UserAgentType } from "@app/ee/services/audit-log/audit-log-types";
import { requestDataOf } from "@app/ee/services/pam-access-request/pam-access-approval-resource";
import { auditPamAccessRequestCreated } from "@app/ee/services/pam-access-request/pam-access-request-audit";
import { TPamAccessRequestServiceFactory } from "@app/ee/services/pam-access-request/pam-access-request-service";
import { TPamAccountDALFactory } from "@app/ee/services/pam-account/pam-account-dal";
import { TPamAccountServiceFactory } from "@app/ee/services/pam-account/pam-account-service";
import { TPamProjectResolverFactory } from "@app/ee/services/pam-project/pam-project-resolver";
import { SESSION_HANDLERS } from "@app/ee/services/pam-web-access/pam-session-handlers";
import { PamAccessType, PamAccountType } from "@app/ee/services/pam/pam-enums";
import { resolveAccessControls } from "@app/ee/services/pam/pam-policies";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { formatDurationSeconds, ms } from "@app/lib/ms";
import { containsLogUnsafeCharacters, LOG_UNSAFE_TEXT_MESSAGE } from "@app/lib/validator/log-safe-text";
import {
  ApprovalRequestApprovalDecision,
  ApprovalRequestGrantStatus,
  ApprovalRequestStatus
} from "@app/services/approval-policy/approval-policy-enums";
import {
  TApprovalPolicyServiceFactory,
  toApprovalActorContext
} from "@app/services/approval-policy/approval-policy-service";
import { ApprovalAccessStatus } from "@app/services/approval-policy/approval-policy-types";
import {
  TApprovalRequestDALFactory,
  TApprovalRequestGrantsDALFactory
} from "@app/services/approval-policy/approval-request-dal";
import {
  getApprovalRequestSubjectMetadata,
  isActiveOrgMember
} from "@app/services/approval-policy/approval-request-fns";
import { parsePamAccessDuration } from "@app/services/approval-policy/pam-access/pam-access-policy-fns";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TTelemetryServiceFactory } from "@app/services/telemetry/telemetry-service";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { TPamAccessRequestSlackMessageDALFactory } from "./pam-access-request-slack-message-dal";
import {
  accountDetailsModal,
  accountOptionGroups,
  accountPickerModal,
  decisionReply,
  loadingModal,
  messageModal,
  organizationPickerModal,
  PAM_SLACK_ACCOUNT_BLOCK_ID,
  PAM_SLACK_DURATION_BLOCK_ID,
  PAM_SLACK_INPUT_ACTION_ID,
  PAM_SLACK_MAX_REASON_LENGTH,
  PAM_SLACK_PREFIX,
  PAM_SLACK_REASON_BLOCK_ID,
  PAM_SLACK_REQUEST_CALLBACK_ID,
  PamSlackAction,
  PamSlackCardState,
  parseOrganizationValue,
  requestCard,
  TPamSlackAccountChoice,
  TPamSlackCard,
  TPamSlackModalState
} from "./pam-slack-request-views";

export const PAM_SLACK_SUBCOMMAND = "pam";

const CARD_POST_ATTEMPTS = 3;
const CARD_POST_RETRY_MS = 2000;
const TRANSIENT_POST_FAILURES = new Set<string>([ChatPostFailure.RateLimited, ChatPostFailure.Unreachable]);

// Slack waits 3 seconds for a modal submission's answer; past this the request finishes in the background.
const SUBMISSION_ANSWER_BUDGET_MS = 2000;
const ACCOUNT_OPTIONS_LIMIT = 100;
const SLACK_USER_AGENT = "Slack";

const ModalStateSchema = z.object({
  orgId: z.string().uuid(),
  integrationId: z.string().uuid(),
  slackUserId: z.string().max(64),
  userId: z.string().uuid().optional(),
  orgName: z.string().max(255).optional(),
  accountId: z.string().uuid().optional()
});

const RECONNECT_MESSAGE =
  "Your organization's Slack integration needs to be reconnected. Ask an Infisical organization admin to reconnect it under Integrations > Workflow Integrations.";

const OrganizationChoiceSchema = z.object({ orgId: z.string().uuid(), integrationId: z.string().uuid() });

const SlackActorSchema = z.object({
  user: z.object({ id: z.string().max(64) }),
  team: z.object({ id: z.string().max(64) }).nullish()
});

const ViewSchema = z.object({
  id: z.string().max(64),
  callback_id: z.string().max(255),
  private_metadata: z.string().max(3000),
  state: z
    .object({
      values: z.record(
        z.record(
          z.object({
            value: z.string().max(3000).nullish(),
            selected_option: z.object({ value: z.string().max(150) }).nullish()
          })
        )
      )
    })
    .optional()
});

const PayloadSchema = z.discriminatedUnion("type", [
  SlackActorSchema.extend({
    type: z.literal("block_actions"),
    trigger_id: z.string().max(256),
    view: ViewSchema.nullish(),
    actions: z
      .array(
        z.object({
          action_id: z.string().max(255),
          value: z.string().max(2000).optional(),
          selected_option: z.object({ value: z.string().max(150) }).nullish()
        })
      )
      .min(1)
      .max(10)
  }),
  SlackActorSchema.extend({
    type: z.literal("block_suggestion"),
    action_id: z.string().max(255),
    value: z.string().max(200).default(""),
    view: ViewSchema
  }),
  SlackActorSchema.extend({ type: z.literal("view_submission"), view: ViewSchema }),
  SlackActorSchema.extend({ type: z.literal("view_closed"), view: ViewSchema })
]);

type TOrgIntegration = TSlackCommandInvocation["integrations"][number];

type TPayload = z.infer<typeof PayloadSchema>;

const parsePayload = (formBody: string): TPayload | null => {
  const raw = new URLSearchParams(formBody).get("payload");
  if (!raw) return null;
  try {
    const parsed = PayloadSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};

const parseState = (privateMetadata: string): TPamSlackModalState | null => {
  try {
    const parsed = ModalStateSchema.safeParse(JSON.parse(privateMetadata));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};

const durationLabel = (duration?: string) => {
  if (!duration) return "";
  try {
    return formatDurationSeconds(Math.floor(ms(duration) / 1000));
  } catch {
    return duration;
  }
};

const isUserFacingError = (err: unknown): err is Error =>
  err instanceof BadRequestError ||
  err instanceof ForbiddenRequestError ||
  err instanceof NotFoundError ||
  err instanceof DomainError;

// ClickHouse is left out: a native-only account has no browser access, and telling them apart needs its decrypted details.
const WEB_ACCESS_TYPES = new Set<string>(
  [...Object.keys(SESSION_HANDLERS), PamAccountType.AwsIam].filter((type) => type !== PamAccountType.ClickHouse)
);

const INSTANCE_OFF_MESSAGE = "Slash commands were turned off for this Infisical instance.";
const WORKSPACE_OFF_MESSAGE = "Slash commands were turned off for this workspace.";

const CARD_STATE_BY_STATUS: Partial<Record<string, PamSlackCardState>> = {
  [ApprovalRequestStatus.Pending]: PamSlackCardState.Pending,
  [ApprovalRequestStatus.Approved]: PamSlackCardState.Approved,
  [ApprovalRequestStatus.Rejected]: PamSlackCardState.Denied,
  [ApprovalRequestStatus.Cancelled]: PamSlackCardState.Cancelled,
  [ApprovalRequestStatus.Expired]: PamSlackCardState.Expired
};

export type TPamSlackRequestServiceDep = {
  pamAccessRequestSlackMessageDAL: TPamAccessRequestSlackMessageDALFactory;
  approvalRequestDAL: Pick<TApprovalRequestDALFactory, "findById" | "findStepsByRequestId" | "transaction">;
  approvalRequestGrantsDAL: Pick<TApprovalRequestGrantsDALFactory, "findOne">;
  instanceConfigService: Pick<TInstanceConfigService, "getSettings">;
  workflowIntegrationService: Pick<TWorkflowIntegrationService, "findInOrg">;
  chatDeliveryService: Pick<
    TChatDeliveryService,
    "openSlackModal" | "updateSlackModal" | "findSlackUserEmail" | "sendSlackDirectMessageToUser" | "update"
  >;
  userDAL: Pick<TUserDALFactory, "find" | "findById">;
  orgDAL: Pick<TOrgDALFactory, "findEffectiveOrgMembership" | "findById">;
  blocklistService: Pick<TBlocklistService, "findBlock">;
  actorContextService: Pick<TActorContextService, "forPrincipal">;
  pamProjectResolver: Pick<TPamProjectResolverFactory, "resolve">;
  pamAccountService: Pick<TPamAccountServiceFactory, "listAccessible">;
  pamAccountDAL: Pick<TPamAccountDALFactory, "findByIdWithDetails">;
  pamAccessRequestService: Pick<TPamAccessRequestServiceFactory, "createRequest" | "getAccountApprovers">;
  approvalPolicyService: Pick<TApprovalPolicyServiceFactory, "cancelRequest" | "buildAuditEvent">;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
  telemetryService: Pick<TTelemetryServiceFactory, "sendPostHogEvents">;
  siteUrl: string | undefined;
};

export type TPamSlackRequestService = ReturnType<typeof pamSlackRequestServiceFactory>;

export const pamSlackRequestServiceFactory = ({
  pamAccessRequestSlackMessageDAL,
  approvalRequestDAL,
  approvalRequestGrantsDAL,
  instanceConfigService,
  workflowIntegrationService,
  chatDeliveryService,
  userDAL,
  orgDAL,
  blocklistService,
  actorContextService,
  pamProjectResolver,
  pamAccountService,
  pamAccountDAL,
  pamAccessRequestService,
  approvalPolicyService,
  auditLogService,
  telemetryService,
  siteUrl
}: TPamSlackRequestServiceDep) => {
  const links = (orgId: string, account?: { id: string; accountType: string }) => ({
    request: `${siteUrl}/organizations/${orgId}/pam/accounts/my-accounts`,
    connect:
      account && WEB_ACCESS_TYPES.has(account.accountType)
        ? `${siteUrl}/organizations/${orgId}/pam/accounts/${account.accountType}/${account.id}/access`
        : null
  });

  // Either switch can be turned off, or the integration removed, while a modal is open.
  const $integrationBlocker = async (
    state: Pick<TPamSlackModalState, "orgId" | "integrationId">,
    teamId?: string
  ): Promise<string | null> => {
    if (!(await instanceConfigService.getSettings()).slackCommandsEnabled) return INSTANCE_OFF_MESSAGE;
    const integration = await workflowIntegrationService.findInOrg({
      orgId: state.orgId,
      id: state.integrationId,
      provider: WorkflowIntegrationProvider.Slack
    });
    if (!integration) return WORKSPACE_OFF_MESSAGE;
    const installation = integration.slackInstallation();
    if (!installation.slashCommandsEnabled || (teamId && installation.teamId !== teamId)) return WORKSPACE_OFF_MESSAGE;
    return null;
  };

  const $isBlocked = async (user: { id: string; email?: string | null }, orgId: string) => {
    const org = await orgDAL.findById(orgId);
    if (!org) return true;
    return Boolean(
      blocklistService.findBlock({
        orgIds: [org.id, org.rootOrgId].filter((id): id is string => Boolean(id)),
        userId: user.id,
        email: user.email ?? null
      })
    );
  };

  // The same bar as approver DMs: exactly one active member of the org with this verified email.
  const $findMemberships = async (slackEmail: string, integrations: TOrgIntegration[]) => {
    const users = (await userDAL.find({ email: slackEmail.toLowerCase() })).filter(
      (user) => user.isEmailVerified && !user.isGhost
    );
    const memberships: (TOrgIntegration & { userId: string })[] = [];
    for (const integration of integrations) {
      const members = [];
      for (const user of users) {
        // eslint-disable-next-line no-await-in-loop
        if (await isActiveOrgMember(orgDAL, user.id, integration.orgId)) members.push(user);
      }
      if (members.length === 1) memberships.push({ ...integration, userId: members[0].id });
    }
    return memberships;
  };

  const $actorFor = async (userId: string, orgId: string): Promise<TActorContext | null> => {
    const user = await userDAL.findById(userId);
    if (!user || !(await isActiveOrgMember(orgDAL, user.id, orgId)) || (await $isBlocked(user, orgId))) return null;
    return actorContextService.forPrincipal({
      principal: {
        type: ActorType.USER,
        id: user.id,
        username: user.username,
        email: user.email ?? null,
        authMethod: null,
        isSuperAdmin: Boolean(user.superAdmin)
      },
      orgId
    });
  };

  const $auditLogInfo = async (actor: TActorContext) => {
    const user = await userDAL.findById(actor.principal.id);
    return {
      username: user?.username ?? actor.principal.id,
      auditLogInfo: {
        actor: {
          type: ActorType.USER as const,
          metadata: { userId: actor.principal.id, email: user?.email ?? "", username: user?.username ?? "" }
        },
        userAgent: SLACK_USER_AGENT,
        userAgentType: UserAgentType.SLACK
      }
    };
  };

  const $findAccount = async (actor: TActorContext, projectId: string, accountId: string) => {
    const { accounts } = await pamAccountService.listAccessible({ projectId, actor, accountId, limit: 1 });
    return accounts.find((account) => account.id === accountId) ?? null;
  };

  const $isPamMember = async (actor: TActorContext, projectId: string) => {
    try {
      await pamAccountService.listAccessible({ projectId, actor, limit: 1 });
      return true;
    } catch (err) {
      if (isUserFacingError(err)) return false;
      throw err;
    }
  };

  const $approvalRoster = async (actor: TActorContext, projectId: string, accountId: string) => {
    try {
      const { steps, autoApprovalInputs } = await pamAccessRequestService.getAccountApprovers({
        accountId,
        projectId,
        accessType: PamAccessType.Session,
        actor
      });
      const names = steps.flatMap((step) => step.approvers.map((approver) => approver.name));
      const shown =
        names.length > 5 ? `${names.slice(0, 5).join(", ")} and ${names.length - 5} more` : names.join(", ");
      return { approvers: shown || null, needsAutoApprovalInputs: autoApprovalInputs.length > 0 };
    } catch (err) {
      logger.warn(err, `Failed to load PAM approvers for a Slack request [accountId=${accountId}]`);
      return { approvers: null, needsAutoApprovalInputs: false };
    }
  };

  const $updateModal = async (
    state: TPamSlackModalState,
    viewId: string,
    view: Record<string, unknown>
  ): Promise<boolean> => {
    const result = await chatDeliveryService.updateSlackModal({
      orgId: state.orgId,
      integrationId: state.integrationId,
      viewId,
      view
    });
    if (!result.integrationMissing && result.refusal) {
      logger.warn(
        `Failed to update a PAM Slack request modal [failure=${result.refusal.failure}] [slackError=${result.refusal.providerError ?? "none"}]`
      );
    }
    return !result.integrationMissing && !result.refusal;
  };

  const $showAccount = async (state: TPamSlackModalState, viewId: string, accountId: string) => {
    const actor = state.userId ? await $actorFor(state.userId, state.orgId) : null;
    if (!actor) {
      await $updateModal(
        state,
        viewId,
        messageModal(state, "Your Infisical account can't request access in this organization.")
      );
      return;
    }
    const projectId = await pamProjectResolver.resolve(state.orgId);
    const account = await $findAccount(actor, projectId, accountId);
    if (!account) {
      await $updateModal(state, viewId, messageModal(state, "You don't have access to that account anymore."));
      return;
    }
    const next = { ...state, accountId: account.id };
    const roster =
      account.requiresApproval && !account.pendingRequestId && account.accessStatus !== ApprovalAccessStatus.Granted
        ? await $approvalRoster(actor, projectId, account.id)
        : { approvers: null, needsAutoApprovalInputs: false };
    await $updateModal(
      next,
      viewId,
      accountDetailsModal({
        state: next,
        account: account as TPamSlackAccountChoice,
        links: links(state.orgId, account),
        ...roster
      })
    );
  };

  // Any org's install can open the modal, since they share one Slack app; a later one covers a revoked token.
  const $openLoadingModal = async (integrations: TOrgIntegration[], slackUserId: string, triggerId: string) => {
    for (const { orgId, integrationId } of integrations) {
      const state: TPamSlackModalState = { orgId, integrationId, slackUserId };
      // eslint-disable-next-line no-await-in-loop -- the trigger opens one modal
      const opened = await chatDeliveryService
        .openSlackModal({ orgId, integrationId, triggerId, view: loadingModal(state) })
        .catch((err: unknown) => {
          logger.warn(err, `Failed to open the PAM Slack request modal [orgId=${orgId}]`);
          return null;
        });
      if (opened && !opened.integrationMissing) {
        if (!opened.refusal) return opened.viewId ? { state, viewId: opened.viewId } : null;
        logger.warn(
          `Failed to open the PAM Slack request modal [orgId=${orgId}] [failure=${opened.refusal.failure}] [slackError=${opened.refusal.providerError ?? "none"}]`
        );
        if (opened.refusal.failure !== ChatPostFailure.AuthRejected) return null;
      }
    }
    return null;
  };

  const $showOrganization = async ({
    state,
    viewId,
    integrations,
    accountId
  }: {
    state: TPamSlackModalState;
    viewId: string;
    integrations: TOrgIntegration[];
    accountId?: string;
  }) => {
    const refuse = (text: string) => $updateModal(state, viewId, messageModal(state, text));
    const found = await chatDeliveryService.findSlackUserEmail(state);
    if (found.status === "refused" || found.status === "integration-missing") {
      await refuse("Infisical couldn't read your Slack profile. Try again in a moment.");
      return;
    }
    const memberships = found.status === "not-found" ? [] : await $findMemberships(found.email, integrations);
    if (!memberships.length) {
      await refuse(
        "Infisical couldn't match your Slack account to an organization member. Your Slack email must match a verified email on your Infisical account."
      );
      return;
    }

    let hasActor = false;
    const choices: typeof memberships = [];
    for (const membership of memberships) {
      // eslint-disable-next-line no-await-in-loop
      const actor = await $actorFor(membership.userId, membership.orgId);
      if (actor) {
        hasActor = true;
        // eslint-disable-next-line no-await-in-loop
        const projectId = await pamProjectResolver.resolve(membership.orgId);
        // eslint-disable-next-line no-await-in-loop
        if (await $isPamMember(actor, projectId)) choices.push(membership);
      }
    }
    if (!hasActor) {
      await refuse("Your Infisical account can't request access in this organization.");
      return;
    }
    if (!choices.length) {
      await refuse(
        memberships.length > 1
          ? "You aren't a member of PAM in any of your organizations. Ask a PAM admin to add you."
          : "You aren't a member of PAM in this organization. Ask a PAM admin to add you."
      );
      return;
    }
    if (choices.length > 1) {
      const organizations = [];
      for (const { orgId, integrationId } of choices) {
        // eslint-disable-next-line no-await-in-loop
        const org = await orgDAL.findById(orgId);
        if (org) organizations.push({ orgId, integrationId, name: org.name, slug: org.slug });
      }
      await $updateModal(state, viewId, organizationPickerModal(state, organizations));
      return;
    }

    const [choice] = choices;
    const chosen: TPamSlackModalState = { ...state, ...choice };
    if (accountId) {
      await $showAccount(chosen, viewId, accountId);
      return;
    }
    const shown = await $updateModal(chosen, viewId, accountPickerModal(chosen));
    if (!shown && choice.integrationId !== state.integrationId) {
      await refuse(RECONNECT_MESSAGE);
    }
  };

  const $showOrganizationOrError = async (input: Parameters<typeof $showOrganization>[0]) => {
    try {
      await $showOrganization(input);
    } catch (err) {
      logger.error(err, `Failed to prepare the PAM Slack request modal [orgId=${input.state.orgId}]`);
      await $updateModal(
        input.state,
        input.viewId,
        messageModal(input.state, "Infisical couldn't prepare your access request. Run /infisical pam again.")
      );
    }
  };

  // Opens the modal at once, since the trigger expires 3 seconds after the click, then fills it in.
  const openRequestModal = async ({
    integrations,
    slackUserId,
    triggerId,
    accountId
  }: TSlackCommandInvocation & { accountId?: string }) => {
    const opened = await $openLoadingModal(integrations, slackUserId, triggerId);
    if (!opened) {
      logger.warn(`No Slack integration could open the PAM request modal [tried=${integrations.length}]`);
      return;
    }
    await $showOrganizationOrError({ ...opened, integrations, accountId });
  };

  const commandHandler: TSlackCommandHandler = {
    subcommand: PAM_SLACK_SUBCOMMAND,
    description: "Request access to a PAM account",
    handle: (invocation: TSlackCommandInvocation) => openRequestModal(invocation)
  };

  const $accountOptions = async (
    state: TPamSlackModalState,
    slackUserId: string,
    search: string
  ): Promise<TSlackInteractionResponse> => {
    const none = { options: [] };
    if (!state.userId || state.slackUserId !== slackUserId) return none;
    const actor = await $actorFor(state.userId, state.orgId);
    if (!actor) return none;
    const projectId = await pamProjectResolver.resolve(state.orgId);
    try {
      const { accounts } = await pamAccountService.listAccessible({
        projectId,
        actor,
        search: search.trim() || undefined,
        limit: ACCOUNT_OPTIONS_LIMIT
      });
      return { option_groups: accountOptionGroups(accounts as TPamSlackAccountChoice[]) };
    } catch (err) {
      if (!isUserFacingError(err)) throw err;
      return none;
    }
  };

  const $syncCard = async (
    card: Awaited<ReturnType<TPamAccessRequestSlackMessageDALFactory["findByRequestIds"]>>[number],
    recheck = true
  ): Promise<string | null> => {
    if (!(await $actorFor(card.userId, card.orgId))) return null;
    // The primary: the event that triggers this can be delivered before a read replica catches up.
    const { request, steps, grant } = await approvalRequestDAL.transaction(async (tx) => {
      const found = await approvalRequestDAL.findById(card.approvalRequestId, tx);
      if (!found) return { request: null, steps: [], grant: null };
      return {
        request: found,
        steps: await approvalRequestDAL.findStepsByRequestId(found.id, tx),
        grant: await approvalRequestGrantsDAL.findOne({ requestId: found.id }, tx)
      };
    });
    if (!request) return null;
    const cardState = CARD_STATE_BY_STATUS[request.status];
    if (!cardState) return null;

    const data = requestDataOf(request);
    const account = data?.accountId ? await pamAccountDAL.findByIdWithDetails(data.accountId) : null;

    const rendered: TPamSlackCard = {
      cardId: card.id,
      orgId: card.orgId,
      state: cardState,
      accountName: account?.name ?? "Unknown account",
      folderName: account?.folderName ?? null,
      duration: durationLabel(data?.duration),
      reason: data?.reason ?? null,
      links: links(card.orgId, account ?? undefined),
      requireReason: account ? resolveAccessControls(account.templatePolicies).requireReason : false
    };

    if (cardState === PamSlackCardState.Approved || cardState === PamSlackCardState.Denied) {
      const wanted =
        cardState === PamSlackCardState.Denied
          ? ApprovalRequestApprovalDecision.Rejected
          : ApprovalRequestApprovalDecision.Approved;
      const last = steps
        .flatMap((step) => step.approvals)
        .filter((approval) => approval.decision === wanted)
        .sort((a, b) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0))
        .at(-1);
      rendered.breakGlass = Boolean(grant?.bypassReason);
      if (last) {
        const approver = await userDAL.findById(last.approverUserId);
        rendered.decidedBy = approver
          ? [approver.firstName, approver.lastName].filter(Boolean).join(" ") || approver.username
          : null;
        rendered.comment = last.comment ?? null;
      } else if (request.autoApprovedAt) {
        rendered.decidedBy = "an auto-approval rule";
      }
      if (cardState === PamSlackCardState.Approved && grant?.status === ApprovalRequestGrantStatus.Active) {
        rendered.grantExpiresAt = grant.expiresAt ?? null;
      }
    }

    const updated = await chatDeliveryService.update({
      orgId: card.orgId,
      integrationId: card.workflowIntegrationId,
      channelId: card.slackChannelId,
      messageId: card.messageTs,
      message: ChatMessage.slack(requestCard(rendered))
    });
    if (updated.integrationMissing) return null;
    if (!updated.updated) return `${updated.failure}${updated.providerError ? ` (${updated.providerError})` : ""}`;

    // A sync that read the request just before a decision can reach Slack after the decision's own sync.
    if (recheck) {
      const latest = await approvalRequestDAL.transaction((tx) => approvalRequestDAL.findById(request.id, tx));
      if (latest && latest.status !== request.status) return $syncCard(card, false);
    }

    if (
      (cardState === PamSlackCardState.Approved || cardState === PamSlackCardState.Denied) &&
      (await pamAccessRequestSlackMessageDAL.claimNotifiedStatus(card.id, cardState))
    ) {
      const sent = await chatDeliveryService
        .sendSlackDirectMessageToUser({
          orgId: card.orgId,
          integrationId: card.workflowIntegrationId,
          slackUserId: card.slackUserId,
          message: ChatMessage.slack(decisionReply(rendered)),
          threadMessageId: card.messageTs
        })
        .catch(async (error: unknown) => {
          await pamAccessRequestSlackMessageDAL.releaseNotifiedStatus(card.id, cardState);
          throw error;
        });
      if (sent.status === "refused") {
        await pamAccessRequestSlackMessageDAL.releaseNotifiedStatus(card.id, cardState);
        return `thread reply ${sent.refusal.failure}`;
      }
    }
    return null;
  };

  const syncCards = async (orgId: string, requestIds: string[]): Promise<string[]> => {
    const cards = await pamAccessRequestSlackMessageDAL.findByRequestIds(orgId, requestIds);
    const errors: string[] = [];
    for (const card of cards) {
      // eslint-disable-next-line no-await-in-loop -- one card at a time keeps us under Slack's per-workspace rate limit
      const error = await $syncCard(card).catch((err: unknown) => (err instanceof Error ? err.message : String(err)));
      if (error) errors.push(`${card.id}: ${error}`);
    }
    return errors;
  };

  const $postCard = async ({
    actor,
    state,
    slackUserId,
    result,
    duration,
    reason
  }: {
    actor: TActorContext;
    state: TPamSlackModalState;
    slackUserId: string;
    result: Awaited<ReturnType<TPamAccessRequestServiceFactory["createRequest"]>>;
    duration: string;
    reason?: string;
  }) => {
    const cardId = crypto.randomUUID();
    const card: TPamSlackCard = {
      cardId,
      orgId: state.orgId,
      state: PamSlackCardState.Pending,
      accountName: result.accountName,
      folderName: result.folderName ?? null,
      duration: durationLabel(duration),
      reason: reason ?? null,
      links: links(state.orgId, { id: result.accountId, accountType: result.accountType })
    };
    const send = () =>
      chatDeliveryService.sendSlackDirectMessageToUser({
        orgId: state.orgId,
        integrationId: state.integrationId,
        slackUserId,
        message: ChatMessage.slack(requestCard(card))
      });
    let sent = await send();
    for (
      let attempt = 1;
      sent.status === "refused" && TRANSIENT_POST_FAILURES.has(sent.refusal.failure) && attempt < CARD_POST_ATTEMPTS;
      attempt += 1
    ) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setTimeout(resolve, CARD_POST_RETRY_MS * attempt);
      });
      // eslint-disable-next-line no-await-in-loop
      sent = await send();
    }
    if (sent.status !== "sent") {
      logger.warn(
        `Failed to send a PAM requester card [requestId=${result.request.id}] [status=${sent.status}]${sent.status === "refused" ? ` [failure=${sent.refusal.failure}]` : ""}`
      );
      return;
    }
    await pamAccessRequestSlackMessageDAL.create({
      // @ts-expect-error id is set up front because the posted buttons already carry it
      id: cardId,
      orgId: state.orgId,
      approvalRequestId: result.request.id,
      userId: actor.principal.id,
      workflowIntegrationId: state.integrationId,
      slackUserId,
      slackChannelId: sent.message.channelId,
      messageTs: sent.message.messageId
    });
    // The request may have been decided before the card was stored, when no event could find it.
    const errors = await syncCards(state.orgId, [result.request.id]);
    if (errors.length) {
      logger.warn(
        `Failed to catch up a PAM requester card [requestId=${result.request.id}] [errors=${errors.join("; ")}]`
      );
    }
  };

  const $tellUser = async (state: TPamSlackModalState, slackUserId: string, text: string) => {
    const sent = await chatDeliveryService.sendSlackDirectMessageToUser({
      orgId: state.orgId,
      integrationId: state.integrationId,
      slackUserId,
      message: ChatMessage.slack({ text })
    });
    if (sent.status !== "sent") {
      logger.warn(`Failed to tell a Slack user about their PAM request [status=${sent.status}]`);
    }
  };

  const $createRequest = async (state: TPamSlackModalState, slackUserId: string, duration: string, reason?: string) => {
    const actor = state.userId ? await $actorFor(state.userId, state.orgId) : null;
    if (!actor || !state.accountId) {
      throw new ForbiddenRequestError({ message: "Your Infisical account can't request access in this organization." });
    }
    const projectId = await pamProjectResolver.resolve(state.orgId);
    const result = await pamAccessRequestService.createRequest({
      accountId: state.accountId,
      projectId,
      reason,
      duration,
      accessType: PamAccessType.Session,
      actor
    });

    const audit = async () => {
      const { auditLogInfo, username } = await $auditLogInfo(actor);
      await auditPamAccessRequestCreated(
        { auditLogService, approvalPolicyService },
        {
          auditLogInfo,
          orgId: state.orgId,
          projectId,
          actorId: actor.principal.id,
          result,
          duration,
          reason
        }
      );
      void telemetryService
        .sendPostHogEvents({
          event: PostHogEventTypes.PamAccessRequestCreated,
          distinctId: username,
          organizationId: state.orgId,
          properties: { accountType: result.accountType, orgId: state.orgId, source: "slack" }
        })
        .catch(() => {});
    };
    const logFailure = (step: string) => (err: unknown) => {
      logger.error(err, `Failed to ${step} for a PAM request from Slack [requestId=${result.request.id}]`);
    };
    void audit().catch(logFailure("write the audit log"));
    void $postCard({ actor, state, slackUserId, result, duration, reason }).catch(async (err: unknown) => {
      logFailure("post the requester card")(err);
      await $tellUser(state, slackUserId, `Your access request for ${result.accountName} was created.`).catch(() => {});
    });
    return result;
  };

  const $submit = async (
    payload: Extract<TPayload, { type: "view_submission" }>,
    startedAt: number
  ): Promise<TSlackInteractionResponse | null> => {
    const state = parseState(payload.view.private_metadata);
    if (!state || state.slackUserId !== payload.user.id || !state.accountId) return { response_action: "clear" };
    const values = payload.view.state?.values ?? {};
    const picker = values[PAM_SLACK_ACCOUNT_BLOCK_ID]?.[PamSlackAction.Account];
    if (picker && picker.selected_option?.value !== state.accountId) {
      // The picker is a section, so the error goes on Duration.
      const error = picker.selected_option
        ? "The account you picked is still loading. Submit again."
        : "Pick an account.";
      return { response_action: "errors", errors: { [PAM_SLACK_DURATION_BLOCK_ID]: error } };
    }
    const duration = values[PAM_SLACK_DURATION_BLOCK_ID]?.[PAM_SLACK_INPUT_ACTION_ID]?.selected_option?.value ?? "";
    const reason =
      values[PAM_SLACK_REASON_BLOCK_ID]?.[PAM_SLACK_INPUT_ACTION_ID]?.value
        ?.trim()
        .slice(0, PAM_SLACK_MAX_REASON_LENGTH) || undefined;

    const isValidDuration = (() => {
      try {
        return Boolean(parsePamAccessDuration(duration));
      } catch {
        return false;
      }
    })();
    if (!isValidDuration) {
      return { response_action: "errors", errors: { [PAM_SLACK_DURATION_BLOCK_ID]: "Pick a duration." } };
    }
    if (reason && containsLogUnsafeCharacters(reason, { allowMultiline: true })) {
      return { response_action: "errors", errors: { [PAM_SLACK_REASON_BLOCK_ID]: LOG_UNSAFE_TEXT_MESSAGE } };
    }
    const blocker = await $integrationBlocker(state, payload.team?.id);
    if (blocker) return { response_action: "update", view: messageModal(state, blocker) };

    const attempt = $createRequest(state, payload.user.id, duration, reason).then(
      () => null,
      (err: unknown) => err
    );
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([
      attempt,
      new Promise<"pending">((resolve) => {
        timer = setTimeout(
          () => resolve("pending"),
          Math.max(0, SUBMISSION_ANSWER_BUDGET_MS - (Date.now() - startedAt))
        );
      })
    ]);
    clearTimeout(timer);

    if (outcome === "pending") {
      void attempt.then(async (err) => {
        if (!err) return;
        logger.warn(err, `A PAM request from Slack was refused after the modal closed [orgId=${state.orgId}]`);
        const why = isUserFacingError(err) && err.message ? err.message : "Run /infisical pam to try again.";
        await $tellUser(state, payload.user.id, `Your access request couldn't be created. ${why}`);
      });
      return { response_action: "clear" };
    }
    if (outcome === null) return { response_action: "clear" };

    logger.warn(outcome, `A PAM request from Slack was refused [orgId=${state.orgId}]`);
    const why =
      isUserFacingError(outcome) && outcome.message
        ? outcome.message
        : "Infisical couldn't create your access request. Submit it again.";
    return { response_action: "errors", errors: { [PAM_SLACK_REASON_BLOCK_ID]: why } };
  };

  const $loadCard = async (cardId: string, slackUserId: string) => {
    if (!z.string().uuid().safeParse(cardId).success) return null;
    const card = await pamAccessRequestSlackMessageDAL.findById(cardId);
    if (!card || card.slackUserId !== slackUserId) return null;
    return card;
  };

  const $cancel = async (cardId: string, slackUserId: string, teamId?: string) => {
    const card = await $loadCard(cardId, slackUserId);
    if (!card) return;
    const state = { orgId: card.orgId, integrationId: card.workflowIntegrationId, slackUserId };
    const blocker = await $integrationBlocker(state, teamId);
    if (blocker) {
      await $tellUser(state, slackUserId, blocker);
      return;
    }
    const actor = await $actorFor(card.userId, card.orgId);
    if (!actor) {
      await $tellUser(state, slackUserId, "Your Infisical account can't manage requests in this organization.");
      return;
    }
    try {
      const { request } = await approvalPolicyService.cancelRequest(
        card.approvalRequestId,
        toApprovalActorContext(actor)
      );
      await auditLogService.createAuditLog({
        ...(await $auditLogInfo(actor)).auditLogInfo,
        orgId: card.orgId,
        projectId: request.projectId,
        event: {
          type: EventType.APPROVAL_REQUEST_CANCEL,
          metadata: {
            policyType: request.type,
            approvalRequestId: request.id,
            requesterName: request.requesterName,
            requesterEmail: request.requesterEmail,
            ...getApprovalRequestSubjectMetadata(request)
          }
        }
      });
    } catch (err) {
      logger.warn(err, `A PAM request cancel from Slack was refused [cardId=${cardId}]`);
      const why = isUserFacingError(err) && err.message ? err.message : "Press Cancel Request again.";
      await $tellUser(state, slackUserId, `Couldn't cancel this request. ${why}`);
    }
    await syncCards(card.orgId, [card.approvalRequestId]);
  };

  const $requestAgain = async (cardId: string, slackUserId: string, triggerId: string, teamId?: string) => {
    const card = await $loadCard(cardId, slackUserId);
    if (!card) return;
    const state = { orgId: card.orgId, integrationId: card.workflowIntegrationId, slackUserId };
    const blocker = await $integrationBlocker(state, teamId);
    if (blocker) {
      await $tellUser(
        state,
        slackUserId,
        `${blocker} Request access in Infisical instead: ${links(card.orgId).request}`
      );
      return;
    }
    const request = await approvalRequestDAL.findById(card.approvalRequestId);
    await openRequestModal({
      integrations: [{ orgId: card.orgId, integrationId: card.workflowIntegrationId }],
      slackUserId,
      triggerId,
      accountId: request ? requestDataOf(request)?.accountId : undefined
    });
  };

  const $pickOrganization = async (state: TPamSlackModalState, viewId: string, value: string, teamId?: string) => {
    const parsed = OrganizationChoiceSchema.safeParse(parseOrganizationValue(value));
    if (!parsed.success) return;
    const blocker = await $integrationBlocker(parsed.data, teamId);
    if (blocker) {
      await $updateModal(state, viewId, messageModal(state, blocker));
      return;
    }
    const org = await orgDAL.findById(parsed.data.orgId);
    const chosen: TPamSlackModalState = {
      ...state,
      ...parsed.data,
      orgName: org ? `${org.name.slice(0, 120)} (${org.slug.slice(0, 70)})` : undefined
    };
    // The integration that opened the modal can be gone by now, so the chosen one takes over.
    if (!(await $updateModal(chosen, viewId, loadingModal(chosen)))) {
      await $updateModal(state, viewId, messageModal(state, RECONNECT_MESSAGE));
      return;
    }
    await $showOrganizationOrError({
      state: chosen,
      viewId,
      integrations: [parsed.data]
    });
  };

  const handleInteraction = async (formBody: string) => {
    const payload = parsePayload(formBody);
    if (!payload || payload.type !== "block_actions") return;
    const [action] = payload.actions;

    if (action.action_id === PamSlackAction.Account && payload.view) {
      const state = parseState(payload.view.private_metadata);
      const accountId = action.selected_option?.value;
      if (!state || state.slackUserId !== payload.user.id || !accountId) return;
      if (!z.string().uuid().safeParse(accountId).success) return;
      const blocker = await $integrationBlocker(state, payload.team?.id);
      if (blocker) {
        await $updateModal(state, payload.view.id, messageModal(state, blocker));
        return;
      }
      await $showAccount(state, payload.view.id, accountId);
      return;
    }
    if (action.action_id === PamSlackAction.Organization && payload.view) {
      const state = parseState(payload.view.private_metadata);
      const value = action.selected_option?.value;
      if (!state || state.slackUserId !== payload.user.id || !value) return;
      await $pickOrganization(state, payload.view.id, value, payload.team?.id);
      return;
    }
    if (action.action_id === PamSlackAction.Cancel && action.value) {
      await $cancel(action.value, payload.user.id, payload.team?.id);
      return;
    }
    if (action.action_id === PamSlackAction.RequestAgain && action.value) {
      await $requestAgain(action.value, payload.user.id, payload.trigger_id, payload.team?.id);
    }
  };

  const immediateResponse = async (formBody: string): Promise<TSlackInteractionResponse | null> => {
    const startedAt = Date.now();
    const payload = parsePayload(formBody);
    if (!payload) return null;
    if (payload.type === "block_suggestion") {
      const state = parseState(payload.view.private_metadata);
      if (!state || payload.action_id !== PamSlackAction.Account) return { options: [] };
      if (await $integrationBlocker(state, payload.team?.id)) return { options: [] };
      return $accountOptions(state, payload.user.id, payload.value);
    }
    if (payload.type === "view_submission" && payload.view.callback_id === PAM_SLACK_REQUEST_CALLBACK_ID) {
      return $submit(payload, startedAt);
    }
    if (payload.type === "view_closed" || payload.type === "view_submission") return { response_action: "clear" };
    return null;
  };

  const interactionHandler: TSlackInteractionHandler = {
    prefix: PAM_SLACK_PREFIX,
    immediateResponse,
    handle: handleInteraction
  };

  return { commandHandler, interactionHandler, syncCards };
};
