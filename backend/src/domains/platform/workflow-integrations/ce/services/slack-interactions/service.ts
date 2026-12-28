import crypto from "node:crypto";

import RE2 from "re2";
import { z } from "zod";

import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { logger } from "@app/lib/logger";

import { TWorkflowIntegrationStore } from "../dependencies";

const WHITESPACE = new RE2("[\\s\\p{Zs}]+", "u");

// Slack's own replay window for signed requests.
const SLACK_SIGNATURE_MAX_AGE_SECONDS = 5 * 60;

export type TSlackOption = {
  text: { type: "plain_text"; text: string };
  value: string;
  description?: { type: "plain_text"; text: string };
};

export type TSlackInteractionResponse =
  | { response_action: "errors"; errors: Record<string, string> }
  | { response_action: "update"; view: Record<string, unknown> }
  | { response_action: "clear" }
  | { options: TSlackOption[] }
  | { option_groups: { label: { type: "plain_text"; text: string }; options: TSlackOption[] }[] };

// The domain verifies Slack's signature before calling a handler.
export type TSlackInteractionHandler = {
  // Matched against the start of action_id or callback_id.
  prefix: string;
  // Runs within Slack's 3 seconds; its answer is Slack's response body.
  immediateResponse(formBody: string): TSlackInteractionResponse | null | Promise<TSlackInteractionResponse | null>;
  // Runs after the acknowledgement, because Slack drops an interaction it hasn't heard back about within 3 seconds.
  handle(formBody: string): Promise<void>;
};

export type TSlackCommandInvocation = {
  // One per org with slash commands on in the workspace. The handler picks by the Slack user's own memberships.
  integrations: { orgId: string; integrationId: string }[];
  slackUserId: string;
  triggerId: string;
};

export type TSlackCommandHandler = {
  subcommand: string;
  description: string;
  // Runs after the acknowledgement; open a modal with triggerId at once, since it expires 3 seconds after the command.
  handle(invocation: TSlackCommandInvocation): Promise<void>;
};

export type TSlackCommandResponse = { response_type: "ephemeral"; text: string };

export type TSlackInteractionService = {
  // Interactions for an unregistered prefix are acknowledged and dropped.
  registerHandler(handler: TSlackInteractionHandler): void;
  registerCommand(handler: TSlackCommandHandler): void;
  isSignatureValid(input: { rawBody: string; timestamp?: string; signature?: string }): Promise<boolean>;
  // Returns what to answer Slack with now; the handler's follow-up runs in the background.
  acknowledge(formBody: string): Promise<TSlackInteractionResponse | "">;
  acknowledgeCommand(formBody: string): Promise<TSlackCommandResponse | "">;
};

const RoutingPayloadSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("block_actions"),
    actions: z
      .array(z.object({ action_id: z.string().max(255) }))
      .min(1)
      .max(10)
  }),
  z.object({ type: z.literal("block_suggestion"), action_id: z.string().max(255) }),
  z.object({ type: z.literal("view_submission"), view: z.object({ callback_id: z.string().max(255) }) }),
  z.object({ type: z.literal("view_closed"), view: z.object({ callback_id: z.string().max(255) }) })
]);

const routingKeyOf = (formBody: string): string | null => {
  const rawPayload = new URLSearchParams(formBody).get("payload");
  if (!rawPayload) return null;
  try {
    const parsed = RoutingPayloadSchema.safeParse(JSON.parse(rawPayload));
    if (!parsed.success) return null;
    const payload = parsed.data;
    if (payload.type === "block_actions") return payload.actions[0].action_id;
    if (payload.type === "block_suggestion") return payload.action_id;
    return payload.view.callback_id;
  } catch {
    return null;
  }
};

const CommandFormSchema = z.object({
  command: z.string().min(1).max(64),
  text: z.string().max(4000).default(""),
  team_id: z.string().min(1).max(64),
  user_id: z.string().min(1).max(64),
  trigger_id: z.string().min(1).max(256),
  api_app_id: z.string().max(64).default("")
});

const ephemeral = (text: string): TSlackCommandResponse => ({ response_type: "ephemeral", text });

export class SlackInteractionService implements TSlackInteractionService {
  private readonly handlers: TSlackInteractionHandler[] = [];

  private readonly commands = new Map<string, TSlackCommandHandler>();

  constructor(
    private readonly instanceConfigService: TInstanceConfigService,
    private readonly workflowIntegrationStore: TWorkflowIntegrationStore,
    private readonly now: () => Date
  ) {}

  registerHandler(handler: TSlackInteractionHandler): void {
    const overlapping = this.handlers.find(
      (registered) => registered.prefix.startsWith(handler.prefix) || handler.prefix.startsWith(registered.prefix)
    );
    if (overlapping) {
      throw new Error(`A Slack interaction handler for the prefix '${overlapping.prefix}' is already registered`);
    }
    this.handlers.push(handler);
  }

  registerCommand(handler: TSlackCommandHandler): void {
    const subcommand = handler.subcommand.toLowerCase();
    if (this.commands.has(subcommand)) throw new Error(`The Slack subcommand '${subcommand}' is already registered`);
    this.commands.set(subcommand, handler);
  }

  async isSignatureValid({
    rawBody,
    timestamp,
    signature
  }: {
    rawBody: string;
    timestamp?: string;
    signature?: string;
  }): Promise<boolean> {
    const { signingSecret } = await this.instanceConfigService.getSlackCredentials();
    if (!signingSecret || !timestamp || !signature) return false;

    const sentAt = Number(timestamp);
    if (!Number.isInteger(sentAt) || Math.abs(this.now().getTime() / 1000 - sentAt) > SLACK_SIGNATURE_MAX_AGE_SECONDS) {
      return false;
    }

    const expected = Buffer.from(
      `v0=${crypto.createHmac("sha256", signingSecret).update(`v0:${timestamp}:${rawBody}`).digest("hex")}`
    );
    const received = Buffer.from(signature);
    return expected.length === received.length && crypto.timingSafeEqual(expected, received);
  }

  async acknowledge(formBody: string): Promise<TSlackInteractionResponse | ""> {
    const key = routingKeyOf(formBody);
    const handler = key ? this.handlers.find((registered) => key.startsWith(registered.prefix)) : undefined;
    if (!handler) return "";

    const immediate = await handler.immediateResponse(formBody);
    if (immediate) return immediate;

    void handler.handle(formBody).catch((err: unknown) => {
      logger.error(err, "Failed to handle a Slack interaction");
    });
    return "";
  }

  async acknowledgeCommand(formBody: string): Promise<TSlackCommandResponse | ""> {
    const parsed = CommandFormSchema.safeParse(Object.fromEntries(new URLSearchParams(formBody)));
    if (!parsed.success) return "";
    const form = parsed.data;
    if (!(await this.instanceConfigService.getSettings()).slackCommandsEnabled) {
      return ephemeral(
        `${form.command} isn't turned on for this Infisical instance. An Infisical instance admin can turn on Slash Commands under Server Console > Integrations > Slack.`
      );
    }

    const [first = ""] = form.text.split(WHITESPACE).filter(Boolean);
    const handler = this.commands.get(first.toLowerCase());
    if (!handler) return ephemeral(this.helpText(form.command));

    const answering = (await this.workflowIntegrationStore.listSlackWithSlashCommandsByTeamId(form.team_id)).filter(
      (integration) =>
        integration.isInstalled() && (!form.api_app_id || integration.slackInstallation().appId === form.api_app_id)
    );
    if (!answering.length) {
      return ephemeral(
        `${form.command} isn't turned on for this Slack workspace. An Infisical organization admin can turn on Slash Commands for the Slack integration under Integrations > Workflow Integrations.`
      );
    }
    const byOrg = new Map<string, { orgId: string; integrationId: string }>();
    answering
      .filter((integration) => integration.slackInstallation().canReceiveCommands())
      .forEach(({ orgId, id }) => {
        if (!byOrg.has(orgId)) byOrg.set(orgId, { orgId, integrationId: id });
      });
    if (!byOrg.size) {
      return ephemeral(
        `${form.command} needs the Slack integration to be reconnected. Ask an Infisical organization admin to reconnect it under Integrations > Workflow Integrations.`
      );
    }

    void handler
      .handle({
        integrations: [...byOrg.values()],
        slackUserId: form.user_id,
        triggerId: form.trigger_id
      })
      .catch((err: unknown) => {
        logger.error(err, `Failed to handle a Slack command [subcommand=${handler.subcommand}]`);
      });
    return "";
  }

  private helpText(command: string): string {
    const lines = [...this.commands.values()].map(
      (handler) => `• \`${command} ${handler.subcommand}\`: ${handler.description}`
    );
    return lines.length ? [`*Infisical commands*`, ...lines].join("\n") : `${command} has no commands yet.`;
  }
}
